const express = require('express');
const { pool, waitForDb, migrate } = require('./db');
const { createClient } = require('./lib/http');

const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || 3002);

// request log: lets one X-Request-Id be traced into this service
app.use((req, res, next) => {
  res.on('finish', () => {
    if (req.path === '/health') return; // skip Docker health probes
    console.log(JSON.stringify({ reqId: req.header('x-request-id') || null, method: req.method, path: req.originalUrl, status: res.statusCode }));
  });
  next();
});

const productClient = createClient({
  name: 'product-service',
  baseURL: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001',
});

const httpError = (status, code, extra = {}) => Object.assign(new Error(code), { status, code, ...extra });

// The gateway sets X-User-Id from the verified JWT. Services trust it because only the
// internal Docker network can reach them.
function getUserId(req) {
  const id = req.header('x-user-id');
  if (!id) throw httpError(401, 'MISSING_USER_ID');
  return id;
}

const forwardHeaders = (req) => ({ 'x-request-id': req.header('x-request-id') || '' });

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ service: 'cart-service', status: 'UP', db: 'UP', productCircuit: productClient.breaker?.state });
  } catch {
    res.status(503).json({ service: 'cart-service', status: 'DOWN', db: 'DOWN' });
  }
});

// GET /cart - read the cart and enrich it with name/price from Product Service
app.get('/cart', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const [rows] = await pool.query(
      'SELECT product_id AS productId, qty FROM cart_items WHERE user_id = ? ORDER BY added_at',
      [userId]
    );
    let degraded = false;
    const items = await Promise.all(rows.map(async (row) => {
      try {
        const { status, data } = await productClient.get(`/products/${row.productId}`, { headers: forwardHeaders(req) });
        if (status === 404) return { ...row, available: false };
        return { ...row, name: data.name, price: data.price, subtotal: data.price * row.qty, available: true };
      } catch {
        degraded = true; // graceful degradation: the cart is still visible when Product Service is down
        return { ...row, available: null };
      }
    }));
    const total = items.reduce((sum, it) => sum + (it.subtotal || 0), 0);
    res.json({ userId, items, total, degraded });
  } catch (err) { next(err); }
});

// POST /cart/items { productId, qty }
app.post('/cart/items', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { productId, qty = 1 } = req.body || {};
    if (!Number.isInteger(productId) || !Number.isInteger(qty) || qty <= 0) {
      throw httpError(400, 'VALIDATION_ERROR', { details: ['productId and qty must be positive integers'] });
    }
    const { status, data: product } = await productClient.get(`/products/${productId}`, { headers: forwardHeaders(req) });
    if (status === 404) throw httpError(404, 'PRODUCT_NOT_FOUND');

    const [[current]] = await pool.query(
      'SELECT qty FROM cart_items WHERE user_id = ? AND product_id = ?', [userId, productId]
    );
    const newQty = (current ? current.qty : 0) + qty;
    if (newQty > product.stock) throw httpError(409, 'INSUFFICIENT_STOCK', { details: [`available: ${product.stock}`] });

    await pool.query(
      `INSERT INTO cart_items (user_id, product_id, qty) VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE qty = ?`,
      [userId, productId, newQty, newQty]
    );
    res.status(201).json({ productId, qty: newQty });
  } catch (err) { next(err); }
});

// PATCH /cart/items/:productId { qty } - qty = 0 removes the item
app.patch('/cart/items/:productId', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const { qty } = req.body || {};
    if (!Number.isInteger(qty) || qty < 0) throw httpError(400, 'VALIDATION_ERROR', { details: ['qty must be an integer >= 0'] });
    const sql = qty === 0
      ? ['DELETE FROM cart_items WHERE user_id = ? AND product_id = ?', [userId, req.params.productId]]
      : ['UPDATE cart_items SET qty = ? WHERE user_id = ? AND product_id = ?', [qty, userId, req.params.productId]];
    const [r] = await pool.query(...sql);
    if (!r.affectedRows) throw httpError(404, 'ITEM_NOT_IN_CART');
    res.json({ productId: Number(req.params.productId), qty });
  } catch (err) { next(err); }
});

app.delete('/cart/items/:productId', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const [r] = await pool.query('DELETE FROM cart_items WHERE user_id = ? AND product_id = ?', [userId, req.params.productId]);
    if (!r.affectedRows) throw httpError(404, 'ITEM_NOT_IN_CART');
    res.status(204).end();
  } catch (err) { next(err); }
});

// DELETE /cart - called by Order Service after a successful order
app.delete('/cart', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    await pool.query('DELETE FROM cart_items WHERE user_id = ?', [userId]);
    res.status(204).end();
  } catch (err) { next(err); }
});

app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err.message);
  res.status(status).json({
    error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    ...(err.details && { details: err.details }),
    ...(err.upstream && { upstream: err.upstream }),
  });
});

(async () => {
  await waitForDb();
  await migrate();
  app.listen(PORT, () => console.log(`cart-service listening on :${PORT}`));
})();
