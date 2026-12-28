# Webhook Gateway

Self-hosted, PostgreSQL-backed webhook delivery engine and replay console featuring HMAC-SHA256 signing, `FOR UPDATE SKIP LOCKED` worker claims, exponential backoff with jitter, dead-letter queue (DLQ) recovery with atomic replay, and a React monitoring dashboard — no Redis, external broker, or ORM required.

![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![Express](https://img.shields.io/badge/Express-5-000000?logo=express&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-13%2B-4169E1?logo=postgresql&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=000000)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)

Repository: [github.com/Tanmay007-okay/webhook-gateway](https://github.com/Tanmay007-okay/webhook-gateway)

## Dashboard Preview

### Operations Console Overview
![Webhook Gateway dashboard showing API Online health, KPI summary cards, Trigger Event and Mock Target Chaos controls, and deliveries table with DLQ and Succeeded events](docs/screenshots/dashboard-overview.png)

### Delivery Details Drawer & Replay History
![Delivery Details slide-over drawer showing subscription.renewed payload and chronological HTTP 503, HTTP 503, and replayed HTTP 200 attempt history](docs/screenshots/delivery-drawer-replay.png)

<!-- Optional demo GIF slot (add docs/screenshots/chaos-dlq-demo.gif to enable):
### Chaos to DLQ Replay Demo
![Chaos to DLQ replay demo GIF](docs/screenshots/chaos-dlq-demo.gif)
-->

## Architecture

```mermaid
flowchart LR
    UI["React + Vite Dashboard\n(web/ :5173)"] -->|"Same-origin proxy\n/v1, /mock-chaos, /health"| API["Express API Gateway\n(api/src/server.ts :4000)"]
    API -->|"POST /v1/events -> INSERT 'pending'\nReturns 202 immediately"| DB[("PostgreSQL\n(webhook-gw-db)\nworkspaces, endpoints,\ndeliveries, delivery_attempts")]
    API -.->|"POST /v1/deliveries/:id/replay\nAtomic UPDATE WHERE status='dlq'"| DB
    Worker["Background Worker\n(api/src/worker.ts)\nSKIP LOCKED + stale-lock sweeper"] -->|"Claim due rows -> 'processing'\nRecord attempt receipts"| DB
    Worker -->|"POST rawBody (10s timeout)\nX-Webhook-Timestamp + Signature"| Target["Webhook Target /\nPOST /mock-target (Chaos Mode)"]
    Target -->|"2xx -> 'succeeded'\nFailure -> 'retrying' or 'dlq'"| Worker
```

Event ingestion (`server.ts`) never performs outbound `fetch()` calls. The API gateway and polling worker run as separate OS processes communicating exclusively through PostgreSQL.

## Core Engineering Highlights

- **HMAC-SHA256 & Replay Protection (`api/src/crypto.ts`, `api/src/server.ts`):**
  - The worker serializes `JSON.stringify(payload)` once into `rawBody`, signs `${timestamp}.${rawBody}` with HMAC-SHA256, and transmits that exact string with `X-Webhook-Delivery-Id` (stable delivery UUID across retries/replays), `X-Webhook-Timestamp` (Unix seconds), and `X-Webhook-Signature` (64-char hex digest).
  - `/mock-target` captures exact wire bytes via `express.json({ verify })`, checks timestamp drift within `300s` (`MAX_TIMESTAMP_DRIFT_SECONDS`), validates hex format, compares digests using `crypto.timingSafeEqual` after buffer length verification, and echoes `deliveryId` in its `200` JSON response.
  - All read endpoints explicitly project columns to exclude `endpoints.secret`.
- **Inbound `Idempotency-Key` Deduplication (`POST /v1/events`):**
  - Optional `Idempotency-Key` header (`1..128` trimmed characters, no control chars or duplicate header arrays) backed by partial unique index `idx_deliveries_endpoint_idempotency` on `(endpoint_id, idempotency_key) WHERE idempotency_key IS NOT NULL`.
  - Uses atomic `INSERT ... ON CONFLICT DO NOTHING` (no check-then-insert race): new inserts return `202` (`deduplicated: false`), while duplicate keys for the same endpoint return `200` (`deduplicated: true`) with the existing delivery `id` and `status`.
- **Safe Concurrent Queue (`api/src/worker.ts`):**
  - Each poll tick (`WORKER_POLL_MS`, default `1500`; `WORKER_BATCH_SIZE`, default `10`) runs a stale-lock sweeper resetting rows stuck in `'processing'` with `locked_at < NOW() - INTERVAL '2 minutes'` back to `'retrying'`.
  - Due rows are claimed inside a dedicated `pg` client transaction (`BEGIN` -> `SELECT ... WHERE status IN ('pending', 'retrying') AND next_retry_at <= NOW() ORDER BY next_retry_at ASC, id ASC LIMIT $1 FOR UPDATE SKIP LOCKED` -> `UPDATE ... SET status = 'processing', locked_at = NOW(), attempt_count = d.attempt_count + 1` -> `COMMIT`), preventing duplicate claims across concurrent workers.
  - Outbound HTTP requests run outside DB transactions with `AbortSignal.timeout(10000)`. Attempt inserts and delivery state updates commit together in a transaction after each request.
  - Missing or inactive endpoints transition straight to `'dlq'` with an audit row (`Endpoint not found` / `Endpoint is inactive`).
- **Backoff with Jitter & Atomic DLQ Replay:**
  - `computeBackoffMs` caps the exponential base at `60000ms` first, then adds bounded jitter: `min(60000, 1000 * 2^(attemptCount - 1)) + round(random * 1000)` ms (~1s, 2s, 4s, 8s, 16s, 32s, and `60000..61000ms` at attempt 7+ so jitter remains active past the cap).
  - `decideDeliveryOutcome` marks `2xx` (without transport error) as `'succeeded'`, fast-fails permanent `4xx` responses (excluding `408` and `429`) straight to `'dlq'`, retries transient `408`/`429`/`5xx` and timeout/network errors while `attemptCount < maxAttempts`, and moves rows to `'dlq'` at `maxAttempts`.
  - `POST /v1/deliveries/:id/replay` executes an atomic `UPDATE deliveries SET status = 'pending', attempt_count = 0, next_retry_at = NOW(), locked_at = NULL WHERE id = $1 AND status = 'dlq'`, returning `409 Conflict` when zero rows update.
  - Every attempt is appended immutably to `delivery_attempts` and read chronologically via `ORDER BY attempted_at ASC, attempt_number ASC, id ASC`. `truncateResponseBody` caps stored `response_body` to `2048` UTF-8 bytes (preserving Unicode code points) and appends `... [truncated]` when shortened.
- **Dashboard Safeguards (`web/`):**
  - Same-origin Vite dev proxy forwards `/v1`, `/mock-chaos`, and `/health` to `http://localhost:4000` (no CORS middleware needed in dev).
  - Trigger Event form loads `GET /v1/endpoints?activeOnly=true`; Deliveries filter dropdown loads `activeOnly=false` and labels inactive endpoints `(inactive)`.
  - Attempt timeline uses `key={attempt.id}` (not `attempt_number`, which repeats `1, 2, 1` after replay) and labels entries `Try #N (attempt M)`.
  - Live `Next retry` countdown renders only when `status === "retrying"`; `null` KPIs (`successRate`, `avgLatencyMs`) render as `—`.
  - List/metrics polling (`2500ms`) runs only when `offset === 0` and tab is visible, pausing on page 2+ to prevent `OFFSET` drift. Drawer polling (`2000ms`) stops on terminal statuses (`succeeded`, `dlq`).
  - `409 Conflict` replay responses display a warning banner and refresh drawer state without crashing.

## Quick Start

### Option A: One-Command Docker Compose (Recommended)

Starts PostgreSQL (`postgres:16-alpine`), API (`:4000`), background worker, and Nginx-served React dashboard (`:5173`) with zero manual `.env` setup:

```powershell
docker compose up --build
```

Scale horizontally to multiple `SKIP LOCKED` workers (the `worker` service exposes no host ports):

```powershell
docker compose up --build --scale worker=4
```

Stop and remove Compose containers + volume when finished:

```powershell
docker compose down -v
```

Open **http://localhost:5173** in your browser. Inside Compose, `docker/initdb/02-docker-demo-endpoint.sql` overrides the seeded demo endpoint URL to `http://api:4000/mock-target` so workers reach it over Compose DNS.

### Option B: Local Windows PowerShell & Docker DB

### Prerequisites
- Node.js 20+
- Docker Desktop (running)
- PowerShell

### 1. Clone & install dependencies

```powershell
git clone https://github.com/Tanmay007-okay/webhook-gateway.git
cd webhook-gateway
npm --prefix api install
npm --prefix web install
```

### 2. Start PostgreSQL, load schema, and configure env

Start a PostgreSQL container named `webhook-gw-db` with database `webhook_gw` (replace `<password>` with your local password):

```powershell
docker run -d --name webhook-gw-db `
  -e POSTGRES_USER=postgres `
  -e POSTGRES_PASSWORD=<password> `
  -e POSTGRES_DB=webhook_gw `
  -p 5432:5432 `
  postgres:16
```

Apply the idempotent schema and seeded demo workspace/endpoint (`api/schema.sql`):

```powershell
Get-Content api/schema.sql -Raw | docker exec -i webhook-gw-db psql -U postgres -d webhook_gw
```

Copy `api/.env.example` to `api/.env` and fill in your local `DATABASE_URL`:

```powershell
Copy-Item api/.env.example api/.env
```

Environment variables supported by `api/` (`api/.env` is loaded automatically by `api/src/db.ts`):

| Variable | Default | Used By | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | *(required)* | `api/src/db.ts` | PostgreSQL connection string (`postgresql://user:password@localhost:5432/webhook_gw`) |
| `PORT` | `4000` | `api/src/server.ts` | Express API listen port |
| `WORKER_POLL_MS` | `1500` | `api/src/worker.ts` | Worker poll interval in ms |
| `WORKER_BATCH_SIZE` | `10` | `api/src/worker.ts` | Max rows claimed per `SKIP LOCKED` tick |
| `MOCK_TARGET_SECRET` | *(DB demo secret)* | `api/src/server.ts` | Optional secret override for `/mock-target` verification |

### 3. Run the stack

From the repo root (starts `api`, `worker`, and `web` together with prefixed logs and cleans up child process trees on exit):

```powershell
node dev.mjs
```

Or run in 3 separate terminals:

```powershell
npm --prefix api run dev:api
npm --prefix api run dev:worker
npm --prefix web run dev
```

Open **http://localhost:5173** in your browser.

### 4. Verify tests & typechecks

```powershell
npm --prefix api run typecheck
npm --prefix api test              # 19/19 passing (crypto.test.ts + worker.test.ts, DB-free)
npm --prefix web run typecheck
npm --prefix web run build
```

## 60-Second Chaos & Replay Demo

With the stack running at **http://localhost:5173**:

1. **Happy path (`0%` chaos):** Keep Mock Target Chaos at `0%` and click **Send Event** on the seeded endpoint (`http://localhost:4000/mock-target`). Watch the delivery appear automatically and transition to **Succeeded** (`1 / 5`).
2. **Simulate outage (`100%` chaos):** Click **`100%`** in Mock Target Chaos and send another event. Watch it move through **Retrying** with a live `Next retry` countdown and land in **DLQ** after `5 / 5` `HTTP 503` attempts.
3. **Inspect receipts:** Click the **DLQ** row to open **Delivery Details** and expand the stored `Response body` entries inside **Attempt History**.
4. **Recover via atomic replay:** Set Mock Target Chaos back to **`0%`**, click **Replay Delivery**, and watch the row reset to `pending` -> **Succeeded** with a new `Try #6 (attempt 1)` **HTTP 200** receipt alongside the preserved `503` history.

You can also enqueue an event directly against the seeded demo endpoint (`22222222-2222-2222-2222-222222222222`):

```powershell
Invoke-RestMethod -Method POST -Uri "http://localhost:5173/v1/events" `
  -ContentType "application/json" `
  -Body '{"endpointId":"22222222-2222-2222-2222-222222222222","eventType":"order.created","payload":{"orderId":"ord_1001","amount":4900}}'
```

## Concurrency Benchmark (`SKIP LOCKED`)

Measured with `node bench/run-bench.mjs --workers 1,2,4 --events 200 --sink-delay-ms 40 --concurrency 20` on `2026-12-28` (`11th Gen Intel(R) Core(TM) i5-11400H`, 12 logical cores, Node `v24.19.0`, `postgres:16-alpine`, `WORKER_POLL_MS=1500`, `WORKER_BATCH_SIZE=10`):

| Workers | Events | Drain (s) | Throughput (ev/s) | p50 Lag (ms) | p95 Lag (ms) | Max Lag (ms) | Sink Dupes | DB Dupes | Missing Headers |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 200 | 47.29 | 4.2 | 24425 | 46173 | 48321 | 0 | 0 | 0 |
| 2 | 200 | 23.03 | 8.7 | 11711 | 21898 | 22349 | 0 | 0 | 0 |
| 4 | 200 | 11.26 | 17.8 | 6991 | 11628 | 11916 | 0 | 0 | 0 |

Zero wire-level or DB duplicate deliveries across all 600 events (~4.24× throughput gain from 1 to 4 workers). See [bench/README.md](./bench/README.md) for metric definitions and how to reproduce.

## API Reference

All UUID path/query parameters are validated with the PostgreSQL-compatible hex regex `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i` (accepts seeded demo IDs). Empty query strings (e.g. `?status=`, `?windowHours=`) are rejected with `400`.

| Method | Path | Key Params / Body | Status Codes | Notes |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | — | `200` | Returns `{ ok: true, mockFailRate }` |
| `GET` | `/v1/endpoints` | `?activeOnly=true\|false` (default `true`) | `200`, `400` | Returns `{ endpoints }`; omits `secret` |
| `GET` | `/v1/deliveries` | `?status=&endpointId=&eventType=&limit=1..100&offset>=0` | `200`, `400` | Returns `{ deliveries, total, limit, offset }`; includes `endpoint_url`, omits `payload` and `secret` |
| `GET` | `/v1/deliveries/:id` | `:id` UUID | `200`, `400`, `404` | Returns `{ delivery, attempts }` (`payload` included, `secret` omitted; attempts ordered `attempted_at ASC, attempt_number ASC, id ASC`) |
| `GET` | `/v1/metrics/summary` | `?windowHours=1..168` (optional) | `200`, `400` | Returns `{ total, byStatus, successRate, avgLatencyMs, p50LatencyMs, p95LatencyMs, mockFailRate }` (`null` when no non-null durations exist) |
| `POST` | `/v1/events` | `{ endpointId, eventType, payload }`, optional `Idempotency-Key` header | `202`, `200`, `400`, `404` | Inserts `'pending'` row (`202`) or returns existing row (`200`, `deduplicated: true`) on duplicate `(endpoint_id, idempotency_key)` |
| `POST` | `/v1/deliveries/:id/replay` | `:id` UUID | `200`, `400`, `404`, `409` | Atomic `'dlq'` -> `'pending'` reset (`attempt_count = 0`) |
| `POST` | `/mock-chaos` | `{ failRate: 0..100 }` | `200`, `400` | Updates in-memory `mockFailRate` for `/mock-target` |
| `POST` | `/mock-target` | `X-Webhook-Timestamp`, `X-Webhook-Signature`, raw JSON body | `200`, `400`, `401`, `500`, `503` | Simulates `503` outages; otherwise verifies 300s timestamp drift & HMAC-SHA256 |

### Database Schema (`api/schema.sql`)
- `workspaces(id, name, created_at)` — seeded demo ID: `11111111-1111-1111-1111-111111111111`
- `endpoints(id, workspace_id, url, secret, is_active, created_at)` — seeded demo ID: `22222222-2222-2222-2222-222222222222` (`http://localhost:4000/mock-target`)
- `deliveries(id, workspace_id, endpoint_id, event_type, payload, status, attempt_count, max_attempts, idempotency_key, next_retry_at, locked_at, created_at)` — `status` constrained to `'pending' | 'processing' | 'retrying' | 'succeeded' | 'dlq'`; indexes: `idx_deliveries_due` (partial), `idx_deliveries_created_id`, `idx_deliveries_status_created_id`, `idx_deliveries_endpoint_idempotency` (partial unique)
- `delivery_attempts(id, delivery_id, attempt_number, response_status, response_body, duration_ms, error_message, attempted_at)` — index: `idx_delivery_attempts_attempted_at`

## Project Structure

```text
webhook-gateway/
├── api/
│   ├── src/
│   │   ├── crypto.ts           # HMAC-SHA256 signing, timingSafeEqual, 300s drift check
│   │   ├── crypto.test.ts      # 6 unit tests
│   │   ├── db.ts               # Shared pg.Pool; loads api/.env
│   │   ├── server.ts           # Express API gateway, read APIs, replay, mock chaos/target
│   │   ├── worker.ts           # SKIP LOCKED consumer, backoff + jitter, DLQ, stale-lock sweeper
│   │   ├── workerLogic.ts      # Pure DB-free backoff, outcome, truncation & Idempotency-Key helpers
│   │   └── worker.test.ts      # 13 unit tests
│   ├── .env.example            # Safe env variable template
│   ├── package.json
│   ├── schema.sql              # Tables, CHECK constraint, partial index, demo seed
│   └── tsconfig.json
├── docs/
│   └── architecture.mmd        # Standalone Mermaid diagram
├── web/
│   ├── src/
│   │   ├── components/         # ControlsPanel, DeliveriesTable, DeliveryDrawer, HeaderBar, StatusBadge, SummaryCards
│   │   ├── api.ts              # Typed fetch client (omits empty query params)
│   │   ├── App.tsx             # Dashboard state, visibility-aware polling, replay handling
│   │   ├── format.ts           # Timestamp, latency, percent, countdown, JSON formatters
│   │   ├── main.tsx
│   │   ├── styles.css
│   │   ├── types.ts
│   │   └── vite-env.d.ts
│   ├── index.html
│   ├── package.json
│   ├── tsconfig.json
│   └── vite.config.ts          # Dev proxy (/v1, /mock-chaos, /health -> :4000)
├── AGENTS.md
├── ARCHITECTURE.md
├── dev.mjs                     # Single-command local runner (api + worker + web)
└── README.md
```

## Design Trade-offs & Production Hardening

| Current Choice | Why It Fits Here | At Higher Scale / Trade-off |
| --- | --- | --- |
| PostgreSQL `FOR UPDATE SKIP LOCKED` queue | Zero extra infra; transactional enqueue + audit history | High-volume fan-out benefits from Redis/SQS/Kafka plus queue partitioning |
| Fast-fail permanent `4xx` (`400`–`499` except `408`/`429`) to `dlq` | Avoids wasting retries on invalid auth/payload/URL targets *(implemented)* | Consider per-endpoint retry policies for partners that return non-standard codes |
| Jitter added after `60s` exponential cap (`60000..61000ms` at attempt 7+) | Prevents flat synchronized bursts at the cap *(implemented)* | Full/equal jitter can further spread large-fleet retries under sustained outages |
| At-least-once delivery + `X-Webhook-Delivery-Id` + 2-minute stale-lock sweeper | Prevents orphaned `'processing'` jobs if a worker crashes | Receivers can deduplicate retries using the stable `X-Webhook-Delivery-Id` header |
| Inbound `Idempotency-Key` returns existing row on `(endpoint_id, idempotency_key)` match | Atomic `ON CONFLICT DO NOTHING` prevents duplicate enqueues under concurrency *(implemented)* | Payload-mismatch detection (rejecting reused keys with differing bodies via hash comparison) is deferred |
| `LIMIT`/`OFFSET` pagination + Page-2 polling pause + dashboard indexes | Simple UI paging with total counts (`Showing X–Y of Z`) and indexed sorts (`idx_deliveries_created_id`, `idx_deliveries_status_created_id`) | Switch to keyset pagination on `(created_at, id)` at very large row counts |
| `AVG` + `PERCENTILE_CONT` (`p50`/`p95`) latency & process-local `mockFailRate` | Tail-latency visibility with `duration_ms IS NOT NULL` filtering *(implemented)* | Store chaos config in DB for multi-instance APIs; consider approximate sketches at extreme scale |
| Reset `attempt_count = 0` on replay | Cleanly grants a fresh retry budget (`max_attempts`) | Maintain an immutable monotonic sequence (e.g. `BIGSERIAL`) if strict tie-free ordering is required for same-timestamp inserts |
| UTF-8 byte-safe `truncateResponseBody` (`2048` bytes + `... [truncated]`) | Bounds row size without splitting multi-byte code points *(implemented)* | Offload full response bodies to object storage if full audit payloads are required |
| Two sequential `SELECT` queries on `GET /v1/deliveries/:id` | Simple and readable for single-delivery inspection | Wrap in a `REPEATABLE READ` snapshot if atomic consistency between delivery status and attempt rows matters during active retries |
| Open local API (no auth/SSRF guards) | Fast local demo against seeded `/mock-target` | Before multi-tenant production: add API key auth (SHA-256 hashed, RBAC), SSRF egress blocking/allowlists, TLS-only targets, and secret rotation |

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 Tanmay Joshi.
