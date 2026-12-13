const express = require('express');
const { pool, waitForDb, migrate } = require('./db');

const app = express();
app.use(express.json());
const PORT = Number(process.env.PORT || 3001);

// ---------- request log: lets one X-Request-Id be traced into this service ----------
app.use((req, res, next) => {
  res.on('finish', () => {
    if (req.path === '/health') return; // skip Docker health probes
    console.log(JSON.stringify({ reqId: req.header('x-request-id') || null, method: req.method, path: req.originalUrl, status: res.statusCode }));
  });
  next();
});

// ---------- helpers ----------
const httpError = (status, code, extra = {}) => Object.assign(new Error(code), { status, code, ...extra });

function validateProduct(body, { partial = false } = {}) {
  const errors = [];
  const { name, description, price, stock } = body;
  if (!partial || name !== undefined) {
    if (typeof name !== 'string' || name.trim() === '') errors.push('name is required');
  }
  if (!partial || price !== undefined) {
    if (typeof price !== 'number' || price < 0) errors.push('price must be a number >= 0');
  }
  if (stock !== undefined && (!Number.isInteger(stock) || stock < 0)) errors.push('stock must be an integer >= 0');
  if (description !== undefined && typeof description !== 'string') errors.push('description must be a string');
  if (errors.length) throw httpError(400, 'VALIDATION_ERROR', { details: errors });
}

// ---------- health ----------
app.get('/health', async (req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ service: 'product-service', status: 'UP', db: 'UP' });
  } catch {
    res.status(503).json({ service: 'product-service', status: 'DOWN', db: 'DOWN' });
  }
});

// ---------- Level 1: CRUD ----------
app.get('/products', async (req, res, next) => {
  try {
    const limit = Math.min(Number(req.query.limit) || 20, 100);
    const offset = Number(req.query.offset) || 0;
    const q = req.query.q ? `%${req.query.q}%` : '%';
    const [rows] = await pool.query(
      'SELECT * FROM products WHERE name LIKE ? ORDER BY id LIMIT ? OFFSET ?',
      [q, limit, offset]
    );
    res.json({ data: rows, limit, offset });
  } catch (err) { next(err); }
});

app.get('/products/:id', async (req, res, next) => {
  try {
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    if (!rows.length) throw httpError(404, 'PRODUCT_NOT_FOUND');
    res.json(rows[0]);
  } catch (err) { next(err); }
});

app.post('/products', async (req, res, next) => {
  try {
    validateProduct(req.body);
    const { name, description = null, price, stock = 0 } = req.body;
    const [r] = await pool.query(
      'INSERT INTO products (name, description, price, stock) VALUES (?, ?, ?, ?)',
      [name.trim(), description, price, stock]
    );
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [r.insertId]);
    res.status(201).json(rows[0]);
  } catch (err) { next(err); }
});

app.put('/products/:id', async (req, res, next) => {
  try {
    validateProduct(req.body, { partial: true });
    const fields = ['name', 'description', 'price', 'stock'].filter((f) => req.body[f] !== undefined);
    if (!fields.length) throw httpError(400, 'NO_FIELDS_TO_UPDATE');
    const sql = `UPDATE products SET ${fields.map((f) => `${f} = ?`).join(', ')} WHERE id = ?`;
    const [r] = await pool.query(sql, [...fields.map((f) => req.body[f]), req.params.id]);
    if (!r.affectedRows) throw httpError(404, 'PRODUCT_NOT_FOUND');
    const [rows] = await pool.query('SELECT * FROM products WHERE id = ?', [req.params.id]);
    res.json(rows[0]);
  } catch (err) { next(err); }
});

app.delete('/products/:id', async (req, res, next) => {
  try {
    const [r] = await pool.query('DELETE FROM products WHERE id = ?', [req.params.id]);
    if (!r.affectedRows) throw httpError(404, 'PRODUCT_NOT_FOUND');
    res.status(204).end();
  } catch (err) { next(err); }
});

// ---------- Level 2/5: internal stock API (for Order Service only) ----------
// reserve: deduct every item in one transaction; if any is short, roll back all
// idempotent: calling again with the same orderRef never deducts twice
app.post('/internal/stock/reserve', async (req, res, next) => {
  const { orderRef, items } = req.body || {};
  if (!orderRef || !Array.isArray(items) || !items.length) {
    return next(httpError(400, 'VALIDATION_ERROR', { details: ['orderRef and items[] are required'] }));
  }
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [existing] = await conn.query(
      'SELECT status FROM stock_reservations WHERE order_ref = ? FOR UPDATE', [orderRef]
    );
    if (existing.length) {
      await conn.commit();
      return res.json({ orderRef, status: existing[0].status, replayed: true });
    }
    for (const it of items) {
      const [r] = await conn.query(
        'UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?',
        [it.qty, it.productId, it.qty]
      );
      if (r.affectedRows === 0) {
        await conn.rollback();
        return res.status(409).json({ error: 'INSUFFICIENT_STOCK', productId: it.productId });
      }
    }
    await conn.query(
      'INSERT INTO stock_reservations (order_ref, items, status) VALUES (?, ?, ?)',
      [orderRef, JSON.stringify(items), 'RESERVED']
    );
    await conn.commit();
    res.status(201).json({ orderRef, status: 'RESERVED' });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

// release: return stock (the Saga's compensation) - also idempotent
app.post('/internal/stock/release', async (req, res, next) => {
  const { orderRef } = req.body || {};
  if (!orderRef) return next(httpError(400, 'VALIDATION_ERROR', { details: ['orderRef is required'] }));
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query(
      'SELECT items, status FROM stock_reservations WHERE order_ref = ? FOR UPDATE', [orderRef]
    );
    if (!rows.length) {
      await conn.rollback();
      return res.status(404).json({ error: 'RESERVATION_NOT_FOUND' });
    }
    if (rows[0].status === 'RELEASED') {
      await conn.commit();
      return res.json({ orderRef, status: 'RELEASED', replayed: true });
    }
    for (const it of JSON.parse(rows[0].items)) {
      await conn.query('UPDATE products SET stock = stock + ? WHERE id = ?', [it.qty, it.productId]);
    }
    await conn.query("UPDATE stock_reservations SET status = 'RELEASED' WHERE order_ref = ?", [orderRef]);
    await conn.commit();
    res.json({ orderRef, status: 'RELEASED' });
  } catch (err) {
    await conn.rollback();
    next(err);
  } finally {
    conn.release();
  }
});

app.use((req, res) => res.status(404).json({ error: 'NOT_FOUND' }));

// ---------- error handler (must be the last app.use) ----------
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({
    error: err.code || (status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR'),
    ...(err.details && { details: err.details }),
  });
});

(async () => {
  await waitForDb();
  await migrate();
  app.listen(PORT, () => console.log(`product-service listening on :${PORT}`));
})();
