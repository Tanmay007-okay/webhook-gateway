import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const API_DIR = path.join(REPO_ROOT, "api");
const TSX_CLI = path.join(API_DIR, "node_modules", "tsx", "dist", "cli.mjs");
const BENCH_WORKSPACE_ID = "11111111-1111-1111-1111-111111111111";
const BENCH_ENDPOINT_ID = "55555555-5555-5555-5555-555555555555";
const IS_WINDOWS = process.platform === "win32";

function parseArgs(argv) {
  const opts = {
    workers: [1, 2, 4],
    events: 200,
    sinkDelayMs: 40,
    concurrency: 20,
    dbContainer: process.env.BENCH_DB_CONTAINER || "webhook-gw-db",
    dbUser: process.env.BENCH_DB_USER || "postgres",
    dbName: process.env.BENCH_DB_NAME || "webhook_gw",
    pollMs: process.env.BENCH_WORKER_POLL_MS || "",
    batchSize: process.env.BENCH_WORKER_BATCH_SIZE || "",
    keepData: false,
    json: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      i += 1;
      if (i >= argv.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      return argv[i];
    };

    switch (arg) {
      case "--workers":
        opts.workers = next()
          .split(",")
          .map((v) => Number.parseInt(v.trim(), 10))
          .filter((n) => Number.isInteger(n) && n > 0);
        if (opts.workers.length === 0) {
          throw new Error("--workers must contain positive integers (e.g. 1,2,4)");
        }
        break;
      case "--events":
        opts.events = Number.parseInt(next(), 10);
        break;
      case "--sink-delay-ms":
        opts.sinkDelayMs = Number.parseInt(next(), 10);
        break;
      case "--concurrency":
        opts.concurrency = Number.parseInt(next(), 10);
        break;
      case "--db-container":
        opts.dbContainer = next();
        break;
      case "--db-user":
        opts.dbUser = next();
        break;
      case "--db-name":
        opts.dbName = next();
        break;
      case "--poll-ms":
        opts.pollMs = next();
        break;
      case "--batch-size":
        opts.batchSize = next();
        break;
      case "--keep-data":
        opts.keepData = true;
        break;
      case "--json":
        opts.json = true;
        break;
      default:
        throw new Error(`Unknown flag: ${arg}`);
    }
  }

  return opts;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      server.close(() => {
        if (!addr || typeof addr === "string") {
          reject(new Error("Could not allocate free port"));
          return;
        }
        resolve(addr.port);
      });
    });
    server.on("error", reject);
  });
}

function runPsql(opts, sql) {
  const res = spawnSync(
    "docker",
    [
      "exec",
      opts.dbContainer,
      "psql",
      "-U",
      opts.dbUser,
      "-d",
      opts.dbName,
      "-v",
      "ON_ERROR_STOP=1",
      "-qtA",
      "-c",
      sql,
    ],
    { encoding: "utf8", windowsHide: true }
  );

  if (res.error) {
    throw new Error(`Failed to execute docker psql: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(`psql failed (exit ${res.status}): ${(res.stderr || "").trim()}`);
  }
  return (res.stdout || "").trim();
}

function killTree(child) {
  if (!child || !child.pid || child.exitCode !== null) {
    return Promise.resolve();
  }
  if (IS_WINDOWS) {
    return new Promise((resolve) => {
      const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      const timer = setTimeout(resolve, 4000);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      killer.once("close", done);
      killer.once("error", done);
    });
  }
  try {
    child.kill("SIGTERM");
  } catch {}
  return Promise.resolve();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function percentile(sorted, p) {
  if (sorted.length === 0) {
    return null;
  }
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) {
    return Math.round(sorted[lo]);
  }
  return Math.round(sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo));
}

async function startSink(delayMs) {
  const hitsByDeliveryId = new Map();
  let missingHeaders = 0;
  let totalHits = 0;
  let lastHitMs = 0;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const deliveryId = req.headers["x-webhook-delivery-id"];
      const ts = req.headers["x-webhook-timestamp"];
      const sig = req.headers["x-webhook-signature"];

      if (
        typeof deliveryId !== "string" ||
        !deliveryId ||
        typeof ts !== "string" ||
        !ts ||
        typeof sig !== "string" ||
        !sig
      ) {
        missingHeaders += 1;
      }

      if (typeof deliveryId === "string" && deliveryId) {
        hitsByDeliveryId.set(
          deliveryId,
          (hitsByDeliveryId.get(deliveryId) || 0) + 1
        );
      }

      setTimeout(() => {
        totalHits += 1;
        lastHitMs = Date.now();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end('{"ok":true}');
      }, delayMs);
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to start bench HTTP sink");
  }

  return {
    url: `http://127.0.0.1:${addr.port}/sink`,
    reset() {
      hitsByDeliveryId.clear();
      missingHeaders = 0;
      totalHits = 0;
      lastHitMs = 0;
    },
    stats() {
      let sinkDuplicates = 0;
      for (const count of hitsByDeliveryId.values()) {
        if (count > 1) {
          sinkDuplicates += 1;
        }
      }
      return {
        totalHits,
        uniqueDeliveries: hitsByDeliveryId.size,
        sinkDuplicates,
        missingHeaders,
        lastHitMs,
      };
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

async function enqueueBatch(apiBaseUrl, events, concurrency, runTag) {
  const createdIds = [];
  let cursor = 0;
  const startedAt = Date.now();

  async function workerLoop() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= events) {
        break;
      }
      const res = await fetch(`${apiBaseUrl}/v1/events`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          endpointId: BENCH_ENDPOINT_ID,
          eventType: "bench.skip_locked",
          payload: { runTag, seq: idx },
        }),
      });
      if (res.status !== 202) {
        throw new Error(`Enqueue failed at idx=${idx}: HTTP ${res.status}`);
      }
      const json = await res.json();
      createdIds.push(json.id);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, events) }, () => workerLoop())
  );

  return {
    createdIds,
    enqueueMs: Date.now() - startedAt,
  };
}

function buildSqlUuidList(ids) {
  return ids.map((id) => `'${id}'`).join(",");
}

async function waitForAllSucceeded(opts, ids, timeoutMs = 180_000) {
  const idList = buildSqlUuidList(ids);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const raw = runPsql(
      opts,
      `SELECT COUNT(*) FROM deliveries WHERE id IN (${idList}) AND status = 'succeeded';`
    );
    const doneCount = Number.parseInt(raw, 10);
    if (doneCount === ids.length) {
      return;
    }
    await sleep(250);
  }

  const remaining = runPsql(
    opts,
    `SELECT status, COUNT(*) FROM deliveries WHERE id IN (${idList}) GROUP BY status;`
  );
  throw new Error(`Timed out waiting for all ${ids.length} deliveries (${remaining})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const sink = await startSink(opts.sinkDelayMs);
  const apiPort = await getFreePort();
  const apiBaseUrl = `http://127.0.0.1:${apiPort}`;
  const randomSecret = crypto.randomBytes(24).toString("hex");
  const allCreatedIds = [];
  const results = [];
  let apiProc = null;

  try {
    // Upsert temporary benchmark endpoint (random secret kept in memory only).
    runPsql(
      opts,
      `INSERT INTO endpoints (id, workspace_id, url, secret, is_active)
       VALUES ('${BENCH_ENDPOINT_ID}', '${BENCH_WORKSPACE_ID}', '${sink.url}', '${randomSecret}', TRUE)
       ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, secret = EXCLUDED.secret, is_active = TRUE;`
    );

    apiProc = spawn("node", [TSX_CLI, "src/server.ts"], {
      cwd: API_DIR,
      env: { ...process.env, PORT: String(apiPort) },
      stdio: "ignore",
      windowsHide: true,
    });

    let healthy = false;
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      try {
        const h = await fetch(`${apiBaseUrl}/health`);
        if (h.ok) {
          healthy = true;
          break;
        }
      } catch {}
    }
    if (!healthy) {
      throw new Error(`Benchmark API did not start on ${apiBaseUrl}`);
    }

    for (const workerCount of opts.workers) {
      sink.reset();
      const runTag = `w${workerCount}-${Date.now()}`;
      const { createdIds, enqueueMs } = await enqueueBatch(
        apiBaseUrl,
        opts.events,
        opts.concurrency,
        runTag
      );
      allCreatedIds.push(...createdIds);

      const workerProcs = [];
      const drainStartMs = Date.now();

      try {
        const workerEnv = { ...process.env };
        if (opts.pollMs) workerEnv.WORKER_POLL_MS = String(opts.pollMs);
        if (opts.batchSize) workerEnv.WORKER_BATCH_SIZE = String(opts.batchSize);

        for (let w = 0; w < workerCount; w++) {
          workerProcs.push(
            spawn("node", [TSX_CLI, "src/worker.ts"], {
              cwd: API_DIR,
              env: workerEnv,
              stdio: "ignore",
              windowsHide: true,
            })
          );
        }

        await waitForAllSucceeded(opts, createdIds);
      } finally {
        await Promise.all(workerProcs.map((p) => killTree(p)));
      }

      const sinkStats = sink.stats();
      const drainEndMs = sinkStats.lastHitMs || Date.now();
      const drainTimeSec = Math.max(0.001, (drainEndMs - drainStartMs) / 1000);
      const throughputEvPerSec = Number((opts.events / drainTimeSec).toFixed(1));

      const idList = buildSqlUuidList(createdIds);
      const lagRaw = runPsql(
        opts,
        `SELECT ROUND(EXTRACT(EPOCH FROM (MIN(attempted_at) - to_timestamp(${drainStartMs} / 1000.0))) * 1000)::int
         FROM delivery_attempts
         WHERE delivery_id IN (${idList})
         GROUP BY delivery_id;`
      );
      const lags = lagRaw
        .split(/\r?\n/)
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((n) => Number.isFinite(n))
        .sort((a, b) => a - b);

      const dbDupRaw = runPsql(
        opts,
        `SELECT COUNT(*) FROM (
           SELECT delivery_id FROM delivery_attempts
           WHERE delivery_id IN (${idList})
           GROUP BY delivery_id HAVING COUNT(*) > 1
         ) AS dupes;`
      );
      const dbDuplicates = Number.parseInt(dbDupRaw, 10) || 0;

      results.push({
        workers: workerCount,
        events: opts.events,
        enqueueMs,
        drainSec: Number(drainTimeSec.toFixed(2)),
        throughputEvPerSec,
        p50LagMs: percentile(lags, 0.5),
        p95LagMs: percentile(lags, 0.95),
        maxLagMs: lags.length > 0 ? Math.round(lags[lags.length - 1]) : null,
        sinkDuplicates: sinkStats.sinkDuplicates,
        dbDuplicates,
        missingHeaders: sinkStats.missingHeaders,
      });

      if (!opts.keepData) {
        runPsql(opts, `DELETE FROM deliveries WHERE id IN (${idList});`);
      }
    }

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            timestamp: new Date().toISOString(),
            node: process.version,
            cpu: os.cpus()[0]?.model ?? "unknown",
            logicalCores: os.cpus().length,
            params: {
              workers: opts.workers,
              events: opts.events,
              sinkDelayMs: opts.sinkDelayMs,
              concurrency: opts.concurrency,
              pollMs: opts.pollMs || "default (1500)",
              batchSize: opts.batchSize || "default (10)",
            },
            results,
          },
          null,
          2
        )
      );
    } else {
      console.log(
        `Benchmark complete (${new Date().toISOString()}) | Node ${process.version} | ` +
          `${os.cpus()[0]?.model ?? "unknown"} (${os.cpus().length} logical cores) | ` +
          `events=${opts.events} sinkDelayMs=${opts.sinkDelayMs} concurrency=${opts.concurrency} ` +
          `pollMs=${opts.pollMs || 1500} batchSize=${opts.batchSize || 10}\n`
      );
      console.log(
        "| Workers | Events | Drain (s) | Throughput (ev/s) | p50 Lag (ms) | p95 Lag (ms) | Max Lag (ms) | Sink Dupes | DB Dupes | Missing Headers |"
      );
      console.log(
        "| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |"
      );
      for (const r of results) {
        console.log(
          `| ${r.workers} | ${r.events} | ${r.drainSec.toFixed(2)} | ${r.throughputEvPerSec.toFixed(1)} | ${r.p50LagMs ?? "—"} | ${r.p95LagMs ?? "—"} | ${r.maxLagMs ?? "—"} | ${r.sinkDuplicates} | ${r.dbDuplicates} | ${r.missingHeaders} |`
        );
      }
    }
  } finally {
    await killTree(apiProc);
    await sink.close();

    if (!opts.keepData) {
      if (allCreatedIds.length > 0) {
        const idList = buildSqlUuidList(allCreatedIds);
        try {
          runPsql(opts, `DELETE FROM deliveries WHERE id IN (${idList});`);
        } catch {}
      }
      try {
        runPsql(opts, `DELETE FROM endpoints WHERE id = '${BENCH_ENDPOINT_ID}';`);
      } catch {}
    }
  }
}

main().catch((err) => {
  console.error("BENCH_FAILED:", err.message || err);
  process.exit(1);
});
