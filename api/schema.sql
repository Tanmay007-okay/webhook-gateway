-- Webhook Delivery & Replay Gateway
-- Idempotent PostgreSQL 13+ schema (uses built-in gen_random_uuid())

CREATE TABLE IF NOT EXISTS workspaces (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS endpoints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    secret TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    endpoint_id UUID NOT NULL REFERENCES endpoints(id) ON DELETE CASCADE,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CONSTRAINT deliveries_status_check
        CHECK (status IN ('pending', 'processing', 'retrying', 'succeeded', 'dlq')),
    attempt_count INT NOT NULL DEFAULT 0,
    max_attempts INT NOT NULL DEFAULT 5,
    idempotency_key TEXT,
    next_retry_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    locked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS delivery_attempts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    delivery_id UUID NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    attempt_number INT NOT NULL,
    response_status INT,
    response_body TEXT,
    duration_ms INT,
    error_message TEXT,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Partial index to keep SKIP LOCKED polling scans fast
CREATE INDEX IF NOT EXISTS idx_deliveries_due
    ON deliveries (next_retry_at)
    WHERE status IN ('pending', 'retrying');

-- Dashboard read/filter and latency-window indexes
CREATE INDEX IF NOT EXISTS idx_deliveries_created_id
    ON deliveries (created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_deliveries_status_created_id
    ON deliveries (status, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_delivery_attempts_attempted_at
    ON delivery_attempts (attempted_at);

-- Idempotent upgrade statements for existing databases
ALTER TABLE deliveries
    ADD COLUMN IF NOT EXISTS idempotency_key TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_endpoint_idempotency
    ON deliveries (endpoint_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;

-- Idempotent demo seed data
INSERT INTO workspaces (id, name)
VALUES ('11111111-1111-1111-1111-111111111111', 'Demo Workspace')
ON CONFLICT (id) DO NOTHING;

INSERT INTO endpoints (id, workspace_id, url, secret, is_active)
VALUES (
    '22222222-2222-2222-2222-222222222222',
    '11111111-1111-1111-1111-111111111111',
    'http://localhost:4000/mock-target',
    'demo_secret_change_me',
    TRUE
)
ON CONFLICT (id) DO NOTHING;
