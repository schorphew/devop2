const mysql = require('mysql2/promise');

const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER || 'product_user',
  password: process.env.DB_PASSWORD || 'product_pass',
  database: process.env.DB_NAME || 'product_db',
  connectionLimit: 10,
  // MySQL 8 uses caching_sha2_password. mysql2 >= 3.2x refuses to fetch the server's RSA key
  // over a non-TLS link unless allowed. Acceptable here (private lab network); use TLS in production.
  allowPublicKeyRetrieval: true,
  decimalNumbers: true, // return DECIMAL columns as numbers, not strings
});

// Wait until MySQL is ready (essential under Docker Compose)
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
    CREATE TABLE IF NOT EXISTS products (
      id INT AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(150) NOT NULL,
      description TEXT,
      price DECIMAL(10,2) NOT NULL CHECK (price >= 0),
      stock INT NOT NULL DEFAULT 0 CHECK (stock >= 0),
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);

  // Level 5: one stock reservation per order, so reserve/release are idempotent
  await pool.query(`
    CREATE TABLE IF NOT EXISTS stock_reservations (
      order_ref VARCHAR(64) PRIMARY KEY,
      items TEXT NOT NULL,
      status ENUM('RESERVED','RELEASED') NOT NULL,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )`);

  const [[{ n }]] = await pool.query('SELECT COUNT(*) AS n FROM products');
  if (n === 0) {
    await pool.query(
      `INSERT INTO products (name, description, price, stock) VALUES
       ('Mechanical Keyboard', 'Hot-swap, TH layout', 2490.00, 20),
       ('Wireless Mouse', '2.4G + Bluetooth', 690.00, 50),
       ('USB-C Hub 7-in-1', 'HDMI 4K, PD 100W', 1290.00, 15),
       ('27" Monitor', 'IPS 2K 165Hz', 7990.00, 5),
       ('Laptop Stand', 'Aluminium', 590.00, 30)`
    );
    console.log('[db] seeded 5 products');
  }
}

module.exports = { pool, waitForDb, migrate };
