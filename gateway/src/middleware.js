const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');

// 1) Request ID: follow one request across every service (simple distributed tracing)
function requestId(req, res, next) {
  req.id = req.header('x-request-id') || crypto.randomUUID();
  res.set('X-Request-Id', req.id);
  next();
}

// 2) Access log: one JSON line per request
function accessLog(req, res, next) {
  const start = process.hrtime.bigint();
  res.on('finish', () => {
    const ms = Number(process.hrtime.bigint() - start) / 1e6;
    console.log(JSON.stringify({
      time: new Date().toISOString(), reqId: req.id, method: req.method, path: req.originalUrl,
      status: res.statusCode, ms: Math.round(ms), user: req.user?.sub || null, upstream: req.upstream || null,
    }));
  });
  next();
}

// 3) Authentication + authorization based on the route's access level
function authorize(access) {
  return (req, res, next) => {
    if (access === 'public') return next();
    const [scheme, token] = (req.header('authorization') || '').split(' ');
    if (scheme !== 'Bearer' || !token) return res.status(401).json({ error: 'UNAUTHORIZED', message: 'Missing Bearer token' });
    try {
      req.user = jwt.verify(token, config.jwtSecret);
    } catch (err) {
      return res.status(401).json({ error: 'UNAUTHORIZED', message: err.name === 'TokenExpiredError' ? 'Token expired' : 'Invalid token' });
    }
    if (access === 'admin' && req.user.role !== 'admin') return res.status(403).json({ error: 'FORBIDDEN' });
    next();
  };
}

module.exports = { requestId, accessLog, authorize };
