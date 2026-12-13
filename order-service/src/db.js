const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'order_user',
  password: process.env.DB_PASSWORD || 'order_pass',
  database: process.env.DB_NAME || 'order_db',
  connectionLimit: 10,
  // MySQL 8 uses caching_sha2_password. mysql2 >= 3.2x refuses to fetch the server's RSA key
  // over a non-TLS link unless allowed. Acceptable here (private lab network); use TLS in production.
  allowPublicKeyRetrieval: true,
  decimalNumbers: true,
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

async function migrate() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id INT AUTO_INCREMENT PRIMARY KEY,
      user_id VARCHAR(64) NOT NULL,
      status ENUM('PENDING','CONFIRMED','FAILED','CANCELLED') NOT NULL DEFAULT 'PENDING',
      total DECIMAL(10,2) NOT NULL,
      idempotency_key VARCHAR(100) NULL,
      failure_reason VARCHAR(100) NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      UNIQUE KEY uq_user_idem (user_id, idempotency_key)
    )`);
  // snapshot of name and price at order time (product prices may change later; orders must not)
  await pool.query(`
    CREATE TABLE IF NOT EXISTS order_items (
      id INT AUTO_INCREMENT PRIMARY KEY,
      order_id INT NOT NULL,
      product_id INT NOT NULL,
      name VARCHAR(150) NOT NULL,
      unit_price DECIMAL(10,2) NOT NULL,
      qty INT NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    )`);
}

module.exports = { pool, waitForDb, migrate };
