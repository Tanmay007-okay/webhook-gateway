import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKOFF_BASE_MS,
  BACKOFF_JITTER_MAX_MS,
  BACKOFF_MAX_MS,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_RESPONSE_BODY_BYTES,
  RESPONSE_TRUNCATION_SUFFIX,
  computeBackoffMs,
  decideDeliveryOutcome,
  parseIdempotencyKey,
  truncateResponseBody,
} from "./workerLogic";

describe("worker computeBackoffMs", () => {
  it("grows exponentially from base 1000ms with deterministic jitter", () => {
    assert.equal(computeBackoffMs(1, 0), BACKOFF_BASE_MS);
    assert.equal(computeBackoffMs(2, 0), BACKOFF_BASE_MS * 2);
    assert.equal(computeBackoffMs(3, 0), BACKOFF_BASE_MS * 4);
    assert.equal(computeBackoffMs(4, 0), BACKOFF_BASE_MS * 8);
    assert.equal(computeBackoffMs(6, 0), 32_000);

    assert.equal(
      computeBackoffMs(1, 0.5),
      BACKOFF_BASE_MS + Math.round(0.5 * BACKOFF_JITTER_MAX_MS)
    );
    assert.equal(computeBackoffMs(1, 1), BACKOFF_BASE_MS + BACKOFF_JITTER_MAX_MS);
  });

  it("caps the exponential base at 60000ms and keeps jitter alive past the cap", () => {
    assert.equal(computeBackoffMs(7, 0), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(7, 0.5), BACKOFF_MAX_MS + 500);
    assert.equal(computeBackoffMs(7, 1), BACKOFF_MAX_MS + BACKOFF_JITTER_MAX_MS);
    assert.equal(computeBackoffMs(20, 0), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(20, 1), BACKOFF_MAX_MS + BACKOFF_JITTER_MAX_MS);
  });

  it("stays non-negative and bounded for out-of-range inputs", () => {
    const low = computeBackoffMs(0, -5);
    const high = computeBackoffMs(1, 5);
    const nanJitter = computeBackoffMs(1, Number.NaN);
    const maxPossible = BACKOFF_MAX_MS + BACKOFF_JITTER_MAX_MS;

    assert.ok(low >= 0 && low <= maxPossible);
    assert.equal(low, BACKOFF_BASE_MS);
    assert.equal(high, BACKOFF_BASE_MS + BACKOFF_JITTER_MAX_MS);
    assert.equal(nanJitter, BACKOFF_BASE_MS);
  });
});

describe("worker decideDeliveryOutcome", () => {
  it("marks 2xx responses as succeeded", () => {
    assert.equal(
      decideDeliveryOutcome({ responseStatus: 200, attemptCount: 1, maxAttempts: 5 }),
      "succeeded"
    );
    assert.equal(
      decideDeliveryOutcome({ responseStatus: 204, attemptCount: 5, maxAttempts: 5 }),
      "succeeded"
    );
  });

  it("fast-fails permanent 4xx responses straight to dlq on attempt 1", () => {
    for (const status of [400, 401, 403, 404, 410, 422]) {
      assert.equal(
        decideDeliveryOutcome({ responseStatus: status, attemptCount: 1, maxAttempts: 5 }),
        "dlq"
      );
    }
  });

  it("retries transient 408, 429, and 5xx until maxAttempts then moves to dlq", () => {
    for (const status of [408, 429, 500, 503]) {
      assert.equal(
        decideDeliveryOutcome({ responseStatus: status, attemptCount: 1, maxAttempts: 5 }),
        "retrying"
      );
      assert.equal(
        decideDeliveryOutcome({ responseStatus: status, attemptCount: 5, maxAttempts: 5 }),
        "dlq"
      );
    }
  });

  it("retries timeout and network errors until maxAttempts then moves to dlq", () => {
    assert.equal(
      decideDeliveryOutcome({
        responseStatus: null,
        attemptCount: 1,
        maxAttempts: 5,
        hasError: true,
      }),
      "retrying"
    );
    assert.equal(
      decideDeliveryOutcome({
        responseStatus: null,
        attemptCount: 5,
        maxAttempts: 5,
        hasError: true,
      }),
      "dlq"
    );
    assert.equal(
      decideDeliveryOutcome({
        responseStatus: 200,
        attemptCount: 1,
        maxAttempts: 5,
        hasError: true,
      }),
      "retrying"
    );
  });
});

describe("worker truncateResponseBody", () => {
  it("preserves null and leaves short or exact-limit bodies untouched", () => {
    assert.equal(truncateResponseBody(null), null);
    assert.equal(truncateResponseBody('{"ok":true}'), '{"ok":true}');

    const exact = "a".repeat(MAX_RESPONSE_BODY_BYTES);
    assert.equal(truncateResponseBody(exact), exact);
  });

  it("truncates oversized ASCII bodies to <= MAX_RESPONSE_BODY_BYTES with suffix", () => {
    const oversized = "x".repeat(10_000);
    const truncated = truncateResponseBody(oversized);

    assert.ok(truncated !== null);
    assert.ok(truncated.endsWith(RESPONSE_TRUNCATION_SUFFIX));
    assert.ok(Buffer.byteLength(truncated, "utf8") <= MAX_RESPONSE_BODY_BYTES);
  });

  it("truncates multi-byte UTF-8 bodies cleanly without splitting code points", () => {
    // Each rocket emoji is 4 UTF-8 bytes (and a UTF-16 surrogate pair).
    const multiByte = "🚀".repeat(700);
    assert.ok(Buffer.byteLength(multiByte, "utf8") > MAX_RESPONSE_BODY_BYTES);

    const truncated = truncateResponseBody(multiByte);
    assert.ok(truncated !== null);
    assert.ok(truncated.endsWith(RESPONSE_TRUNCATION_SUFFIX));
    assert.ok(Buffer.byteLength(truncated, "utf8") <= MAX_RESPONSE_BODY_BYTES);
    assert.equal(truncated.includes("\uFFFD"), false);
  });
});

describe("workerLogic parseIdempotencyKey", () => {
  it("treats missing header as optional null key", () => {
    assert.deepEqual(parseIdempotencyKey(undefined), { ok: true, key: null });
  });

  it("trims valid keys up to 128 characters", () => {
    assert.deepEqual(parseIdempotencyKey("  ord_4821_v1  "), {
      ok: true,
      key: "ord_4821_v1",
    });

    const maxKey = "k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH);
    assert.deepEqual(parseIdempotencyKey(maxKey), { ok: true, key: maxKey });
  });

  it("rejects empty, whitespace-only, overlong, array, and CRLF keys", () => {
    assert.equal(parseIdempotencyKey("").ok, false);
    assert.equal(parseIdempotencyKey("   \t  ").ok, false);
    assert.equal(parseIdempotencyKey("k".repeat(MAX_IDEMPOTENCY_KEY_LENGTH + 1)).ok, false);
    assert.equal(parseIdempotencyKey(["a", "b"]).ok, false);
    assert.equal(parseIdempotencyKey("bad\r\nkey").ok, false);
    assert.equal(parseIdempotencyKey("bad\nkey").ok, false);
  });
});
