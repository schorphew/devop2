// Runs every lab checkpoint, the 26-check e2e test and the five Step 5.6 experiments,
// and records what actually happened into evidence/.
//
//   node tools/collect-evidence.mjs                  (Docker Compose stack, default)
//   MODE=native node tools/collect-evidence.mjs      (services started by tools/native.sh)
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODE = process.env.MODE || 'docker';
const PROJECT = process.env.COMPOSE_PROJECT || 'mslab-labwork';
const GW = process.env.GATEWAY_URL || 'http://localhost:8080';
const OUT = path.resolve(ROOT, process.env.EVIDENCE_DIR || 'evidence');
fs.mkdirSync(OUT, { recursive: true });

const results = [];
const diagnostics = {};
const transcript = [];
const say = (s) => { console.log(s); transcript.push(s); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args, env = {}) =>
  execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } });
const compose = (...args) => run('docker', ['compose', '-p', PROJECT, ...args]);
const native = (...args) => run('bash', ['tools/native.sh', ...args]);

// ---------- HTTP helpers ----------
async function http_(url, { method = 'GET', headers = {}, body } = {}) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      method,
      headers: { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    return { status: res.status, data, headers: Object.fromEntries(res.headers), ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, data: String(e.cause?.code || e.message), headers: {}, ms: Date.now() - t0 };
  }
}
const gw = (method, p, { token, headers = {}, body } = {}) =>
  http_(GW + p, { method, body, headers: { ...headers, ...(token && { authorization: `Bearer ${token}` }) } });

// call a service directly on the internal network (no published port in Docker)
const PORTS = { 'product-service': 3001, 'cart-service': 3002, 'order-service': 3003 };
async function svc(name, method, p, { headers = {}, body } = {}) {
  if (MODE === 'native') return http_(`http://localhost:${PORTS[name]}${p}`, { method, headers, body });
  const script = 'const [u,m,h,b]=JSON.parse(process.argv[1]);const t=Date.now();' +
    'fetch(u,{method:m,headers:h,body:b??undefined,signal:AbortSignal.timeout(30000)})' +
    '.then(async r=>{const x=await r.text();let d;try{d=x?JSON.parse(x):null}catch{d=x}' +
    'console.log(JSON.stringify({status:r.status,data:d,ms:Date.now()-t}))})' +
    '.catch(e=>console.log(JSON.stringify({status:0,data:String(e.cause?.code||e.message),ms:Date.now()-t})))';
  const arg = JSON.stringify([`http://${name}:${PORTS[name]}${p}`, method,
    { ...(body !== undefined && { 'content-type': 'application/json' }), ...headers },
    body === undefined ? null : JSON.stringify(body)]);
  return JSON.parse(compose('exec', '-T', 'gateway', 'node', '-e', script, arg).trim().split('\n').pop());
}

// --path-as-is request (fetch would normalise "/../")
const raw = (method, p, headers = {}) => new Promise((resolve) => {
  const u = new URL(GW);
  const req = http.request({ host: u.hostname, port: u.port, path: p, method, headers }, (res) => {
    let buf = ''; res.on('data', (c) => (buf += c));
    res.on('end', () => { let data; try { data = JSON.parse(buf); } catch { data = buf; } resolve({ status: res.statusCode, data }); });
  });
  req.on('error', (e) => resolve({ status: 0, data: e.message }));
  req.end();
});

const short = (d, n = 420) => { const s = typeof d === 'string' ? d : JSON.stringify(d); return !s ? '' : s.length > n ? s.slice(0, n) + '…' : s; };
function record(section, name, expected, r, pass) {
  const actual = r.status !== undefined && typeof r.status === 'number' ? `${r.status} ${short(r.data)}`.trim() : short(r);
  results.push({ section, name, expected, actual, ms: r.ms ?? null, pass: !!pass });
  say(`  ${pass ? 'PASS' : 'FAIL'}  ${name}\n        ${actual}${r.ms !== undefined ? `  (${r.ms} ms)` : ''}`);
}
const section = (s) => say(`\n=== ${s} ===`);

// ---------- service control ----------
const stop = (s) => (MODE === 'native' ? native('stop', s) : compose('stop', s));
const start = (s) => (MODE === 'native' ? native('start', s) : compose('start', s));
const logs = (s) => (MODE === 'native' ? native('logs', s) : compose('logs', '--no-log-prefix', s));
async function waitHealthy(timeoutMs = 90000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const r = await http_(`${GW}/health`);
    if (r.status === 200) return true;
    await sleep(2000);
  }
  return false;
}
async function resetGateway() { // restarting the gateway clears its in-memory rate-limit counters
  stop('gateway'); start('gateway'); await sleep(1500); await waitHealthy();
}
const login = async (u, p) => (await gw('POST', '/auth/login', { body: { username: u, password: p } })).data?.accessToken;
const stock = async (id) => (await svc('product-service', 'GET', `/products/${id}`)).data?.stock;
const U1 = { 'x-user-id': 'u1' };

async function step(label, fn) {
  try { await fn(); } catch (e) { record(label, `${label} aborted`, 'no error', { status: 0, data: String(e.stderr || e.message) }, false); }
}

say(`Evidence run ${new Date().toISOString()}  mode=${MODE}  gateway=${GW}`);
say(`Node ${process.version} on ${process.platform}`);
if (!(await waitHealthy())) say('WARNING: gateway /health never returned 200');

await step('C0', async () => {
  if (MODE === 'docker') fs.writeFileSync(path.join(OUT, 'compose-ps.txt'), compose('ps'));
  section('Checkpoint 0 · services reach MySQL');
  for (const s of Object.keys(PORTS)) {
    const r = await svc(s, 'GET', '/health');
    record('C0', `${s} /health`, '200 db UP', r, r.status === 200 && r.data.db === 'UP');
  }
});

await step('C1', async () => {
  section('Checkpoint 1 · Product CRUD and validation (direct to :3001)');
  let r = await svc('product-service', 'GET', '/products');
  record('C1', 'GET /products returns the 5 seeded products', '200, 5 rows', { status: r.status, data: { count: r.data.data?.length, names: r.data.data?.map((p) => p.name) } }, r.data.data?.length === 5);
  r = await svc('product-service', 'GET', '/products?q=Mouse');
  record('C1', 'GET /products?q=Mouse filters by name', '200, 1 row', r, r.data.data?.length === 1);
  r = await svc('product-service', 'POST', '/products', { body: { name: 'Bad', price: -1 } });
  record('C1', 'POST /products with price -1', '400 VALIDATION_ERROR', r, r.status === 400);
  r = await svc('product-service', 'GET', '/products/999999');
  record('C1', 'GET /products/999999', '404 PRODUCT_NOT_FOUND', r, r.status === 404);
  r = await svc('product-service', 'POST', '/products', { body: { name: 'Webcam', price: 1590, stock: 10 } });
  record('C1', 'POST /products creates a product', '201', r, r.status === 201);
  const id = r.data.id;
  r = await svc('product-service', 'PUT', `/products/${id}`, { body: { stock: 8 } });
  record('C1', 'PUT /products/:id updates stock', '200 stock 8', r, r.status === 200 && r.data.stock === 8);
  r = await svc('product-service', 'DELETE', `/products/${id}`);
  record('C1', 'DELETE /products/:id', '204', r, r.status === 204);
});

await step('C2', async () => {
  section('Checkpoint 2 · Cart, Order and service-to-service calls');
  await svc('cart-service', 'DELETE', '/cart', { headers: U1 });
  await svc('cart-service', 'POST', '/cart/items', { headers: U1, body: { productId: 2, qty: 2 } });
  await svc('cart-service', 'POST', '/cart/items', { headers: U1, body: { productId: 3, qty: 1 } });
  let r = await svc('cart-service', 'GET', '/cart', { headers: U1 });
  record('C2', 'Cart with 2 items shows names, prices, total 2670', '200 total 2670', r, r.data.total === 2670);
  r = await svc('cart-service', 'POST', '/cart/items', { headers: U1, body: { productId: 2, qty: 999 } });
  record('C2', 'Adding more than the stock', '409 INSUFFICIENT_STOCK', r, r.status === 409);
  const before = [await stock(2), await stock(3)];
  const order = await svc('order-service', 'POST', '/orders', { headers: U1 });
  record('C2', 'POST /orders confirms the order', '201 CONFIRMED', order, order.status === 201 && order.data.status === 'CONFIRMED');
  const after = [await stock(2), await stock(3)];
  record('C2', 'Stock in product_db goes down', `[${before[0] - 2},${before[1] - 1}]`, { before, after }, after[0] === before[0] - 2 && after[1] === before[1] - 1);
  r = await svc('cart-service', 'GET', '/cart', { headers: U1 });
  record('C2', 'Cart is empty after ordering', 'items []', r, r.data.items.length === 0);
  r = await svc('order-service', 'POST', '/orders', { headers: U1 });
  record('C2', 'Ordering with an empty cart', '400 CART_EMPTY', r, r.status === 400);
  r = await svc('order-service', 'GET', `/orders/${order.data.id}`, { headers: { 'x-user-id': 'u2' } });
  record('C2', "u2 cannot read u1's order", '404 ORDER_NOT_FOUND', r, r.status === 404);
});

await step('C3', async () => {
  section('Checkpoint 3 · API Gateway routing');
  await resetGateway();
  const admin = await login('admin', 'admin123');
  const alice = await login('alice', 'alice123');
  const viaGw = await gw('GET', '/api/products');
  const direct = await svc('product-service', 'GET', '/products');
  const same = JSON.stringify(viaGw.data) === JSON.stringify(direct.data);
  record('C3', 'GET :8080/api/products equals :3001/products', 'identical data', { viaGateway: viaGw.data.data?.length, direct: direct.data.data?.length, identical: same }, same);
  const rid = `trace-${Date.now()}`;
  const r = await gw('GET', '/api/cart', { token: alice, headers: { 'x-request-id': rid } });
  record('C3', 'Response carries the same X-Request-Id', rid, { 'x-request-id': r.headers['x-request-id'] }, r.headers['x-request-id'] === rid);
  await sleep(500);
  const lines = {};
  for (const s of ['gateway', 'cart-service']) lines[s] = logs(s).split('\n').find((l) => l.includes(rid)) || null;
  record('C3', 'The same ID appears in the gateway and cart-service logs', 'found in both', lines, lines.gateway && lines['cart-service']);
  let t = await raw('GET', '/api/products/../internal/stock/release');
  record('C3', 'Path traversal (GET, --path-as-is)', '400 BAD_PATH', t, t.status === 400);
  t = await raw('POST', '/api/products/../internal/stock/release', { authorization: `Bearer ${admin}` });
  record('C3', 'Path traversal even with an admin token', '400 BAD_PATH', t, t.status === 400);
  t = await gw('POST', '/internal/stock/reserve', { body: {} });
  record('C3', 'POST /internal/stock/reserve through the gateway', '404 ROUTE_NOT_FOUND', t, t.status === 404);
  stop('cart-service');
  t = await gw('GET', '/api/cart', { token: alice });
  record('C3', 'Cart Service stopped: gateway answers 503', '503 SERVICE_UNAVAILABLE', t, t.status === 503);
  t = await gw('GET', '/healthz');
  record('C3', '...and the gateway itself keeps running', '200', t, t.status === 200);
  start('cart-service');
  await waitHealthy();
});

await step('C4', async () => {
  section('Checkpoint 4 · JWT, roles, rate limit, health');
  await resetGateway();
  let r = await gw('GET', '/api/products');
  record('C4', 'GET /api/products without a token', '200', { status: r.status, data: `${r.data.data?.length} products` }, r.status === 200);
  r = await gw('GET', '/api/cart');
  record('C4', 'GET /api/cart without a token', '401', r, r.status === 401);
  const alice = await login('alice', 'alice123');
  const admin = await login('admin', 'admin123');
  r = await gw('POST', '/api/products', { token: alice, body: { name: 'X', price: 1 } });
  record('C4', "POST /api/products with alice's token", '403', r, r.status === 403);
  r = await gw('POST', '/api/products', { token: admin, body: { name: 'X', price: 1 } });
  record('C4', "POST /api/products with admin's token", '201', r, r.status === 201);
  if (r.data?.id) await gw('DELETE', `/api/products/${r.data.id}`, { token: admin });
  r = await gw('GET', '/api/cart', { token: alice, headers: { 'x-user-id': 'u2' } });
  record('C4', 'alice sends a forged X-User-Id: u2', 'userId u1', r, r.data.userId === 'u1');
  r = await gw('GET', '/health');
  record('C4', 'GET /health lists all three services', '200 UP', r, r.status === 200);
  await resetGateway();
  const statuses = [];
  let last;
  for (let i = 0; i < 11; i++) { last = await gw('POST', '/auth/login', { body: { username: 'x', password: 'y' } }); statuses.push(last.status); }
  record('C4', '11 wrong logins within a minute', '11th is 429', { statuses: statuses.join(','), last: last.data }, statuses[10] === 429 && statuses.slice(0, 10).every((s) => s === 401));

  // expired token: a throw-away second gateway on :8081 with a 10 s token lifetime
  const exp = 'http://localhost:8081';
  const name = `${PROJECT}-gw-expiry`;
  if (MODE === 'native') native('start-expiry-gateway');
  else compose('run', '-d', '--rm', '--name', name, '-p', '8081:8080', '-e', 'JWT_EXPIRES_IN=10s', 'gateway');
  try {
    let tok;
    for (let i = 0; i < 20 && !tok; i++) { await sleep(1000); tok = (await http_(`${exp}/auth/login`, { method: 'POST', body: { username: 'alice', password: 'alice123' } })).data?.accessToken; }
    await sleep(12000);
    r = await http_(`${exp}/auth/me`, { headers: { authorization: `Bearer ${tok}` } });
    record('C4', 'Token used after it expired (JWT_EXPIRES_IN=10s)', '401 Token expired', r, r.status === 401 && r.data.message === 'Token expired');
  } finally {
    if (MODE === 'native') native('stop', 'gateway-expiry');
    else run('docker', ['rm', '-f', name]); // the temporary container this script created
  }
});

await step('C5', async () => {
  section('Checkpoint 5 · node tests/e2e.mjs');
  await resetGateway();
  let out;
  try { out = run('node', ['tests/e2e.mjs'], { GATEWAY_URL: GW }); }
  catch (e) { out = `${e.stdout || ''}\n${e.stderr || ''}`; }
  fs.writeFileSync(path.join(OUT, 'e2e-output.txt'), out);
  say(out);
  const summary = (out.match(/Result: .*/) || ['no result line'])[0];
  record('C5', '26-check end-to-end test', '26 passed, 0 failed', { summary }, summary.includes('26 passed, 0 failed'));
});

await step('E', async () => {
  section('Step 5.6 · experiments');
  await resetGateway();
  const alice = await login('alice', 'alice123');
  await gw('DELETE', '/api/cart', { token: alice });
  await gw('POST', '/api/cart/items', { token: alice, body: { productId: 2, qty: 1 } });
  const circuit = async () => (await svc('cart-service', 'GET', '/health')).data?.productCircuit;
  let state = await circuit();
  record('E2', 'Circuit state before the outage', 'CLOSED', { productCircuit: state }, state === 'CLOSED');

  stop('product-service');
  if (MODE === 'docker') { // how long does the name of a stopped container take to fail?
    const probe = "const t=Date.now();require('dns').lookup('product-service',(e,a)=>console.log(JSON.stringify({error:e?e.code:null,address:a||null,ms:Date.now()-t})))";
    diagnostics.dnsLookupOfStoppedService = JSON.parse(compose('exec', '-T', 'gateway', 'node', '-e', probe).trim().split('\n').pop());
    say(`  INFO  DNS lookup of the stopped service: ${JSON.stringify(diagnostics.dnsLookupOfStoppedService)}`);
  }
  let r = await gw('GET', '/health');
  record('E1', 'GET /health with Product Service stopped', '503 DEGRADED', r, r.status === 503 && r.data.services?.product?.status === 'DOWN');
  r = await gw('GET', '/api/cart', { token: alice });
  record('E1', 'GET /api/cart with Product Service stopped', '200 degraded:true', r, r.status === 200 && r.data.degraded === true);
  r = await gw('POST', '/api/orders', { token: alice });
  record('E1', 'POST /api/orders with Product Service stopped', '503, no order confirmed', r, r.status === 503);

  for (let i = 1; i <= 3; i++) {
    r = await gw('GET', '/api/cart', { token: alice });
    record('E2', `GET /api/cart, extra call ${i}`, '200 degraded:true', r, r.status === 200 && r.data.degraded === true);
  }
  state = await circuit();
  record('E2', 'Cart Service circuit after repeated failures', 'OPEN', { productCircuit: state }, state === 'OPEN');
  r = await gw('GET', '/api/cart', { token: alice });
  record('E2', 'Next request while the circuit is open', 'answers in a few ms', r, r.status === 200 && r.ms < 500);

  start('product-service');
  await sleep(10000);
  await waitHealthy();
  r = await gw('GET', '/api/cart', { token: alice });
  state = await circuit();
  record('E3', 'After restart + 10 s: cart is complete again', '200 degraded:false', r, r.status === 200 && r.data.degraded === false);
  record('E3', 'Circuit returns to CLOSED', 'CLOSED', { productCircuit: state }, state === 'CLOSED');

  await resetGateway();
  const before = await stock(2);
  r = await gw('POST', '/api/orders', { token: alice, headers: { 'x-simulate-payment': 'fail' } });
  record('E4', 'Order with X-Simulate-Payment: fail', '402 FAILED PAYMENT_DECLINED', r, r.status === 402 && r.data.status === 'FAILED');
  const after = await stock(2);
  record('E4', 'Stock is back to its original value', String(before), { before, after }, before === after);

  const key = `exp5-${Date.now()}`;
  const a = await gw('POST', '/api/orders', { token: alice, headers: { 'idempotency-key': key } });
  record('E5', 'First POST /api/orders with Idempotency-Key', '201', a, a.status === 201);
  const b = await gw('POST', '/api/orders', { token: alice, headers: { 'idempotency-key': key } });
  record('E5', 'Same request again', '200, same id, Idempotent-Replayed', { status: b.status, data: { id: b.data.id, status: b.data.status, 'idempotent-replayed': b.headers['idempotent-replayed'] } }, b.status === 200 && b.data.id === a.data.id);
});

await step('C1', async () => {
  section('Checkpoint 1 (last item) · stop MySQL');
  stop('mysql');
  await sleep(2000);
  const r = await svc('product-service', 'GET', '/health');
  record('C1', 'GET /health while MySQL is stopped', '503 DOWN', r, r.status === 503);
  start('mysql');
  const ok = await waitHealthy(120000);
  record('C1', 'System recovers after MySQL restarts', 'gateway /health 200', { recovered: ok }, ok);
});

await step('out', async () => {
  fs.writeFileSync(path.join(OUT, 'gateway-access.log'), logs('gateway'));
});
const failed = results.filter((r) => !r.pass);
say(`\n${results.length - failed.length} of ${results.length} observations matched the expected behaviour`);
failed.forEach((f) => say(`  differs: [${f.section}] ${f.name}`));
fs.writeFileSync(path.join(OUT, 'results.json'), JSON.stringify({ when: new Date().toISOString(), mode: MODE, node: process.version, platform: process.platform, diagnostics, results }, null, 2));
fs.writeFileSync(path.join(OUT, 'transcript.txt'), transcript.join('\n'));
