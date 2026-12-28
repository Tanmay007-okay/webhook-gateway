import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { isTimestampFresh, verifySignature } from "./crypto";
import { parseIdempotencyKey } from "./workerLogic";

// Importing ./db first loads api/.env before reading PORT
const PORT = Number(process.env.PORT ?? 4000);
const DEMO_ENDPOINT_ID = "22222222-2222-2222-2222-222222222222";

interface RawBodyRequest extends Request {
  rawBody?: string;
}

const app = express();

// Capture exact wire bytes once so HMAC checks aren't broken by re-stringifying JSON
app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      (req as RawBodyRequest).rawBody = buf.toString("utf8");
    },
  })
);

let mockFailRate = 0;

// Match PostgreSQL's 8-4-4-4-12 hex UUID syntax (accepts demo IDs like 22222222-2222-...)
const uuidSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    "Invalid UUID"
  );

const createEventSchema = z.object({
  endpointId: uuidSchema,
  eventType: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()),
});

const chaosSchema = z.object({
  failRate: z.number().min(0).max(100),
});

const deliveryStatusSchema = z.enum([
  "pending",
  "processing",
  "retrying",
  "succeeded",
  "dlq",
]);

const nonNegativeIntQuery = (max?: number) =>
  z
    .string()
    .regex(/^\d+$/, "Must be a non-negative integer")
    .transform((val) => Number.parseInt(val, 10))
    .refine((n) => Number.isSafeInteger(n) && (max === undefined || n <= max), {
      message: max === undefined ? "Invalid integer" : `Must be at most ${max}`,
    });

const positiveIntQuery = (min: number, max: number) =>
  z
    .string()
    .regex(/^\d+$/, "Must be an integer")
    .transform((val) => Number.parseInt(val, 10))
    .refine((n) => Number.isSafeInteger(n) && n >= min && n <= max, {
      message: `Must be an integer between ${min} and ${max}`,
    });

const endpointsQuerySchema = z.object({
  activeOnly: z.enum(["true", "false"]).default("true"),
});

const listDeliveriesQuerySchema = z.object({
  status: deliveryStatusSchema.optional(),
  endpointId: uuidSchema.optional(),
  eventType: z.string().min(1).max(128).optional(),
  limit: positiveIntQuery(1, 100).default(25),
  offset: nonNegativeIntQuery().default(0),
});

const metricsSummaryQuerySchema = z.object({
  windowHours: positiveIntQuery(1, 168).optional(),
});

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, mockFailRate });
});

app.get("/v1/endpoints", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = endpointsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters", details: parsed.error.issues });
    return;
  }

  const { activeOnly } = parsed.data;

  try {
    const query =
      activeOnly === "true"
        ? `SELECT id, workspace_id, url, is_active, created_at
           FROM endpoints
           WHERE is_active = TRUE
           ORDER BY created_at DESC`
        : `SELECT id, workspace_id, url, is_active, created_at
           FROM endpoints
           ORDER BY created_at DESC`;

    const result = await pool.query<{
      id: string;
      workspace_id: string;
      url: string;
      is_active: boolean;
      created_at: string;
    }>(query);

    res.status(200).json({ endpoints: result.rows });
  } catch (err) {
    next(err);
  }
});

app.get("/v1/deliveries", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = listDeliveriesQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters", details: parsed.error.issues });
    return;
  }

  const { status, endpointId, eventType, limit, offset } = parsed.data;
  const conditions: string[] = [];
  const params: unknown[] = [];

  if (status !== undefined) {
    params.push(status);
    conditions.push(`d.status = $${params.length}`);
  }
  if (endpointId !== undefined) {
    params.push(endpointId);
    conditions.push(`d.endpoint_id = $${params.length}`);
  }
  if (eventType !== undefined) {
    params.push(eventType);
    conditions.push(`d.event_type = $${params.length}`);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

  try {
    const countResult = await pool.query<{ total: number }>(
      `SELECT COUNT(*)::int AS total FROM deliveries d ${whereClause}`,
      params
    );

    const listParams = [...params, limit, offset];
    const listResult = await pool.query<{
      id: string;
      workspace_id: string;
      endpoint_id: string;
      endpoint_url: string;
      event_type: string;
      status: string;
      attempt_count: number;
      max_attempts: number;
      next_retry_at: string;
      locked_at: string | null;
      created_at: string;
    }>(
      `SELECT
         d.id,
         d.workspace_id,
         d.endpoint_id,
         e.url AS endpoint_url,
         d.event_type,
         d.status,
         d.attempt_count,
         d.max_attempts,
         d.next_retry_at,
         d.locked_at,
         d.created_at
       FROM deliveries d
       JOIN endpoints e ON e.id = d.endpoint_id
       ${whereClause}
       ORDER BY d.created_at DESC, d.id DESC
       LIMIT $${params.length + 1}
       OFFSET $${params.length + 2}`,
      listParams
    );

    res.status(200).json({
      deliveries: listResult.rows,
      total: countResult.rows[0].total,
      limit,
      offset,
    });
  } catch (err) {
    next(err);
  }
});

app.get("/v1/deliveries/:id", async (req: Request, res: Response, next: NextFunction) => {
  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid delivery UUID" });
    return;
  }

  const deliveryId = idParsed.data;

  try {
    const deliveryResult = await pool.query<{
      id: string;
      workspace_id: string;
      endpoint_id: string;
      endpoint_url: string;
      event_type: string;
      payload: unknown;
      status: string;
      attempt_count: number;
      max_attempts: number;
      idempotency_key: string | null;
      next_retry_at: string;
      locked_at: string | null;
      created_at: string;
    }>(
      `SELECT
         d.id,
         d.workspace_id,
         d.endpoint_id,
         e.url AS endpoint_url,
         d.event_type,
         d.payload,
         d.status,
         d.attempt_count,
         d.max_attempts,
         d.idempotency_key,
         d.next_retry_at,
         d.locked_at,
         d.created_at
       FROM deliveries d
       JOIN endpoints e ON e.id = d.endpoint_id
       WHERE d.id = $1`,
      [deliveryId]
    );

    if (!deliveryResult.rowCount) {
      res.status(404).json({ error: "Delivery not found" });
      return;
    }

    const attemptsResult = await pool.query<{
      id: string;
      delivery_id: string;
      attempt_number: number;
      response_status: number | null;
      response_body: string | null;
      duration_ms: number | null;
      error_message: string | null;
      attempted_at: string;
    }>(
      `SELECT
         id,
         delivery_id,
         attempt_number,
         response_status,
         response_body,
         duration_ms,
         error_message,
         attempted_at
       FROM delivery_attempts
       WHERE delivery_id = $1
       ORDER BY attempted_at ASC, attempt_number ASC, id ASC`,
      [deliveryId]
    );

    res.status(200).json({
      delivery: deliveryResult.rows[0],
      attempts: attemptsResult.rows,
    });
  } catch (err) {
    next(err);
  }
});

app.get("/v1/metrics/summary", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = metricsSummaryQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query parameters", details: parsed.error.issues });
    return;
  }

  const { windowHours } = parsed.data;
  const params: unknown[] = windowHours !== undefined ? [windowHours] : [];
  const deliveryWhere =
    windowHours !== undefined
      ? "WHERE created_at >= NOW() - make_interval(hours => $1)"
      : "";
  const attemptConditions: string[] = ["duration_ms IS NOT NULL"];
  if (windowHours !== undefined) {
    attemptConditions.push("attempted_at >= NOW() - make_interval(hours => $1)");
  }
  const attemptWhere = `WHERE ${attemptConditions.join(" AND ")}`;

  try {
    const countsResult = await pool.query<{
      total: number;
      pending: number;
      processing: number;
      retrying: number;
      succeeded: number;
      dlq: number;
    }>(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
         COUNT(*) FILTER (WHERE status = 'processing')::int AS processing,
         COUNT(*) FILTER (WHERE status = 'retrying')::int AS retrying,
         COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded,
         COUNT(*) FILTER (WHERE status = 'dlq')::int AS dlq
       FROM deliveries
       ${deliveryWhere}`,
      params
    );

    const latencyResult = await pool.query<{
      avg_latency_ms: string | null;
      p50_latency_ms: number | string | null;
      p95_latency_ms: number | string | null;
    }>(
      `SELECT
         AVG(duration_ms) AS avg_latency_ms,
         PERCENTILE_CONT(0.50) WITHIN GROUP (ORDER BY duration_ms) AS p50_latency_ms,
         PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY duration_ms) AS p95_latency_ms
       FROM delivery_attempts
       ${attemptWhere}`,
      params
    );

    const counts = countsResult.rows[0];
    const terminalCount = counts.succeeded + counts.dlq;
    const successRate =
      terminalCount > 0
        ? Number(((counts.succeeded / terminalCount) * 100).toFixed(1))
        : null;
    const toRoundedInt = (value: number | string | null): number | null => {
      if (value === null) {
        return null;
      }
      const num = Number(value);
      return Number.isFinite(num) ? Math.round(num) : null;
    };
    const latency = latencyResult.rows[0];
    const avgLatencyMs = toRoundedInt(latency.avg_latency_ms);
    const p50LatencyMs = toRoundedInt(latency.p50_latency_ms);
    const p95LatencyMs = toRoundedInt(latency.p95_latency_ms);

    res.status(200).json({
      total: counts.total,
      byStatus: {
        pending: counts.pending,
        processing: counts.processing,
        retrying: counts.retrying,
        succeeded: counts.succeeded,
        dlq: counts.dlq,
      },
      successRate,
      avgLatencyMs,
      p50LatencyMs,
      p95LatencyMs,
      mockFailRate,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/v1/events", async (req: Request, res: Response, next: NextFunction) => {
  // Read req.headers directly so duplicate header arrays are rejected instead of comma-joined.
  const idempotencyParsed = parseIdempotencyKey(req.headers["idempotency-key"]);
  if (!idempotencyParsed.ok) {
    res.status(400).json({ error: idempotencyParsed.error });
    return;
  }

  const parsed = createEventSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.issues });
    return;
  }

  const { endpointId, eventType, payload } = parsed.data;
  const idempotencyKey = idempotencyParsed.key;

  try {
    const ep = await pool.query<{ id: string; workspace_id: string; is_active: boolean }>(
      "SELECT id, workspace_id, is_active FROM endpoints WHERE id = $1",
      [endpointId]
    );

    if (!ep.rowCount || !ep.rows[0].is_active) {
      res.status(404).json({ error: "Active endpoint not found" });
      return;
    }

    if (idempotencyKey === null) {
      const inserted = await pool.query<{ id: string; status: string }>(
        `INSERT INTO deliveries (workspace_id, endpoint_id, event_type, payload, status)
         VALUES ($1, $2, $3, $4::jsonb, 'pending')
         RETURNING id, status`,
        [ep.rows[0].workspace_id, endpointId, eventType, JSON.stringify(payload)]
      );

      // Respond immediately — never call outbound fetch() inside ingestion
      res.status(202).json(inserted.rows[0]);
      return;
    }

    const inserted = await pool.query<{ id: string; status: string }>(
      `INSERT INTO deliveries (workspace_id, endpoint_id, event_type, payload, status, idempotency_key)
       VALUES ($1, $2, $3, $4::jsonb, 'pending', $5)
       ON CONFLICT (endpoint_id, idempotency_key) WHERE idempotency_key IS NOT NULL
       DO NOTHING
       RETURNING id, status`,
      [
        ep.rows[0].workspace_id,
        endpointId,
        eventType,
        JSON.stringify(payload),
        idempotencyKey,
      ]
    );

    if (inserted.rowCount === 1) {
      res.status(202).json({
        ...inserted.rows[0],
        idempotencyKey,
        deduplicated: false,
      });
      return;
    }

    const existing = await pool.query<{ id: string; status: string }>(
      `SELECT id, status
       FROM deliveries
       WHERE endpoint_id = $1 AND idempotency_key = $2`,
      [endpointId, idempotencyKey]
    );

    if (!existing.rowCount) {
      res.status(409).json({ error: "Conflicting delivery state for Idempotency-Key" });
      return;
    }

    res.status(200).json({
      ...existing.rows[0],
      idempotencyKey,
      deduplicated: true,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/v1/deliveries/:id/replay", async (req: Request, res: Response, next: NextFunction) => {
  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid delivery UUID" });
    return;
  }

  const deliveryId = idParsed.data;

  try {
    // Atomic guard: double-clicking Replay cannot queue the same DLQ row twice
    const updated = await pool.query<{ id: string; status: string; attempt_count: number }>(
      `UPDATE deliveries
       SET status = 'pending',
           attempt_count = 0,
           next_retry_at = NOW(),
           locked_at = NULL
       WHERE id = $1 AND status = 'dlq'
       RETURNING id, status, attempt_count`,
      [deliveryId]
    );

    if (updated.rowCount === 1) {
      res.status(200).json(updated.rows[0]);
      return;
    }

    const existing = await pool.query<{ status: string }>(
      "SELECT status FROM deliveries WHERE id = $1",
      [deliveryId]
    );

    if (!existing.rowCount) {
      res.status(404).json({ error: "Delivery not found" });
      return;
    }

    res.status(409).json({
      error: `Only deliveries in 'dlq' can be replayed (current status: '${existing.rows[0].status}')`,
    });
  } catch (err) {
    next(err);
  }
});

app.post("/mock-chaos", (req: Request, res: Response) => {
  const parsed = chaosSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "failRate must be a number between 0 and 100" });
    return;
  }

  mockFailRate = parsed.data.failRate;
  res.status(200).json({ failRate: mockFailRate });
});

app.post("/mock-target", async (req: RawBodyRequest, res: Response, next: NextFunction) => {
  if (Math.random() * 100 < mockFailRate) {
    res.status(503).json({ error: "Simulated downstream outage", failRate: mockFailRate });
    return;
  }

  const timestamp = req.header("x-webhook-timestamp");
  const signature = req.header("x-webhook-signature");

  if (!timestamp || !signature) {
    res.status(401).json({ error: "Missing webhook signature headers" });
    return;
  }

  if (!isTimestampFresh(timestamp)) {
    res.status(401).json({ error: "Stale or invalid webhook timestamp" });
    return;
  }

  if (typeof req.rawBody !== "string") {
    res.status(400).json({ error: "Raw request body unavailable" });
    return;
  }

  try {
    let secret = process.env.MOCK_TARGET_SECRET;
    if (!secret) {
      const ep = await pool.query<{ secret: string }>(
        "SELECT secret FROM endpoints WHERE id = $1",
        [DEMO_ENDPOINT_ID]
      );
      if (!ep.rowCount) {
        res.status(500).json({ error: "Demo endpoint secret not found" });
        return;
      }
      secret = ep.rows[0].secret;
    }

    if (!verifySignature(secret, timestamp, req.rawBody, signature)) {
      res.status(401).json({ error: "Invalid HMAC signature" });
      return;
    }

    res.status(200).json({
      ok: true,
      received: true,
      deliveryId: req.header("x-webhook-delivery-id") ?? null,
    });
  } catch (err) {
    next(err);
  }
});

// Handle malformed JSON cleanly instead of returning an HTML stack trace
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  console.error("Unhandled API error:", err instanceof Error ? err.message : err);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, () => {
  console.log(`Webhook API listening on http://localhost:${PORT}`);
});