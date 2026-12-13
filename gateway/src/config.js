// Route table: the heart of the API Gateway
// access: 'public' = no login, 'user' = valid JWT, 'admin' = JWT with role admin
module.exports = {
  port: Number(process.env.PORT || 8080),
  jwtSecret: process.env.JWT_SECRET || 'change-me-in-production',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '1h',
  upstreamTimeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || 5000),
  rateLimit: {
    windowMs: 60 * 1000,
    max: Number(process.env.RATE_LIMIT_MAX || 100), // per IP per minute
    loginMax: Number(process.env.LOGIN_RATE_LIMIT_MAX || 10),
  },
  services: {
    product: process.env.PRODUCT_SERVICE_URL || 'http://localhost:3001',
    cart: process.env.CART_SERVICE_URL || 'http://localhost:3002',
    order: process.env.ORDER_SERVICE_URL || 'http://localhost:3003',
  },
  routes: [
    { prefix: '/api/products', service: 'product', upstreamPrefix: '/products',
      access: (req) => (req.method === 'GET' ? 'public' : 'admin') },
    { prefix: '/api/cart', service: 'cart', upstreamPrefix: '/cart', access: () => 'user' },
    { prefix: '/api/orders', service: 'order', upstreamPrefix: '/orders', access: () => 'user' },
  ],
  // Demo users for the LAB (production needs a User/Auth Service and hashed passwords)
  demoUsers: [
    { id: 'u1', username: 'alice', password: 'alice123', role: 'user' },
    { id: 'u2', username: 'bob', password: 'bob123', role: 'user' },
    { id: 'u99', username: 'admin', password: 'admin123', role: 'admin' },
  ],
};
