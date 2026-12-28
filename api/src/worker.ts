import { pool } from "./db";
import { signPayload } from "./crypto";

// Importing ./db first loads api/.env before reading worker configuration.
const DEFAULT_POLL_MS = 1_500;
const DEFAULT_BATCH_SIZE = 10;
const REQUEST_TIMEOUT_MS = 10_000;
export const MAX_RESPONSE_BODY_BYTES = 2_048;
export const RESPONSE_TRUNCATION_SUFFIX = "... [truncated]";
const MAX_ERROR_MESSAGE_BYTES = 1_024;
const STALE_LOCK_INTERVAL = "2 minutes";

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const BACKOFF_JITTER_MAX_MS = 1_000;

export type DeliveryOutcome = "succeeded" | "retrying" | "dlq";

export interface DeliveryOutcomeInput {
  responseStatus: number | null;
  attemptCount: number;
  maxAttempts: number;
  hasError?: boolean;
}

interface ClaimedDelivery {
  id: string;
  endpoint_id: string;
  event_type: string;
  payload: unknown;
  attempt_count: number;
  max_attempts: number;
}

interface EndpointRow {
  url: string;
  secret: string;
  is_active: boolean;
}

interface AttemptRecord {
  deliveryId: string;
  attemptNumber: number;
  outcome: DeliveryOutcome;
  responseStatus: number | null;
  responseBody: string | null;
  durationMs: number;
  errorMessage: string | null;
  backoffMs: number | null;
}

function parsePositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

export function truncateResponseBody(
  body: string | null,
  maxBytes: number = MAX_RESPONSE_BODY_BYTES
): string | null {
  if (body === null) {
    return null;
  }

  if (Buffer.byteLength(body, "utf8") <= maxBytes) {
    return body;
  }

  const suffixBytes = Buffer.byteLength(RESPONSE_TRUNCATION_SUFFIX, "utf8");
  if (maxBytes <= suffixBytes) {
    return RESPONSE_TRUNCATION_SUFFIX.slice(0, Math.max(0, maxBytes));
  }

  const budgetBytes = maxBytes - suffixBytes;
  let usedBytes = 0;
  let prefix = "";

  // Iterate by Unicode code point so multi-byte UTF-8 sequences and surrogate pairs are never split.
  for (const char of body) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (usedBytes + charBytes > budgetBytes) {
      break;
    }
    prefix += char;
    usedBytes += charBytes;
  }

  return `${prefix}${RESPONSE_TRUNCATION_SUFFIX}`;
}

function truncateErrorMessage(message: string): string {
  return truncateResponseBody(message, MAX_ERROR_MESSAGE_BYTES) ?? "";
}

export function computeBackoffMs(
  attemptCount: number,
  randomValue: number = Math.random()
): number {
  const normalizedAttempt = Math.max(1, Math.floor(attemptCount));
  const clampedRandom = Number.isFinite(randomValue)
    ? Math.min(1, Math.max(0, randomValue))
    : 0;

  // Cap the exponential base at 60s first, then add bounded jitter (60000..61000ms at attempt 7+).
  const exponentialMs = Math.min(
    BACKOFF_MAX_MS,
    BACKOFF_BASE_MS * 2 ** (normalizedAttempt - 1)
  );
  const jitterMs = Math.round(clampedRandom * BACKOFF_JITTER_MAX_MS);

  return exponentialMs + jitterMs;
}

export function decideDeliveryOutcome({
  responseStatus,
  attemptCount,
  maxAttempts,
  hasError = false,
}: DeliveryOutcomeInput): DeliveryOutcome {
  if (
    !hasError &&
    responseStatus !== null &&
    responseStatus >= 200 &&
    responseStatus < 300
  ) {
    return "succeeded";
  }

  // Permanent 4xx errors (excluding 408 timeout and 429 rate-limit) fail fast to DLQ.
  if (
    !hasError &&
    responseStatus !== null &&
    responseStatus >= 400 &&
    responseStatus < 500 &&
    responseStatus !== 408 &&
    responseStatus !== 429
  ) {
    return "dlq";
  }

  if (attemptCount < maxAttempts) {
    return "retrying";
  }

  return "dlq";
}

async function sweepStaleLocks(): Promise<number> {
  const result = await pool.query(
    `UPDATE deliveries
     SET status = 'retrying',
         locked_at = NULL,
         next_retry_at = NOW()
     WHERE status = 'processing'
       AND locked_at < NOW() - $1::interval`,
    [STALE_LOCK_INTERVAL]
  );

  return result.rowCount ?? 0;
}

async function claimDueDeliveries(batchSize: number): Promise<ClaimedDelivery[]> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const claimed = await client.query<ClaimedDelivery>(
      `WITH due AS (
         SELECT id
         FROM deliveries
         WHERE status IN ('pending', 'retrying')
           AND next_retry_at <= NOW()
         ORDER BY next_retry_at ASC, id ASC
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       UPDATE deliveries d
       SET status = 'processing',
           locked_at = NOW(),
           attempt_count = d.attempt_count + 1
       FROM due
       WHERE d.id = due.id
       RETURNING d.id, d.endpoint_id, d.event_type, d.payload, d.attempt_count, d.max_attempts`,
      [batchSize]
    );

    await client.query("COMMIT");
    return claimed.rows;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function persistAttemptOutcome(record: AttemptRecord): Promise<void> {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    await client.query(
      `INSERT INTO delivery_attempts (
         delivery_id,
         attempt_number,
         response_status,
         response_body,
         duration_ms,
         error_message
       )
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [
        record.deliveryId,
        record.attemptNumber,
        record.responseStatus,
        record.responseBody,
        record.durationMs,
        record.errorMessage,
      ]
    );

    if (record.outcome === "retrying") {
      await client.query(
        `UPDATE deliveries
         SET status = $2,
             attempt_count = $3,
             next_retry_at = NOW() + ($4::double precision * INTERVAL '1 millisecond'),
             locked_at = NULL
         WHERE id = $1`,
        [record.deliveryId, record.outcome, record.attemptNumber, record.backoffMs ?? 0]
      );
    } else {
      await client.query(
        `UPDATE deliveries
         SET status = $2,
             attempt_count = $3,
             locked_at = NULL
         WHERE id = $1`,
        [record.deliveryId, record.outcome, record.attemptNumber]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

async function processDelivery(delivery: ClaimedDelivery): Promise<void> {
  let endpoint: EndpointRow | undefined;

  try {
    const endpointRes = await pool.query<EndpointRow>(
      "SELECT url, secret, is_active FROM endpoints WHERE id = $1",
      [delivery.endpoint_id]
    );
    endpoint = endpointRes.rows[0];
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const outcome = decideDeliveryOutcome({
      responseStatus: null,
      attemptCount: delivery.attempt_count,
      maxAttempts: delivery.max_attempts,
      hasError: true,
    });
    const backoffMs =
      outcome === "retrying" ? computeBackoffMs(delivery.attempt_count) : null;

    await persistAttemptOutcome({
      deliveryId: delivery.id,
      attemptNumber: delivery.attempt_count,
      outcome,
      responseStatus: null,
      responseBody: null,
      durationMs: 0,
      errorMessage: truncateErrorMessage(`Failed to load endpoint: ${message}`),
      backoffMs,
    });
    return;
  }

  if (!endpoint || !endpoint.is_active) {
    await persistAttemptOutcome({
      deliveryId: delivery.id,
      attemptNumber: delivery.attempt_count,
      outcome: "dlq",
      responseStatus: null,
      responseBody: null,
      durationMs: 0,
      errorMessage: endpoint ? "Endpoint is inactive" : "Endpoint not found",
      backoffMs: null,
    });
    return;
  }

  // Serialize once so the transmitted body bytes exactly match the HMAC input.
  const rawBody = JSON.stringify(delivery.payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signPayload(endpoint.secret, timestamp, rawBody);

  const startedAt = Date.now();
  let responseStatus: number | null = null;
  let responseBody: string | null = null;
  let errorMessage: string | null = null;
  let hasError = false;

  try {
    const response = await fetch(endpoint.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Webhook-Timestamp": timestamp,
        "X-Webhook-Signature": signature,
      },
      body: rawBody,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });

    responseStatus = response.status;
    const bodyText = await response.text();
    responseBody = bodyText.length > 0 ? truncateResponseBody(bodyText) : null;

    if (responseStatus < 200 || responseStatus >= 300) {
      errorMessage = `HTTP ${responseStatus}`;
    }
  } catch (err) {
    hasError = true;
    if (err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError")) {
      errorMessage = `Request timed out after ${REQUEST_TIMEOUT_MS}ms`;
    } else if (err instanceof Error) {
      errorMessage = truncateErrorMessage(err.message);
    } else {
      errorMessage = truncateErrorMessage(String(err));
    }
  }

  const durationMs = Math.max(0, Date.now() - startedAt);
  const outcome = decideDeliveryOutcome({
    responseStatus,
    attemptCount: delivery.attempt_count,
    maxAttempts: delivery.max_attempts,
    hasError,
  });
  const backoffMs =
    outcome === "retrying" ? computeBackoffMs(delivery.attempt_count) : null;

  await persistAttemptOutcome({
    deliveryId: delivery.id,
    attemptNumber: delivery.attempt_count,
    outcome,
    responseStatus,
    responseBody,
    durationMs,
    errorMessage,
    backoffMs,
  });

  console.log(
    `delivery=${delivery.id} attempt=${delivery.attempt_count}/${delivery.max_attempts} ` +
      `status=${responseStatus ?? "ERR"} outcome=${outcome} durationMs=${durationMs}`
  );
}

async function runPollTick(batchSize: number): Promise<void> {
  const sweptCount = await sweepStaleLocks();
  if (sweptCount > 0) {
    console.log(`Swept ${sweptCount} stale processing lock(s) back to retrying`);
  }

  const deliveries = await claimDueDeliveries(batchSize);
  for (const delivery of deliveries) {
    try {
      await processDelivery(delivery);
    } catch (err) {
      console.error(
        `Failed to process delivery=${delivery.id}:`,
        err instanceof Error ? err.message : err
      );
    }
  }
}

function startWorker(): void {
  const pollMs = parsePositiveIntEnv("WORKER_POLL_MS", DEFAULT_POLL_MS);
  const batchSize = parsePositiveIntEnv("WORKER_BATCH_SIZE", DEFAULT_BATCH_SIZE);

  let shuttingDown = false;
  let pollTimer: NodeJS.Timeout | null = null;
  let inFlightTick: Promise<void> | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const scheduleNext = () => {
    if (shuttingDown) {
      return;
    }

    pollTimer = setTimeout(() => {
      pollTimer = null;
      void executeTick();
    }, pollMs);
  };

  const executeTick = async () => {
    if (shuttingDown) {
      return;
    }

    inFlightTick = runPollTick(batchSize)
      .catch((err) => {
        console.error(
          "Worker poll tick failed:",
          err instanceof Error ? err.message : err
        );
      })
      .finally(() => {
        inFlightTick = null;
        scheduleNext();
      });

    await inFlightTick;
  };

  const shutdown = (signal: NodeJS.Signals) => {
    if (shutdownPromise) {
      return;
    }

    shuttingDown = true;
    console.log(`Received ${signal}, shutting down worker gracefully...`);

    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }

    shutdownPromise = (async () => {
      if (inFlightTick) {
        await inFlightTick;
      }
      await pool.end();
      process.exit(0);
    })();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  console.log(`Webhook worker started (pollMs=${pollMs}, batchSize=${batchSize})`);
  void executeTick();
}

if (require.main === module) {
  startWorker();
}
