# Microservices Lab · Node.js + MySQL

A small online shop built as microservices (DevOps 2026, Modules 3–4).

```
Client ─▶ API Gateway :8080 ─┬─▶ Product Service :3001 ─▶ product_db
                             ├─▶ Cart Service    :3002 ─▶ cart_db
                             └─▶ Order Service   :3003 ─▶ order_db
```

Only the gateway publishes a port. The three services live on the Docker network `backend`,
and each one has its own database and MySQL user (Database-per-Service).

## Run everything (Docker Compose)

```bash
cp .env.example .env          # Windows cmd: copy .env.example .env
docker compose up -d --build
docker compose ps             # wait until all 5 containers are "healthy"
node tests/e2e.mjs            # expected: 26 passed, 0 failed
docker compose logs -f gateway
```

Stop and wipe the data: `docker compose down -v`

The login endpoint allows 10 requests per minute per IP. If you run the test several times in a
row, wait a minute or `docker compose restart gateway`.

**Windows, one click:** double-click `run-lab.bat`. It starts a clean stack (compose project
`mslab-labwork`), runs every checkpoint, the e2e test and the five experiments of Step 5.6, and
writes the results to `evidence/`.

## Run without Compose for the services

```bash
docker compose up -d mysql    # MySQL on localhost:3307
# four terminals, each after `npm install`
cd product-service && DB_PORT=3307 npm run dev
cd cart-service    && DB_PORT=3307 npm run dev
cd order-service   && DB_PORT=3307 npm run dev
cd gateway         && JWT_SECRET=dev npm run dev
```

PowerShell: `$env:DB_PORT=3307; npm run dev`

## Demo users

| username | password | role  |
|----------|----------|-------|
| alice    | alice123 | user  |
| bob      | bob123   | user  |
| admin    | admin123 | admin |

## Public API (port 8080)

| Method | Path | Access |
|--------|------|--------|
| POST | `/auth/login` | public, 10/min per IP |
| GET | `/auth/me` | user |
| GET | `/healthz` · `/health` | public (liveness · readiness) |
| GET | `/api/products`, `/api/products/:id` | public |
| POST, PUT, DELETE | `/api/products`, `/api/products/:id` | admin |
| GET, DELETE | `/api/cart` | user |
| POST | `/api/cart/items` | user |
| PATCH, DELETE | `/api/cart/items/:productId` | user |
| GET, POST | `/api/orders` | user |
| GET | `/api/orders/:id` | user |
| POST | `/api/orders/:id/cancel` | user |

`POST /api/orders` accepts `Idempotency-Key` and `X-Simulate-Payment: fail`.

## Differences from the lab guide

1. `db.js` (all three services) sets `allowPublicKeyRetrieval: true`. The mysql2 version pinned in the
   starter kit (3.26.1) otherwise rejects the first MySQL 8 login with
   `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`. In production use TLS instead.
2. Each service logs one JSON line per request with `reqId`, so one `X-Request-Id` can be followed
   through the gateway and the services.
3. `POST /orders/:id/cancel` also forwards `X-Request-Id` to Product Service.
4. `docker-compose.yml` sets the gateway's `UPSTREAM_TIMEOUT_MS` to 8000 (code default 5000). With a
   stopped container, calls hang until they time out, so Cart needs about 6.3 s (3 attempts x 2 s +
   backoff) before it can answer `degraded: true`; with 5 s the gateway returned 504 first.

## Layout

```
gateway/          route table, JWT, rate limit, proxy, aggregated health
product-service/  CRUD + internal stock reserve/release
cart-service/     cart + HTTP client with retry and circuit breaker
order-service/    Saga, idempotency, cancel
db/init/          3 databases + 3 users
tests/e2e.mjs     26 automated checks (from the starter kit, unchanged)
postman/          Postman collection
docs/             gateway design document and lab report (may be submitted separately)
tools/            evidence collector and helpers
```
