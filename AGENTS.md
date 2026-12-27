# AGENTS.md

Concise guide for working on `webhook-gateway`.

## Architecture
- Two-process backend inside `api/` (no ORM, no Redis/external broker in MVP):
  - `api/src/server.ts` — Express API gateway (`POST /v1/events`, `POST /v1/deliveries/:id/replay`, `POST /mock-chaos`, `POST /mock-target`, `GET /health`). Never perform outbound `fetch()` during event ingestion.
  - `api/src/worker.ts` — Durable polling consumer using PostgreSQL `FOR UPDATE SKIP LOCKED`, exponential backoff with jitter, DLQ transitions, and a stale-lock sweeper (`status = 'processing'` older than 2 minutes).
  - `api/src/db.ts` — Shared `pg.Pool`; loads `api/.env` on import (always import `./db` before reading env vars).
  - `api/src/crypto.ts` — HMAC-SHA256 signing and `crypto.timingSafeEqual` verification with 300s timestamp drift check.
- TypeScript config: `strict: true`, `module: CommonJS`, `moduleResolution: node`, executed via `tsx`.

## Database Schema (`api/schema.sql`)
- `workspaces(id, name, created_at)`
- `endpoints(id, workspace_id, url, secret, is_active, created_at)`
- `deliveries(id, workspace_id, endpoint_id, event_type, payload, status, attempt_count, max_attempts, next_retry_at, locked_at, created_at)`
  - Allowed statuses: `'pending' | 'processing' | 'retrying' | 'succeeded' | 'dlq'`
  - Partial index: `idx_deliveries_due` on `(next_retry_at) WHERE status IN ('pending', 'retrying')`
- `delivery_attempts(id, delivery_id, attempt_number, response_status, response_body, duration_ms, error_message, attempted_at)`
- Seeded demo IDs:
  - Workspace: `11111111-1111-1111-1111-111111111111`
  - Endpoint: `22222222-2222-2222-2222-222222222222` (`http://localhost:4000/mock-target`)

## Coding & Security Rules
- Always use raw parameterized SQL (`$1, $2, ...`); never interpolate untrusted input.
- Validate UUIDs with the PostgreSQL-compatible hex regex `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i` (accepts seeded demo UUIDs).
- Sign and transmit the exact same `rawBody` string; never re-stringify payload before verification. Verify HMAC digests with length check + `crypto.timingSafeEqual`.
- Truncate stored `response_body` snippets to 1 KB.
- Never open, print, log, modify, or commit `api/.env`, passwords, or `DATABASE_URL`.

## Verification & Git Rules
- Run from `api/`: `npm run typecheck` and `npm test` (`node:test` via `tsx`).
- Do NOT run `npm run build` unless explicitly requested; never commit `dist/` or `node_modules/`.
- Always stage explicit file paths (`git add <file> ...`); never use `git add .` or force-push.
- Clean up only synthetic test deliveries (`DELETE FROM deliveries WHERE id IN (...)`) after live verification.
