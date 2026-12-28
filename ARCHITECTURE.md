<architecture_spec project="webhook-delivery-replay-gateway">
  <overview>
    Multi-tenant Webhook Delivery and Replay Gateway built as a two-process
    modular backend plus a React dashboard. PostgreSQL acts as both the primary
    relational store and the durable job queue (no Redis or external broker in MVP).
  </overview>

  <tech_stack>
    <runtime>Node.js 20+, TypeScript (executed in dev via tsx)</runtime>
    <api>Express, pg (raw parameterized SQL, no ORM), zod, dotenv</api>
    <database>PostgreSQL 13+</database>
    <frontend_phase_2>React + Vite + TypeScript (in web/)</frontend_phase_2>
    <testing>node:test or Vitest</testing>
  </tech_stack>

  <repo_layout>
    webhook-gateway/
    ├── api/
    │   ├── schema.sql          # Tables, CHECK constraints, partial index, demo seed
    │   ├── .env                # DATABASE_URL, PORT (gitignored)
    │   └── src/
    │       ├── db.ts           # Shared pg Pool
    │       ├── crypto.ts       # HMAC-SHA256 signing and timingSafeEqual verification
    │       ├── server.ts       # Process 1: API Gateway + Replay + Mock chaos endpoints
    │       └── worker.ts       # Process 2: SKIP LOCKED consumer + retries + stale-lock sweeper
    └── web/                    # Added only after backend loop passes tests
  </repo_layout>

  <data_flow>
    1. Event Source sends POST /v1/events with endpointId, eventType, payload,
       and optional Idempotency-Key header (1..128 trimmed chars, no control chars).
    2. API Gateway (server.ts) validates input with zod, inserts a row into
       deliveries (status='pending') — using ON CONFLICT (endpoint_id, idempotency_key)
       WHERE idempotency_key IS NOT NULL DO NOTHING when a key is supplied —
       and returns HTTP 202 Accepted immediately (or HTTP 200 with deduplicated: true
       and the existing id on a duplicate key). Never call outbound fetch() inside server.ts ingestion.
    3. Event Processor (worker.ts) polls PostgreSQL every 1-2s in a transaction
       using FOR UPDATE SKIP LOCKED (LIMIT 10) to atomically claim due rows
       where status IN ('pending','retrying') AND next_retry_at <= NOW(),
       setting status='processing', locked_at=NOW(), and incrementing attempt_count.
    4. Event Processor serializes JSON.stringify(payload) ONCE into rawBody,
       signs "${timestamp}.${rawBody}" with HMAC-SHA256 using the endpoint secret,
       and POSTs rawBody to endpoint.url with AbortSignal.timeout(10000).
       Headers: Content-Type: application/json, X-Webhook-Delivery-Id (stable delivery UUID),
       X-Webhook-Timestamp (Unix seconds), X-Webhook-Signature (hex digest).
    5. Every attempt writes an immutable receipt row to delivery_attempts
       (attempt_number, response_status, response_body snippet capped at 2048
       UTF-8 bytes with "... [truncated]", duration_ms, error_message).
    6. Retry Handler outcomes:
       - 2xx response -> status='succeeded', locked_at=NULL.
       - Permanent 4xx (400..499 except 408 and 429) -> status='dlq', locked_at=NULL
         immediately (do not burn retries on non-retryable client/auth/target errors).
       - Transient failure (408, 429, 5xx, network/timeout error) and
         attempt_count < max_attempts -> status='retrying', locked_at=NULL,
         next_retry_at = NOW() + (min(60000, 1000 * 2^(attempt_count - 1)) + round(random(0..1) * 1000)) ms.
         (Targets ~1s, 2s, 4s, 8s, 16s, 32s, and 60s–61s at attempt 7+, keeping jitter alive past the cap.)
       - Transient failure and attempt_count >= max_attempts -> status='dlq', locked_at=NULL.
    7. Manual Replay: POST /v1/deliveries/:id/replay runs an atomic UPDATE guarded
       by WHERE id = $1 AND status = 'dlq' resetting status='pending',
       attempt_count=0, next_retry_at=NOW(), locked_at=NULL. Return 409 Conflict
       if 0 rows updated.
    8. Stale-Lock Sweeper (periodic query in worker.ts): flips any row where
       status='processing' AND locked_at < NOW() - INTERVAL '2 minutes' back to
       status='retrying', locked_at=NULL so crashed workers never orphan jobs.
  </data_flow>

  <database_schema>
    - workspaces(id UUID PK, name TEXT, created_at TIMESTAMPTZ)
    - endpoints(id UUID PK, workspace_id UUID FK -> workspaces CASCADE,
                url TEXT, secret TEXT, is_active BOOLEAN, created_at TIMESTAMPTZ)
    - deliveries(id UUID PK, workspace_id UUID FK -> workspaces CASCADE,
                 endpoint_id UUID FK -> endpoints CASCADE,
                 event_type TEXT, payload JSONB,
                 status TEXT CHECK IN ('pending','processing','retrying','succeeded','dlq'),
                 attempt_count INT DEFAULT 0, max_attempts INT DEFAULT 5,
                 idempotency_key TEXT,
                 next_retry_at TIMESTAMPTZ DEFAULT NOW(), locked_at TIMESTAMPTZ,
                 created_at TIMESTAMPTZ DEFAULT NOW())
    - delivery_attempts(id UUID PK, delivery_id UUID FK -> deliveries CASCADE,
                        attempt_number INT, response_status INT, response_body TEXT,
                        duration_ms INT, error_message TEXT, attempted_at TIMESTAMPTZ)
    - Partial index:
      CREATE INDEX idx_deliveries_due ON deliveries (next_retry_at)
        WHERE status IN ('pending', 'retrying');
    - Dashboard & latency indexes:
      CREATE INDEX idx_deliveries_created_id ON deliveries (created_at DESC, id DESC);
      CREATE INDEX idx_deliveries_status_created_id ON deliveries (status, created_at DESC, id DESC);
      CREATE INDEX idx_delivery_attempts_attempted_at ON delivery_attempts (attempted_at);
    - Partial unique idempotency index:
      CREATE UNIQUE INDEX idx_deliveries_endpoint_idempotency
        ON deliveries (endpoint_id, idempotency_key)
        WHERE idempotency_key IS NOT NULL;
    - Seed data: 1 demo workspace + 1 endpoint pointing to http://localhost:4000/mock-target
  </database_schema>

  <api_contracts>
    - POST /v1/events             -> Validates { endpointId, eventType, payload } via zod; returns 202 { id, status: "pending" }
    - POST /v1/deliveries/:id/replay -> Atomic DLQ-to-pending reset; returns 200 or 409 Conflict
    - POST /mock-chaos            -> Updates in-memory failRate (0..100) for testing
    - POST /mock-target           -> Returns 503 when random(0..100) < failRate; else verifies HMAC + timestamp (reject >5 min drift) and returns 200
    - [Phase 2] GET /v1/deliveries -> Keyset/cursor pagination on (created_at, id), never OFFSET
    - [Phase 2] GET /v1/stream    -> Server-Sent Events (SSE) live delivery status updates
    - [Phase 2] Auth/API Keys     -> Admin vs Viewer roles; store SHA-256 hash of API keys only
  </api_contracts>

  <constraints>
    - Keep server.ts and worker.ts as two separate OS processes.
    - Use raw parameterized SQL ($1, $2, ...); do not introduce Prisma, TypeORM, or Drizzle.
    - Do not introduce Redis, BullMQ, Kafka, or RabbitMQ for the MVP.
    - Always verify HMAC signatures with crypto.timingSafeEqual after buffer length check.
    - Always sign and transmit the exact same rawBody string; never re-stringify payload.
    - Truncate stored response_body snippets (e.g., max 1 KB) to avoid bloating Postgres rows.
    - Never commit .env files or real secrets.
  </constraints>

  <build_order>
    1. api/schema.sql + api/src/db.ts + seeded demo workspace/endpoint
    2. api/src/crypto.ts + unit tests (valid sig, tampered body, stale timestamp >5m)
    3. api/src/server.ts (POST /v1/events, /mock-chaos, /mock-target, /replay)
    4. api/src/worker.ts (SKIP LOCKED claim loop, backoff + jitter, DLQ, stale-lock sweeper)
    5. Verify end-to-end in two terminals (100% fail -> 5 attempts -> dlq -> 0% fail -> replay -> 200)
    6. Only after step 5 passes, scaffold web/ dashboard (cursor table, SSE feed, chaos slider)
  </build_order>
</architecture_spec>
