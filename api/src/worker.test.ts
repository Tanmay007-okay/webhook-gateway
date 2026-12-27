import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BACKOFF_BASE_MS,
  BACKOFF_JITTER_MAX_MS,
  BACKOFF_MAX_MS,
  computeBackoffMs,
  decideDeliveryOutcome,
} from "./worker";

describe("worker computeBackoffMs", () => {
  it("grows exponentially from base 1000ms with deterministic jitter", () => {
    assert.equal(computeBackoffMs(1, 0), BACKOFF_BASE_MS);
    assert.equal(computeBackoffMs(2, 0), BACKOFF_BASE_MS * 2);
    assert.equal(computeBackoffMs(3, 0), BACKOFF_BASE_MS * 4);
    assert.equal(computeBackoffMs(4, 0), BACKOFF_BASE_MS * 8);

    assert.equal(
      computeBackoffMs(1, 0.5),
      BACKOFF_BASE_MS + Math.round(0.5 * BACKOFF_JITTER_MAX_MS)
    );
    assert.equal(computeBackoffMs(1, 1), BACKOFF_BASE_MS + BACKOFF_JITTER_MAX_MS);
  });

  it("caps backoff at 60000ms even with maximum jitter", () => {
    assert.equal(computeBackoffMs(6, 0), 32_000);
    assert.equal(computeBackoffMs(7, 0), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(7, 0.5), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(7, 1), BACKOFF_MAX_MS);
    assert.equal(computeBackoffMs(20, 1), BACKOFF_MAX_MS);
  });

  it("stays non-negative and bounded for out-of-range inputs", () => {
    const low = computeBackoffMs(0, -5);
    const high = computeBackoffMs(1, 5);
    const nanJitter = computeBackoffMs(1, Number.NaN);

    assert.ok(low >= 0 && low <= BACKOFF_MAX_MS);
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

  it("retries 5xx, 408, and 429 until maxAttempts then moves to dlq", () => {
    for (const status of [503, 500, 408, 429]) {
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

  it("handles non-retryable 4xx per ARCHITECTURE.md (retry until maxAttempts, then dlq)", () => {
    for (const status of [400, 401, 403, 404]) {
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
});
