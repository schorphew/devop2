const express = require('express');
const { pool, waitForDb, migrate } = require('./db');
const { createClient } = require('./lib/http');

const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || 3003);

// request log: lets one X-Request-Id be traced into this service
app.use((req, res, next) => {
  res.on('finish', () => {
    if (req.path === '/health') return; // skip Docker health probes
    console.log(JSON.stringify({ reqId: req.header('x-request-id') || null, method: req.method, path: req.originalUrl, status: res.statusCode }));
  });
  next();
});

const cartClient = createClient({ name: 'cart-service', baseURL: process.env.CART_SERVICE_URL || 'http://localhost:3002' });
const productClient = createClient({ name: 'product-service', baseURL: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001' });

const httpError = (status, code, extra = {}) => Object.assign(new Error(code), { status, code, ...extra });

function getUserId(req) {
  const id = req.header('x-user-id');
  if (!id) throw httpError(401, 'MISSING_USER_ID');
  return id;
}

async function loadOrder(id) {
  const [[order]] = await pool.query('SELECT * FROM orders WHERE id = ?', [id]);
  if (!order) return null;
  const [items] = await pool.query(
    'SELECT product_id AS productId, name, unit_price AS unitPrice, qty FROM order_items WHERE order_id = ?', [id]
  );
  return { ...order, items };
}

const setStatus = (id, status, reason = null) =>
  pool.query('UPDATE orders SET status = ?, failure_reason = ? WHERE id = ?', [status, reason, id]);

app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({
      service: 'order-service', status: 'UP', db: 'UP',
      circuits: { cart: cartClient.breaker?.state, product: productClient.breaker?.state },
    });
  } catch {
    res.status(503).json({ service: 'order-service', status: 'DOWN', db: 'DOWN' });
  }
});

// ---------- POST /orders : Saga (orchestration) ----------
// 1) read cart 2) create PENDING order 3) reserve stock 4) pay (simulated) 5) CONFIRMED + clear cart
// If a step fails -> run compensation (release stock) and mark the order FAILED
app.post('/orders', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const idemKey = req.header('idempotency-key') || null;
    const headers = { 'x-user-id': userId, 'x-request-id': req.header('x-request-id') || '' };

    // Idempotency: the same key returns the same order instead of creating a new one
    if (idemKey) {
      const [[dup]] = await pool.query('SELECT id FROM orders WHERE user_id = ? AND idempotency_key = ?', [userId, idemKey]);
      if (dup) return res.status(200).set('Idempotent-Replayed', 'true').json(await loadOrder(dup.id));
    }

    // Step 1: read the cart
    const cart = await cartClient.get('/cart', { headers });
    if (cart.status !== 200) throw httpError(502, 'CART_READ_FAILED');
    if (cart.data.degraded) throw httpError(503, 'PRICING_UNAVAILABLE');
    const items = cart.data.items.filter((it) => it.available);
    if (!items.length) throw httpError(400, 'CART_EMPTY');
    const total = items.reduce((s, it) => s + it.price * it.qty, 0);

    // Step 2: create the PENDING order (local transaction)
    const conn = await pool.getConnection();
    let orderId;
    try {
      await conn.beginTransaction();
      const [r] = await conn.query(
        'INSERT INTO orders (user_id, status, total, idempotency_key) VALUES (?, ?, ?, ?)',
        [userId, 'PENDING', total, idemKey]
      );
      orderId = r.insertId;
      await conn.query(
        'INSERT INTO order_items (order_id, product_id, name, unit_price, qty) VALUES ?',
        [items.map((it) => [orderId, it.productId, it.name, it.price, it.qty])]
      );
      await conn.commit();
    } catch (err) {
      await conn.rollback();
      if (err.code === 'ER_DUP_ENTRY' && idemKey) { // concurrent duplicate request
        const [[dup]] = await pool.query('SELECT id FROM orders WHERE user_id = ? AND idempotency_key = ?', [userId, idemKey]);
        return res.status(200).set('Idempotent-Replayed', 'true').json(await loadOrder(dup.id));
      }
      throw err;
    } finally {
      conn.release();
    }

    const orderRef = `order-${orderId}`;
    const release = () => productClient.post('/internal/stock/release', { orderRef }, { headers, retry: true })
      .catch((e) => console.error(`[saga] compensation failed for ${orderRef}: ${e.message}`));

    // Step 3: reserve stock (safe to retry: endpoint is idempotent by orderRef)
    let reserve;
    try {
      reserve = await productClient.post('/internal/stock/reserve',
        { orderRef, items: items.map((it) => ({ productId: it.productId, qty: it.qty })) },
        { headers, retry: true });
    } catch (err) {
      // Unknown whether the reservation happened (e.g. timeout) -> release just in case (safe: idempotent)
      await release();
      await setStatus(orderId, 'FAILED', 'PRODUCT_SERVICE_UNAVAILABLE');
      return res.status(503).json({ ...(await loadOrder(orderId)), error: 'PRODUCT_SERVICE_UNAVAILABLE' });
    }
    if (reserve.status === 409) {
      await setStatus(orderId, 'FAILED', 'INSUFFICIENT_STOCK');
      return res.status(409).json({ ...(await loadOrder(orderId)), error: 'INSUFFICIENT_STOCK' });
    }

    // Step 4: payment (simulated) - send header X-Simulate-Payment: fail to test compensation
    if (req.header('x-simulate-payment') === 'fail') {
      await release(); // compensation
      await setStatus(orderId, 'FAILED', 'PAYMENT_DECLINED');
      return res.status(402).json({ ...(await loadOrder(orderId)), error: 'PAYMENT_DECLINED' });
    }

    // Step 5: confirm the order and clear the cart (best effort: a failed clear does not fail the order)
    await setStatus(orderId, 'CONFIRMED');
    await cartClient.delete('/cart', { headers }).catch((e) => console.warn(`[saga] clear cart failed: ${e.message}`));
    res.status(201).json(await loadOrder(orderId));
  } catch (err) { next(err); }
});

app.get('/orders', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const [rows] = await pool.query('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC', [userId]);
    res.json({ data: rows });
  } catch (err) { next(err); }
});

app.get('/orders/:id', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const order = await loadOrder(req.params.id);
    if (!order || order.user_id !== userId) throw httpError(404, 'ORDER_NOT_FOUND'); // don't reveal that it exists but belongs to someone else
    res.json(order);
  } catch (err) { next(err); }
});

// POST /orders/:id/cancel - cancel a CONFIRMED order and release its stock
app.post('/orders/:id/cancel', async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const order = await loadOrder(req.params.id);
    if (!order || order.user_id !== userId) throw httpError(404, 'ORDER_NOT_FOUND');
    if (order.status !== 'CONFIRMED') throw httpError(409, 'ORDER_NOT_CANCELLABLE', { details: [`status: ${order.status}`] });
    const headers = { 'x-request-id': req.header('x-request-id') || '' };
    const r = await productClient.post('/internal/stock/release', { orderRef: `order-${order.id}` }, { headers, retry: true });
    if (r.status !== 200) throw httpError(502, 'STOCK_RELEASE_FAILED');
    await setStatus(order.id, 'CANCELLED', 'CANCELLED_BY_USER');
    res.json(await loadOrder(order.id));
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
  app.listen(PORT, () => console.log(`order-service listening on :${PORT}`));
})();
