import { pool } from "./db";
import express, { NextFunction, Request, Response } from "express";
import { z } from "zod";
import { isTimestampFresh, verifySignature } from "./crypto";

interface RequestWithRawBody extends Request {
  rawBody?: string;
}

const DEMO_ENDPOINT_ID = "22222222-2222-2222-2222-222222222222";
const parsedPort = process.env.PORT ? Number(process.env.PORT) : 4000;
const PORT =
  Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535
    ? parsedPort
    : 4000;

let mockFailRate = 0;

const createEventSchema = z.object({
  endpointId: z.string().uuid(),
  eventType: z.string().min(1).max(128),
  payload: z.record(z.string(), z.unknown()),
});

const uuidParamSchema = z.string().uuid();

const mockChaosSchema = z.object({
  failRate: z.number().finite().min(0).max(100),
});

const app = express();

app.use(
  express.json({
    limit: "1mb",
    verify: (req, _res, buf) => {
      (req as RequestWithRawBody).rawBody = buf.toString("utf8");
    },
  })
);

app.get("/health", (_req: Request, res: Response) => {
  res.status(200).json({ ok: true, mockFailRate });
});

app.post(
  "/v1/events",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = createEventSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "Invalid request body",
          details: parsed.error.issues,
        });
        return;
      }

      const { endpointId, eventType, payload } = parsed.data;

      const endpointResult = await pool.query<{
        id: string;
        workspace_id: string;
      }>(
        "SELECT id, workspace_id FROM endpoints WHERE id = $1 AND is_active = TRUE",
        [endpointId]
      );

      if (endpointResult.rowCount === 0) {
        res.status(404).json({ error: "Active endpoint not found" });
        return;
      }

      const insertResult = await pool.query<{ id: string; status: string }>(
        `INSERT INTO deliveries (workspace_id, endpoint_id, event_type, payload, status)
         VALUES ($1, $2, $3, $4::jsonb, 'pending')
         RETURNING id, status`,
        [
          endpointResult.rows[0].workspace_id,
          endpointId,
          eventType,
          JSON.stringify(payload),
        ]
      );

      res.status(202).json(insertResult.rows[0]);
    } catch (err) {
      next(err);
    }
  }
);

app.post(
  "/v1/deliveries/:id/replay",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsedId = uuidParamSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        res.status(400).json({ error: "Invalid delivery ID" });
        return;
      }

      const id = parsedId.data;

      const updateResult = await pool.query<{
        id: string;
        status: string;
        attempt_count: number;
      }>(
        `UPDATE deliveries
         SET status = 'pending',
             attempt_count = 0,
             next_retry_at = NOW(),
             locked_at = NULL
         WHERE id = $1 AND status = 'dlq'
         RETURNING id, status, attempt_count`,
        [id]
      );

      if (updateResult.rowCount === 1) {
        res.status(200).json(updateResult.rows[0]);
        return;
      }

      const existingResult = await pool.query<{ status: string }>(
        "SELECT status FROM deliveries WHERE id = $1",
        [id]
      );

      if (existingResult.rowCount === 0) {
        res.status(404).json({ error: "Delivery not found" });
        return;
      }

      res.status(409).json({
        error: "Only deliveries in 'dlq' status can be replayed",
        status: existingResult.rows[0].status,
      });
    } catch (err) {
      next(err);
    }
  }
);

app.post("/mock-chaos", (req: Request, res: Response) => {
  const parsed = mockChaosSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Invalid failRate",
      details: parsed.error.issues,
    });
    return;
  }

  mockFailRate = parsed.data.failRate;
  res.status(200).json({ failRate: mockFailRate });
});

app.post(
  "/mock-target",
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (Math.random() * 100 < mockFailRate) {
        res.status(503).json({ error: "Simulated failure" });
        return;
      }

      const timestamp = req.header("x-webhook-timestamp");
      const signature = req.header("x-webhook-signature");

      if (!timestamp || !signature) {
        res.status(401).json({ error: "Missing webhook signature headers" });
        return;
      }

      if (!isTimestampFresh(timestamp)) {
        res.status(401).json({ error: "Invalid or stale webhook timestamp" });
        return;
      }

      const rawBody = (req as RequestWithRawBody).rawBody;
      if (typeof rawBody !== "string") {
        res.status(400).json({ error: "Missing raw request body" });
        return;
      }

      let secret = process.env.MOCK_TARGET_SECRET;
      if (!secret) {
        const endpointResult = await pool.query<{ secret: string }>(
          "SELECT secret FROM endpoints WHERE id = $1",
          [DEMO_ENDPOINT_ID]
        );
        secret = endpointResult.rows[0]?.secret;
      }

      if (!secret) {
        res.status(500).json({ error: "Mock target secret is not configured" });
        return;
      }

      if (!verifySignature(secret, timestamp, rawBody, signature)) {
        res.status(401).json({ error: "Invalid webhook signature" });
        return;
      }

      res.status(200).json({ ok: true, received: true });
    } catch (err) {
      next(err);
    }
  }
);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (err instanceof SyntaxError && "body" in err) {
    res.status(400).json({ error: "Invalid JSON body" });
    return;
  }

  const message = err instanceof Error ? err.message : "Unknown error";
  console.error("Unhandled server error:", message);
  res.status(500).json({ error: "Internal server error" });
});

app.listen(PORT, () => {
  console.log(`Webhook gateway API listening on http://localhost:${PORT}`);
});
