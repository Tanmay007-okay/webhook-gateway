# `SKIP LOCKED` Concurrency Benchmark

Zero-dependency load test comparing `1` vs `2` vs `4` concurrent `api/src/worker.ts` processes draining an identical pre-enqueued backlog against PostgreSQL `FOR UPDATE SKIP LOCKED`.

## How to Reproduce

Ensure PostgreSQL (`webhook-gw-db`) is running and dependencies are installed in `api/`:

```powershell
node bench/run-bench.mjs --workers 1,2,4 --events 200 --sink-delay-ms 40 --concurrency 20
```

Available flags:

| Flag | Default | Description |
| --- | --- | --- |
| `--workers` | `1,2,4` | Comma-separated worker counts to test sequentially |
| `--events` | `200` | Synthetic webhook events enqueued before workers start |
| `--sink-delay-ms` | `40` | Simulated downstream HTTP latency per `POST` |
| `--concurrency` | `20` | Concurrent producer `POST /v1/events` requests |
| `--poll-ms` | *(worker default `1500`)* | Override `WORKER_POLL_MS` for workers |
| `--batch-size` | *(worker default `10`)* | Override `WORKER_BATCH_SIZE` for workers |
| `--db-container` | `webhook-gw-db` | Docker Postgres container name |
| `--db-user` | `postgres` | Postgres user passed to `psql` |
| `--db-name` | `webhook_gw` | Postgres database name |
| `--keep-data` | `false` | Preserve synthetic bench rows instead of deleting |
| `--json` | `false` | Emit structured JSON instead of Markdown table |

## Metric Definitions

- **Drain (s):** Wall-clock seconds from launching the `N` worker processes (after the entire batch is already queued) until the in-process HTTP sink completes the final delivery.
- **Throughput (ev/s):** `events / drainSec`.
- **p50 / p95 / Max Lag (ms):** Percentiles of `first delivery_attempts.attempted_at - drainStartMs` across all benchmark deliveries (apples-to-apples queue drain wait across `1`, `2`, and `4` workers).
- **Sink Dupes:** Count of `X-Webhook-Delivery-Id` values received more than once at the HTTP sink (wire-level duplicates).
- **DB Dupes:** Count of benchmark deliveries with more than 1 row in `delivery_attempts`.
- **Missing Headers:** Requests missing `X-Webhook-Delivery-Id`, `X-Webhook-Timestamp`, or `X-Webhook-Signature`.

## Latest Measured Results

- **Date:** `2026-12-28T15:55:59.581Z`
- **Machine:** `11th Gen Intel(R) Core(TM) i5-11400H @ 2.70GHz` (`12` logical cores), Windows (`Windows_NT`)
- **Runtime:** Node `v24.19.0`, PostgreSQL `postgres:16-alpine` (`webhook-gw-db`)
- **Worker defaults:** `WORKER_POLL_MS=1500`, `WORKER_BATCH_SIZE=10` (sequential `POST` inside each batch)
- **Command:** `node bench/run-bench.mjs --workers 1,2,4 --events 200 --sink-delay-ms 40 --concurrency 20`

| Workers | Events | Drain (s) | Throughput (ev/s) | p50 Lag (ms) | p95 Lag (ms) | Max Lag (ms) | Sink Dupes | DB Dupes | Missing Headers |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | 200 | 47.29 | 4.2 | 24425 | 46173 | 48321 | 0 | 0 | 0 |
| 2 | 200 | 23.03 | 8.7 | 11711 | 21898 | 22349 | 0 | 0 | 0 |
| 4 | 200 | 11.26 | 17.8 | 6991 | 11628 | 11916 | 0 | 0 | 0 |

### Scaling Observation

Drain throughput scaled nearly linearly across `1 -> 2 -> 4` workers (`4.2 -> 8.7 -> 17.8 ev/s`, **4.24×** speedup at 4 workers) with **zero duplicate deliveries** on both the wire and in PostgreSQL.

Because each worker processes its claimed batch of `10` deliveries sequentially and sleeps `1500ms` between ticks, single-worker throughput is dominated by the poll interval plus per-batch HTTP latency (`~20 ticks × (~400ms HTTP + ~1500ms sleep) ≈ 47s` including startup). Lowering `WORKER_POLL_MS` or increasing `WORKER_BATCH_SIZE` (or adding bounded in-worker concurrency) reduces queue wait further before PostgreSQL lock contention or pool size (`max: 10` per process) becomes the bottleneck.
