import crypto from "node:crypto";

export const MAX_TIMESTAMP_DRIFT_SECONDS = 300;

export function signPayload(
  secret: string,
  timestamp: string,
  rawBody: string
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
}

export function isTimestampFresh(
  timestamp: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  maxDriftSeconds: number = MAX_TIMESTAMP_DRIFT_SECONDS
): boolean {
  if (!/^\d+$/.test(timestamp)) {
    return false;
  }

  const ts = Number(timestamp);
  if (!Number.isSafeInteger(ts)) {
    return false;
  }

  return Math.abs(nowSeconds - ts) <= maxDriftSeconds;
}

export function verifySignature(
  secret: string,
  timestamp: string,
  rawBody: string,
  signatureHex: string
): boolean {
  if (!/^[0-9a-f]{64}$/i.test(signatureHex)) {
    return false;
  }

  const expected = Buffer.from(signPayload(secret, timestamp, rawBody), "hex");
  const received = Buffer.from(signatureHex, "hex");

  if (expected.length !== received.length) {
    return false;
  }

  return crypto.timingSafeEqual(expected, received);
}
