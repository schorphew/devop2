const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'cart_user',
  password: process.env.DB_PASSWORD || 'cart_pass',
  database: process.env.DB_NAME || 'cart_db',
  connectionLimit: 10,
  // MySQL 8 uses caching_sha2_password. mysql2 >= 3.2x refuses to fetch the server's RSA key
  // over a non-TLS link unless allowed. Acceptable here (private lab network); use TLS in production.
  allowPublicKeyRetrieval: true,
});

async function waitForDb(retries = 30) {
  for (let i = 1; i <= retries; i++) {
    try {
      await pool.query('SELECT 1');
      return;
    } catch (err) {
      console.log(`[db] waiting for MySQL (${i}/${retries}): ${err.code || err.message}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  throw new Error('MySQL not reachable');
}

// Store only product_id + qty: name and price belong to Product Service (never copy them here)
async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS cart_items (
      user_id VARCHAR(64) NOT NULL,
      product_id INT NOT NULL,
      qty INT NOT NULL CHECK (qty > 0),
      added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (user_id, product_id)
    )`);
}

module.exports = { pool, waitForDb, migrate };
