import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  MAX_TIMESTAMP_DRIFT_SECONDS,
  isTimestampFresh,
  signPayload,
  verifySignature,
} from "./crypto";

const SECRET = "test_webhook_secret";
const NOW = 1_700_000_000;
const RAW_BODY = JSON.stringify({ event: "order.created", id: "ord_123" });

describe("crypto HMAC signing and verification", () => {
  it("accepts a valid signature and fresh timestamp for the exact same rawBody", () => {
    const timestamp = String(NOW);
    const signature = signPayload(SECRET, timestamp, RAW_BODY);

    assert.equal(isTimestampFresh(timestamp, NOW), true);
    assert.equal(verifySignature(SECRET, timestamp, RAW_BODY, signature), true);
  });

  it("rejects a tampered body", () => {
    const timestamp = String(NOW);
    const signature = signPayload(SECRET, timestamp, RAW_BODY);
    const tamperedBody = `${RAW_BODY} `;

    assert.equal(
      verifySignature(SECRET, timestamp, tamperedBody, signature),
      false
    );
  });

  it("rejects a signature generated with a different secret", () => {
    const timestamp = String(NOW);
    const signature = signPayload("other_secret", timestamp, RAW_BODY);

    assert.equal(verifySignature(SECRET, timestamp, RAW_BODY, signature), false);
  });

  it("rejects empty, non-hex, and wrong-length hex signatures without throwing", () => {
    const timestamp = String(NOW);
    const validSignature = signPayload(SECRET, timestamp, RAW_BODY);

    assert.equal(verifySignature(SECRET, timestamp, RAW_BODY, ""), false);
    assert.equal(
      verifySignature(SECRET, timestamp, RAW_BODY, "z".repeat(64)),
      false
    );
    assert.equal(
      verifySignature(SECRET, timestamp, RAW_BODY, validSignature.slice(0, 62)),
      false
    );
    assert.equal(
      verifySignature(SECRET, timestamp, RAW_BODY, `${validSignature}aa`),
      false
    );
  });

  it("rejects timestamps beyond 5 minutes drift and accepts the exact boundary", () => {
    assert.equal(
      isTimestampFresh(String(NOW - MAX_TIMESTAMP_DRIFT_SECONDS - 1), NOW),
      false
    );
    assert.equal(
      isTimestampFresh(String(NOW + MAX_TIMESTAMP_DRIFT_SECONDS + 1), NOW),
      false
    );
    assert.equal(
      isTimestampFresh(String(NOW - MAX_TIMESTAMP_DRIFT_SECONDS), NOW),
      true
    );
    const futureBoundaryValid = String(NOW + MAX_TIMESTAMP_DRIFT_SECONDS);
    assert.equal(isTimestampFresh(futureBoundaryValid, NOW), true);
  });

  it("rejects non-numeric, empty, or negative timestamp headers", () => {
    assert.equal(isTimestampFresh("", NOW), false);
    assert.equal(isTimestampFresh("abc", NOW), false);
    assert.equal(isTimestampFresh("123.45", NOW), false);
    assert.equal(isTimestampFresh(`-${NOW}`, NOW), false);
    assert.equal(isTimestampFresh("9".repeat(30), NOW), false);
  });
});
