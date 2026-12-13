const config = require('./config');

// Forward only allow-listed headers, so a client cannot forge X-User-Id
const PASS_THROUGH = ['content-type', 'accept', 'idempotency-key', 'x-simulate-payment'];

function proxyTo(route) {
  const base = config.services[route.service];
  return async (req, res) => {
    // /api/products/3?x=1 -> http://product-service:3001/products/3?x=1
    const target = new URL(route.upstreamPrefix + req.originalUrl.slice(route.prefix.length), base);

    // Block path traversal such as /api/products/../internal/stock/reserve
    if (!target.pathname.startsWith(route.upstreamPrefix)) {
      return res.status(400).json({ error: 'BAD_PATH' });
    }

    const headers = { 'x-request-id': req.id };
    for (const h of PASS_THROUGH) if (req.headers[h]) headers[h] = req.headers[h];
    if (req.user) {
      headers['x-user-id'] = req.user.sub;
      headers['x-user-role'] = req.user.role;
    }

    const hasBody = !['GET', 'HEAD', 'DELETE'].includes(req.method);
    req.upstream = route.service;

    try {
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: hasBody ? JSON.stringify(req.body ?? {}) : undefined,
        signal: AbortSignal.timeout(config.upstreamTimeoutMs),
      });
      res.status(upstream.status);
      for (const h of ['content-type', 'idempotent-replayed']) {
        const v = upstream.headers.get(h);
        if (v) res.set(h, v);
      }
      res.send(Buffer.from(await upstream.arrayBuffer()));
    } catch (err) {
      const timeout = err.name === 'TimeoutError';
      res.status(timeout ? 504 : 503).json({
        error: timeout ? 'GATEWAY_TIMEOUT' : 'SERVICE_UNAVAILABLE',
        service: route.service,
      });
    }
  };
}

module.exports = { proxyTo };
