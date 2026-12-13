const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { requestId, accessLog, authorize } = require('./middleware');
const { proxyTo } = require('./proxy');

const app = express();
app.disable('x-powered-by');
app.use(helmet());
app.use(cors());
app.use(requestId);
app.use(accessLog);
app.use(express.json({ limit: '100kb' }));

// Rate limit: whole gateway, plus a stricter limit on /auth/login (brute-force protection)
const limiter = (max) => rateLimit({
  windowMs: config.rateLimit.windowMs, max, standardHeaders: 'draft-7', legacyHeaders: false,
  message: { error: 'TOO_MANY_REQUESTS' },
});
app.use(limiter(config.rateLimit.max));

// ---------- Auth ----------
app.post('/auth/login', limiter(config.rateLimit.loginMax), (req, res) => {
  const { username, password } = req.body || {};
  const user = config.demoUsers.find((u) => u.username === username && u.password === password);
  if (!user) return res.status(401).json({ error: 'INVALID_CREDENTIALS' });
  const token = jwt.sign({ sub: user.id, username: user.username, role: user.role }, config.jwtSecret, {
    expiresIn: config.jwtExpiresIn,
  });
  res.json({ accessToken: token, tokenType: 'Bearer', expiresIn: config.jwtExpiresIn });
});

app.get('/auth/me', authorize('user'), (req, res) => res.json(req.user));

// ---------- Health ----------
// /healthz = liveness (gateway process is alive), used by Docker HEALTHCHECK
// /health = aggregated readiness (are all services ready?), used by monitoring
app.get('/healthz', (req, res) => res.json({ status: 'UP' }));

app.get('/health', async (req, res) => {
  const entries = await Promise.all(Object.entries(config.services).map(async ([name, url]) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) });
      return [name, { status: r.ok ? 'UP' : 'DOWN', latencyMs: Date.now() - t0 }];
    } catch {
      return [name, { status: 'DOWN', latencyMs: Date.now() - t0 }];
    }
  }));
  const services = Object.fromEntries(entries);
  const allUp = Object.values(services).every((s) => s.status === 'UP');
  res.status(allUp ? 200 : 503).json({ gateway: 'UP', status: allUp ? 'UP' : 'DEGRADED', services });
});

// ---------- Routing ----------
for (const route of config.routes) {
  app.use(route.prefix, (req, res, next) => authorize(route.access(req))(req, res, next), proxyTo(route));
}

app.use((req, res) => res.status(404).json({ error: 'ROUTE_NOT_FOUND' }));

app.use((err, req, res, next) => {
  const status = err.status || 500;
  res.status(status).json({ error: status < 500 ? 'BAD_REQUEST' : 'INTERNAL_ERROR' });
});

app.listen(config.port, () => console.log(`api-gateway listening on :${config.port}`));
