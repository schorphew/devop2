// HTTP client for calling other services, with timeout, retry and circuit breaker
// (in production this would be a shared package; in this LAB, copy the file into each service)

class CircuitBreaker {
  constructor({ failureThreshold = 3, resetTimeoutMs = 10000 } = {}) {
    this.failureThreshold = failureThreshold;
    this.resetTimeoutMs = resetTimeoutMs;
    this.state = 'CLOSED'; // CLOSED -> OPEN -> HALF_OPEN -> CLOSED
    this.failures = 0;
    this.openedAt = 0;
  }
  canRequest() {
    if (this.state === 'OPEN' && Date.now() - this.openedAt >= this.resetTimeoutMs) {
      this.state = 'HALF_OPEN'; // let one trial request through
    }
    return this.state !== 'OPEN';
  }
  success() {
    this.failures = 0;
    this.state = 'CLOSED';
  }
  failure() {
    this.failures += 1;
    if (this.state === 'HALF_OPEN' || this.failures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openedAt = Date.now();
    }
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createClient({ baseURL, name, timeoutMs = 2000, retries = 2, breaker = new CircuitBreaker() }) {
  async function request(method, path, { body, headers = {}, retry } = {}) {
    if (!breaker.canRequest()) {
      throw Object.assign(new Error(`${name} circuit is OPEN`), { status: 503, code: 'CIRCUIT_OPEN', upstream: name });
    }
    // retry only idempotent requests (GET) or ones the caller marks as idempotent
    const attempts = (retry ?? method === 'GET') ? retries + 1 : 1;
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try {
        const res = await fetch(baseURL + path, {
          method,
          headers: { 'content-type': 'application/json', ...headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        const data = await res.json().catch(() => null);
        if (res.status >= 500) throw Object.assign(new Error(`${name} responded ${res.status}`), { data });
        breaker.success();
        return { status: res.status, data }; // 2xx and 4xx are returned for the caller to handle
      } catch (err) {
        lastErr = err;
        if (i < attempts - 1) await sleep(100 * 2 ** i); // exponential backoff: 100, 200, 400 ms
      }
    }
    breaker.failure();
    throw Object.assign(new Error(`${name} unavailable: ${lastErr.message}`), {
      status: 503, code: 'UPSTREAM_UNAVAILABLE', upstream: name,
    });
  }

  return {
    breaker,
    get: (path, opts) => request('GET', path, opts),
    post: (path, body, opts) => request('POST', path, { ...opts, body }),
    delete: (path, opts) => request('DELETE', path, opts),
  };
}

module.exports = { createClient, CircuitBreaker };
