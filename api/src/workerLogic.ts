export const MAX_RESPONSE_BODY_BYTES = 2_048;
export const RESPONSE_TRUNCATION_SUFFIX = "... [truncated]";
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;

export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
export const BACKOFF_JITTER_MAX_MS = 1_000;

export type IdempotencyKeyResult =
  | { ok: true; key: string | null }
  | { ok: false; error: string };

export function parseIdempotencyKey(raw: unknown): IdempotencyKeyResult {
  if (raw === undefined) {
    return { ok: true, key: null };
  }

  if (typeof raw !== "string") {
    return { ok: false, error: "Idempotency-Key header must be a single string" };
  }

  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return {
      ok: false,
      error: "Idempotency-Key header must not be empty or whitespace",
    };
  }

  if (trimmed.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    return {
      ok: false,
      error: `Idempotency-Key header must be at most ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
    };
  }

  // Reject CRLF and ASCII control characters inside the key.
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return {
      ok: false,
      error: "Idempotency-Key header must not contain control characters",
    };
  }

  return { ok: true, key: trimmed };
}

export type DeliveryOutcome = "succeeded" | "retrying" | "dlq";

export interface DeliveryOutcomeInput {
  responseStatus: number | null;
  attemptCount: number;
  maxAttempts: number;
  hasError?: boolean;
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
