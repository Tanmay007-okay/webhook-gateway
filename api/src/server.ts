import express, { type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { pool } from "./db";
import { isTimestampFresh, verifySignature } from "./crypto";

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

app.get("/health", (_req: Request, res: Response) => {
  res.json({ ok: true, mockFailRate });
});

app.post("/v1/events", async (req: Request, res: Response, next: NextFunction) => {
  const parsed = createEventSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.issues });
    return;
  }

  const { endpointId, eventType, payload } = parsed.data;

  try {
    const ep = await pool.query<{ id: string; workspace_id: string; is_active: boolean }>(
      "SELECT id, workspace_id, is_active FROM endpoints WHERE id = $1",
      [endpointId]
    );

    if (!ep.rowCount || !ep.rows[0].is_active) {
      res.status(404).json({ error: "Active endpoint not found" });
      return;
    }

    const inserted = await pool.query<{ id: string; status: string }>(
      `INSERT INTO deliveries (workspace_id, endpoint_id, event_type, payload, status)
       VALUES ($1, $2, $3, $4::jsonb, 'pending')
       RETURNING id, status`,
      [ep.rows[0].workspace_id, endpointId, eventType, JSON.stringify(payload)]
    );

    // Respond immediately — never call outbound fetch() inside ingestion
    res.status(202).json(inserted.rows[0]);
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

    res.status(200).json({ ok: true, received: true });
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