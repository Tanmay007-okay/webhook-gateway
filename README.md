# Webhook Gateway

Self-hosted, PostgreSQL-backed webhook delivery engine and replay console featuring HMAC-SHA256 signing, `FOR UPDATE SKIP LOCKED` horizontal worker pools, exponential backoff with jitter, atomic dead-letter queue (DLQ) replay, end-to-end idempotency, a React monitoring dashboard, and one-command Docker Compose — no Redis, external broker, or ORM required.

[![CI](https://github.com/Tanmay007-okay/webhook-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/Tanmay007-okay/webhook-gateway/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
![Node.js](https://img.shields.io/badge/Node.js-24-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-16-4169E1?logo=postgresql&logoColor=white)
![React](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=000000)
![Vite](https://img.shields.io/badge/Vite-6-646CFF?logo=vite&logoColor=white)
![Docker Compose](https://img.shields.io/badge/Docker%20Compose-ready-2496ED?logo=docker&logoColor=white)

Repository: [github.com/Tanmay007-okay/webhook-gateway](https://github.com/Tanmay007-okay/webhook-gateway)

## Dashboard Preview

### Operations Console Overview
![Webhook Gateway dashboard showing API Online health, KPI summary cards, Trigger Event and Mock Target Chaos controls, and deliveries table with DLQ and Succeeded events](docs/screenshots/dashboard-overview.png)

*(Note: `dashboard-overview.png` was captured prior to adding the `p50`/`p95` sub-label inside the Avg Latency card and the optional `Idempotency Key` input inside Trigger Test Event.)*

### Delivery Details Drawer & Replay History
![Delivery Details slide-over drawer showing subscription.renewed payload and chronological HTTP 503, HTTP 503, and replayed HTTP 200 attempt history](docs/screenshots/delivery-drawer-replay.png)

<!-- Optional demo GIF slot (add docs/screenshots/chaos-dlq-demo.gif to enable):
### Chaos to DLQ Replay Demo
![Chaos to DLQ replay demo GIF](docs/screenshots/chaos-dlq-demo.gif)
-->

## Architecture

```mermaid
flowchart LR
    Producer["Event Producer"] -->|"POST /v1/events\noptional Idempotency-Key"| API["Express API Gateway\napi/src/server.ts :4000"]
    UI["React + Vite Dashboard\nweb/ :5173"] -->|"Vite dev proxy or Nginx\n/v1, /mock-chaos, /health"| API
    API -->|"202 new / 200 deduplicated\nINSERT ON CONFLICT DO NOTHING"| DB[("PostgreSQL 16\nworkspaces, endpoints,\ndeliveries, delivery_attempts")]
    API -.->|"POST /v1/deliveries/:id/replay\nAtomic UPDATE WHERE status='dlq'"| DB
    Workers["Worker Pool\napi/src/worker.ts\n--scale worker=N"] -->|"FOR UPDATE SKIP LOCKED\n+ 2m stale-lock sweeper"| DB
    Workers -->|"POST rawBody, 10s timeout\nX-Webhook-Delivery-Id, Timestamp, Signature"| Target["Target Endpoint /\nPOST /mock-target Chaos Mode"]
    Target -->|"2048-byte UTF-8-safe receipt\nsucceeded / retrying / dlq"| Workers
```

Event ingestion (`api/src/server.ts`) never performs outbound `fetch()` calls. The API gateway and worker processes run as separate OS processes (or containers) communicating exclusively through PostgreSQL.

## Core Engineering Highlights

- **HMAC-SHA256 Signing & Replay Protection (`api/src/crypto.ts`, `api/src/server.ts`):**
  - The worker serializes `JSON.stringify(payload)` once into `rawBody`, signs `${timestamp}.${rawBody}` with HMAC-SHA256, and transmits that exact string with `X-Webhook-Delivery-Id`, `X-Webhook-Timestamp` (Unix seconds), and `X-Webhook-Signature` (64-char hex digest).
  - `/mock-target` captures raw wire bytes via `express.json({ verify })`, enforces a `300s` timestamp drift window (`MAX_TIMESTAMP_DRIFT_SECONDS`), validates hex format, compares digests with `crypto.timingSafeEqual` after buffer length check, and echoes `deliveryId` in its `200` response.
  - All read endpoints explicitly project columns to exclude `endpoints.secret`.
- **Concurrent Queue (`FOR UPDATE SKIP LOCKED`) & Recovery (`api/src/worker.ts`):**
  - Each poll tick (`WORKER_POLL_MS`, default `1500`; `WORKER_BATCH_SIZE`, default `10`) sweeps stale locks (`status = 'processing'` and `locked_at < NOW() - INTERVAL '2 minutes'`) back to `'retrying'`.
  - Due rows are claimed inside a dedicated `pg` client transaction (`BEGIN` -> `SELECT ... ORDER BY next_retry_at ASC, id ASC LIMIT $1 FOR UPDATE SKIP LOCKED` -> `UPDATE ... SET status = 'processing', locked_at = NOW(), attempt_count = d.attempt_count + 1` -> `COMMIT`), enabling zero-duplicate horizontal scaling across multiple workers.
  - Outbound HTTP requests run outside DB transactions with `AbortSignal.timeout(10000)`. Attempt inserts and delivery status updates commit together in a single transaction.
  - Missing or inactive endpoints transition straight to `'dlq'` with an audit receipt (`Endpoint not found` / `Endpoint is inactive`).
- **Worker Hardening & Atomic DLQ Replay (`api/src/workerLogic.ts`, `api/src/server.ts`):**
  - **Permanent `4xx` fast-fail:** `decideDeliveryOutcome` marks `2xx` (without error) as `'succeeded'`, fast-fails permanent `4xx` responses (excluding `408` and `429`) straight to `'dlq'`, and retries transient `408`/`429`/`5xx` and timeout/network errors until `max_attempts`.
  - **Jitter past the cap:** `computeBackoffMs` caps the exponential base at `60000 ms` first, then adds `0..1000 ms` bounded jitter: `min(60000, 1000 * 2^(attemptCount - 1)) + round(random * 1000)` (`~1s, 2s, 4s, 8s, 16s, 32s`, and `60000..61000 ms` at attempt 7+).
  - **UTF-8-safe receipt truncation:** `truncateResponseBody` caps stored `response_body` to `2048` UTF-8 bytes by iterating Unicode code points (never splitting multi-byte chars or surrogate pairs) and appending `... [truncated]`.
  - **Atomic replay:** `POST /v1/deliveries/:id/replay` runs `UPDATE deliveries SET status = 'pending', attempt_count = 0, next_retry_at = NOW(), locked_at = NULL WHERE id = $1 AND status = 'dlq'`, returning `200` or `409 Conflict` while preserving chronological `delivery_attempts` history (`ORDER BY attempted_at ASC, attempt_number ASC, id ASC`).
- **End-to-End Idempotency (`api/schema.sql`, `api/src/workerLogic.ts`, `api/src/server.ts`):**
  - Optional inbound `Idempotency-Key` header (`1–128` trimmed characters, rejecting whitespace-only, duplicate array headers, control characters, and `> 128` chars with `400`).
  - Backed by partial unique index `idx_deliveries_endpoint_idempotency` on `(endpoint_id, idempotency_key) WHERE idempotency_key IS NOT NULL` and atomic `INSERT ... ON CONFLICT DO NOTHING` — new inserts return `202` (`deduplicated: false`), while duplicates for the same endpoint return `200` (`deduplicated: true`) with the existing `id` and `status`.
  - Every outbound `POST` carries a stable `X-Webhook-Delivery-Id: <delivery.id>` across retries and manual replays (echoed by `/mock-target` for verification).
- **Metrics, CI & Dashboard Safeguards (`web/`, `.github/workflows/ci.yml`):**
  - `GET /v1/metrics/summary` returns `p50LatencyMs` and `p95LatencyMs` (`PERCENTILE_CONT`, filtered on `duration_ms IS NOT NULL`) alongside `avgLatencyMs`, keeping `null` instead of `0` or `NaN` when empty.
  - Pure DB-free unit tests via `api/src/workerLogic.ts` run cleanly with zero `DATABASE_URL` in CI.
  - Dashboard (`web/`): same-origin proxy (Vite in dev, Nginx in Compose), `activeOnly=true` on Trigger Event vs. `activeOnly=false` on filter dropdown (labeling inactive endpoints `(inactive)`), `key={attempt.id}` for repeated replayed `attempt_number`, `Next retry` countdown only when `status === "retrying"`, `—` for null KPIs, explicit `Terminal Success Rate` label, auto-refresh paused on page 2+, drawer polling stopped on terminal statuses, `AbortController` request cancellation, and calm `409 Conflict` replay feedback.

## Concurrency Benchmark (`SKIP LOCKED`)

Zero-dependency benchmark comparing `1`, `2`, and `4` worker processes draining a pre-enqueued backlog of `200` events against PostgreSQL `FOR UPDATE SKIP LOCKED`:

```powershell
node bench/run-bench.mjs --workers 1,2,4 --events 200 --sink-delay-ms 40 --concurrency 20
```

- **Date:** `2026-12-28T15:55:59.581Z`
- **Machine:** `11th Gen Intel(R) Core(TM) i5-11400H @ 2.70GHz` (`12` logical cores), Windows (`Windows_NT`)
- **Runtime:** Node `v24.19.0`, PostgreSQL `postgres:16-alpine` (`webhook-gw-db`)
- **Worker defaults:** `WORKER_POLL_MS=1500`, `WORKER_BATCH_SIZE=10` (sequential `POST` inside each batch)

| Workers | Events | Drain (s) | Throughput (ev/s) | p50 Lag (ms) | p95 Lag (ms) | Max Lag (ms) | Sink Dupes | DB Dupes | Missing Headers |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 200 | 47.29 | 4.2 | 24425 | 46173 | 48321 | 0 | 0 | 0 |
| 2 | 200 | 23.03 | 8.7 | 11711 | 21898 | 22349 | 0 | 0 | 0 |
| 4 | 200 | 11.26 | 17.8 | 6991 | 11628 | 11916 | 0 | 0 | 0 |

- **Metrics:** `Drain (s)` = worker launch to final sink hit; `p50/p95/Max Lag (ms)` = `first delivery_attempts.attempted_at - drainStartMs`; `Sink Dupes` = duplicate `X-Webhook-Delivery-Id` hits at the HTTP sink; `DB Dupes` = deliveries with `> 1` attempt row; `Missing Headers` = requests missing `X-Webhook-Delivery-Id`, `X-Webhook-Timestamp`, or `X-Webhook-Signature`.
- **Takeaway:** Throughput scaled nearly linearly (**`4.24×`** from `1` to `4` workers) with **zero duplicate deliveries** across all `600` events. Single-worker drain time is dominated by the `1500 ms` sleep after each sequential batch of `10` (`~20 ticks × (~400 ms HTTP + 1500 ms sleep)` plus startup). See [bench/README.md](./bench/README.md) for all CLI flags and details.

## Quick Start

### Option A: One-Command Docker Compose (Recommended for Reviewers)

Starts PostgreSQL (`db`, `postgres:16-alpine`), Express API (`api`, `:4000`), background worker (`worker`, no host port), and Nginx-served React dashboard (`web`, `:5173`) with zero manual `.env` setup:

```powershell
docker compose up --build
```

Scale horizontally to multiple `SKIP LOCKED` workers:

```powershell
docker compose up --build --scale worker=4
```

Stop and remove Compose containers + named volume (`pgdata`):

```powershell
docker compose down -v
```

Open **http://localhost:5173**. Nginx (`web/nginx.conf`) serves the SPA and reverse-proxies `/v1/`, `/mock-chaos`, and `/health` to `http://api:4000`. Inside fresh Compose volumes, `docker/initdb/02-docker-demo-endpoint.sql` updates seeded endpoint `22222222-2222-2222-2222-222222222222` to `http://api:4000/mock-target` so workers resolve it over Compose DNS.

Compose host-port/credential env vars (all optional, local-dev defaults):

| Variable | Default | Purpose |
| --- | --- | --- |
| `POSTGRES_USER` | `postgres` | Database user |
| `POSTGRES_PASSWORD` | `postgres` | Database password (local dev only) |
| `POSTGRES_DB` | `webhook_gw` | Database name |
| `POSTGRES_PORT` | `5432` | Host port mapped to `db:5432` |
| `API_PORT` | `4000` | Host port mapped to `api:4000` |
| `WEB_PORT` | `5173` | Host port mapped to `web:80` |
| `WORKER_POLL_MS` | `1500` | Worker poll interval in ms |
| `WORKER_BATCH_SIZE` | `10` | Max deliveries claimed per tick |

### Option B: Local Dev (Windows PowerShell + Docker DB)

#### Prerequisites
- Node.js 24+ (schema works on PostgreSQL 13+)
- Docker Desktop (running)
- PowerShell

#### 1. Clone & install dependencies

```powershell
git clone https://github.com/Tanmay007-okay/webhook-gateway.git
cd webhook-gateway
npm --prefix api install
npm --prefix web install
```

#### 2. Start PostgreSQL, load schema, and configure `api/.env`

```powershell
docker run -d --name webhook-gw-db `
  -e POSTGRES_USER=postgres `
  -e POSTGRES_PASSWORD=postgres `
  -e POSTGRES_DB=webhook_gw `
  -p 5432:5432 `
  postgres:16-alpine

Get-Content api/schema.sql -Raw | docker exec -i webhook-gw-db psql -U postgres -d webhook_gw
Copy-Item api/.env.example api/.env
```

Environment variables supported by `api/` (`api/.env` is loaded automatically by `api/src/db.ts`):

| Variable | Default | Used By | Purpose |
| --- | --- | --- | --- |
| `DATABASE_URL` | *(required)* | `api/src/db.ts` | PostgreSQL URL (`postgresql://postgres:postgres@localhost:5432/webhook_gw`) |
| `PORT` | `4000` | `api/src/server.ts` | Express API listen port |
| `WORKER_POLL_MS` | `1500` | `api/src/worker.ts` | Worker poll interval in ms |
| `WORKER_BATCH_SIZE` | `10` | `api/src/worker.ts` | Max rows claimed per `SKIP LOCKED` tick |
| `MOCK_TARGET_SECRET` | *(DB demo secret)* | `api/src/server.ts` | Optional secret override for `/mock-target` verification |

#### 3. Run the stack

From the repo root (spawns `api`, `worker`, and `web` together with prefixed logs and cleans up child process trees on exit):

```powershell
node dev.mjs
```

Or run in 3 separate terminals:

```powershell
npm --prefix api run dev:api
npm --prefix api run dev:worker
npm --prefix web run dev
```

Open **http://localhost:5173**.

### Tests, Typechecks, Builds & CI

```powershell
npm --prefix api run typecheck
$prev = $env:DATABASE_URL; $env:DATABASE_URL = ""; npm --prefix api test; $env:DATABASE_URL = $prev  # 19/19 passing (DB-free)
npm --prefix web run typecheck
npm --prefix web run build
node --check dev.mjs
node --check bench/run-bench.mjs
```

GitHub Actions (`.github/workflows/ci.yml`) runs two jobs on `push` and `pull_request` to `main`: `checks` (API typecheck + tests, web typecheck + build, `node --check dev.mjs` on Node `24`) and `schema-check` (loads `api/schema.sql` into `postgres:16` and asserts the 3 dashboard indexes exist in `pg_indexes`).

## 60-Second Chaos, Idempotency & Replay Demo

With the stack running at **http://localhost:5173**:

1. **Happy path (`0%` chaos):** Keep Mock Target Chaos at `0%` and click **Send Event** on the seeded endpoint (`http://localhost:4000/mock-target`). Watch the delivery transition to **Succeeded** (`1 / 5`).
2. **Idempotent duplicate:** Enter an **Idempotency Key** (e.g., `evt_demo_001`) and click **Send Event** twice — the first call returns `202` (new delivery), and the second returns `200` (`deduplicated: true`) pointing to the same delivery ID.
3. **Simulate outage (`100%` chaos):** Click **`100%`** in Mock Target Chaos and send another event (clear the key first). Watch it move through **Retrying** with a live `Next retry` countdown and land in **DLQ** after `5 / 5` `HTTP 503` attempts.
4. **Recover via atomic replay:** Set Chaos back to **`0%`**, open the **DLQ** row, expand the truncated/stored `Response body` receipts, and click **Replay Delivery** to watch `pending` -> **Succeeded** with a new `Try #6 (attempt 1)` **HTTP 200** receipt alongside the preserved `503` history.

Quick PowerShell test exercising `Idempotency-Key` (`202` -> `200 deduplicated: true`) against seeded demo endpoint `22222222-2222-2222-2222-222222222222`:

```powershell
$body = '{"endpointId":"22222222-2222-2222-2222-222222222222","eventType":"order.created","payload":{"orderId":"ord_1001","amount":4900}}'
$headers = @{ "Idempotency-Key" = "demo-key-001" }
Invoke-WebRequest -Method POST -Uri "http://localhost:5173/v1/events" -ContentType "application/json" -Headers $headers -Body $body -UseBasicParsing | Select-Object StatusCode, Content
Invoke-WebRequest -Method POST -Uri "http://localhost:5173/v1/events" -ContentType "application/json" -Headers $headers -Body $body -UseBasicParsing | Select-Object StatusCode, Content
```

## API Reference

All UUID path/query parameters are validated with the PostgreSQL-compatible hex regex `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i` (accepts seeded demo IDs). Empty query strings (e.g. `?status=`, `?windowHours=`) are rejected with `400`.

| Method | Path | Key Params / Headers / Body | Status Codes | Notes |
| --- | --- | --- | --- | --- |
| `GET` | `/health` | — | `200` | Returns `{ ok: true, mockFailRate }` |
| `GET` | `/v1/endpoints` | `?activeOnly=true\|false` (default `true`) | `200`, `400` | Returns `{ endpoints }`; omits `secret` |
| `GET` | `/v1/deliveries` | `?status=&endpointId=&eventType=&limit=1..100&offset>=0` | `200`, `400` | Returns `{ deliveries, total, limit, offset }`; includes `endpoint_url`, omits `payload` and `secret` |
| `GET` | `/v1/deliveries/:id` | `:id` UUID | `200`, `400`, `404` | Returns `{ delivery, attempts }` (`payload` and nullable `idempotency_key` included, `secret` omitted; attempts ordered `attempted_at ASC, attempt_number ASC, id ASC`) |
| `GET` | `/v1/metrics/summary` | `?windowHours=1..168` (optional) | `200`, `400` | Returns `{ total, byStatus, successRate, avgLatencyMs, p50LatencyMs, p95LatencyMs, mockFailRate }` (`null` when no non-null durations exist) |
| `POST` | `/v1/events` | `{ endpointId, eventType, payload }`, optional `Idempotency-Key` | `202`, `200`, `400`, `404`, `409` | Inserts `'pending'` row (`202`, `deduplicated: false`) or returns existing row (`200`, `deduplicated: true`) on duplicate `(endpoint_id, idempotency_key)` |
| `POST` | `/v1/deliveries/:id/replay` | `:id` UUID | `200`, `400`, `404`, `409` | Atomic `'dlq'` -> `'pending'` reset (`attempt_count = 0`) |
| `POST` | `/mock-chaos` | `{ failRate: 0..100 }` | `200`, `400` | Updates in-memory `mockFailRate` for `/mock-target` |
| `POST` | `/mock-target` | `X-Webhook-Delivery-Id`, `X-Webhook-Timestamp`, `X-Webhook-Signature`, raw JSON body | `200`, `400`, `401`, `500`, `503` | Simulates `503` outages; otherwise verifies 300s timestamp drift & HMAC-SHA256 and echoes `deliveryId` |

## Database Schema & Indexes

Defined idempotently in [api/schema.sql](./api/schema.sql) (PostgreSQL 13+, built-in `gen_random_uuid()`):

- **`workspaces(id, name, created_at)`** — seeded demo ID: `11111111-1111-1111-1111-111111111111`
- **`endpoints(id, workspace_id, url, secret, is_active, created_at)`** — seeded demo ID: `22222222-2222-2222-2222-222222222222` (`http://localhost:4000/mock-target`; overridden to `http://api:4000/mock-target` in Compose)
- **`deliveries(id, workspace_id, endpoint_id, event_type, payload, status, attempt_count, max_attempts, idempotency_key, next_retry_at, locked_at, created_at)`** — `status` constrained to `'pending' | 'processing' | 'retrying' | 'succeeded' | 'dlq'`
- **`delivery_attempts(id, delivery_id, attempt_number, response_status, response_body, duration_ms, error_message, attempted_at)`**

Indexes:

| Index | Table | Definition |
| --- | --- | --- |
| `idx_deliveries_due` | `deliveries` | `(next_retry_at) WHERE status IN ('pending', 'retrying')` (partial) |
| `idx_deliveries_created_id` | `deliveries` | `(created_at DESC, id DESC)` |
| `idx_deliveries_status_created_id` | `deliveries` | `(status, created_at DESC, id DESC)` |
| `idx_deliveries_endpoint_idempotency` | `deliveries` | `UNIQUE (endpoint_id, idempotency_key) WHERE idempotency_key IS NOT NULL` (partial unique) |
| `idx_delivery_attempts_attempted_at` | `delivery_attempts` | `(attempted_at)` |

## Project Structure

```text
webhook-gateway/
├── .github/
│   └── workflows/
│       └── ci.yml                       # GitHub Actions CI (checks + schema-check)
├── api/
│   ├── src/
│   │   ├── crypto.ts                    # HMAC-SHA256 signing, timingSafeEqual, 300s drift check
│   │   ├── crypto.test.ts               # 6 unit tests
│   │   ├── db.ts                        # Shared pg.Pool; loads api/.env
│   │   ├── server.ts                    # Express API gateway, read APIs, idempotency, replay, mock target
│   │   ├── worker.ts                    # SKIP LOCKED consumer, stale-lock sweeper, outbound POST
│   │   ├── workerLogic.ts               # Pure DB-free backoff, outcome, truncation & Idempotency-Key helpers
│   │   └── worker.test.ts               # 13 unit tests
│   ├── .dockerignore
│   ├── .env.example                     # Safe env variable template
│   ├── Dockerfile                       # Multi-stage node:24-alpine build (non-root runtime)
│   ├── package.json
│   ├── schema.sql                       # Tables, CHECK constraint, indexes, idempotent upgrade, demo seed
│   └── tsconfig.json
├── bench/
│   ├── README.md                        # Benchmark methodology, flags & measured results
│   └── run-bench.mjs                    # Zero-dependency 1/2/4 worker SKIP LOCKED benchmark
├── docker/
│   └── initdb/
│       └── 02-docker-demo-endpoint.sql  # Compose-only endpoint URL rewrite (http://api:4000/mock-target)
├── docs/
│   ├── screenshots/
│   │   ├── dashboard-overview.png
│   │   └── delivery-drawer-replay.png
│   └── architecture.mmd                 # Standalone Mermaid diagram
├── web/
│   ├── src/
│   │   ├── components/                  # ControlsPanel, DeliveriesTable, DeliveryDrawer, HeaderBar, StatusBadge, SummaryCards
│   │   ├── api.ts                       # Typed fetch client (omits empty query params, Idempotency-Key header)
│   │   ├── App.tsx                      # Dashboard state, visibility-aware polling, replay handling
│   │   ├── format.ts                    # Timestamp, latency, percent, countdown, JSON formatters
│   │   ├── main.tsx
│   │   ├── styles.css
│   │   ├── types.ts
│   │   └── vite-env.d.ts
│   ├── .dockerignore
│   ├── Dockerfile                       # Multi-stage node:24-alpine -> nginx:alpine build
│   ├── index.html
│   ├── nginx.conf                       # SPA fallback + reverse proxy to http://api:4000
│   ├── package.json
│   ├── tsconfig.json
│   └── vite.config.ts                   # Dev proxy (/v1, /mock-chaos, /health -> :4000)
├── .dockerignore
├── .gitignore
├── AGENTS.md
├── ARCHITECTURE.md
├── dev.mjs                              # Single-command local runner (api + worker + web)
├── docker-compose.yml                   # Full-stack Compose setup (db, api, scalable worker, web)
├── LICENSE                              # MIT License
└── README.md
```

## Design Trade-offs & Production Hardening

| Current Choice | Why It Fits Here | At Higher Scale / Trade-off |
| --- | --- | --- |
| PostgreSQL `FOR UPDATE SKIP LOCKED` polling | Zero extra infra; transactional enqueue + audit history | High-volume fan-out benefits from `LISTEN`/`NOTIFY` wakeups or a dedicated broker (Redis/SQS/Kafka) plus table partitioning |
| At-least-once delivery + `X-Webhook-Delivery-Id` | Guarantees jobs aren't lost on worker crash (`2m` stale-lock sweeper) | Receivers must deduplicate retries using the stable `X-Webhook-Delivery-Id` header |
| Key-only `Idempotency-Key` deduplication | Simple, race-free `ON CONFLICT DO NOTHING` on `(endpoint_id, idempotency_key)` | Add a stored SHA-256 request-body hash to reject reused keys sent with mismatched payloads (`409`/`422`) |
| `LIMIT`/`OFFSET` pagination (+ Page-2 polling pause) | Simple UI paging with exact total counts (`Showing X–Y of Z`) | Switch to keyset/cursor pagination on `(created_at, id)` at large row counts |
| Reset `attempt_count = 0` on replay | Cleanly grants a fresh retry budget (`max_attempts`) | Add an immutable monotonic sequence (e.g., `BIGSERIAL`) if strict tie-free ordering is needed for same-timestamp inserts |
| Process-local `mockFailRate` | Lightweight single-instance chaos toggle for demos | Persist chaos config in PostgreSQL for multi-replica API deployments |
| Two sequential `SELECT` queries on `GET /v1/deliveries/:id` | Simple and readable for single-delivery inspection | Wrap in a `REPEATABLE READ` transaction if strict snapshot consistency between delivery status and attempts matters during active retries |
| Open single-workspace local API | Frictionless local evaluation against `/mock-target` | Before multi-tenant production: add API key auth (SHA-256 hashed, RBAC), SSRF egress blocking/allowlists, TLS-only targets, and dual-secret rotation |

## License

Released under the [MIT License](./LICENSE). Copyright (c) 2026 Tanmay Joshi.
