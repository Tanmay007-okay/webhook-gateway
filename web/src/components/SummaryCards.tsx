import { formatLatency, formatPercent } from "../format";
import type { MetricsSummary } from "../types";

interface SummaryCardsProps {
  metrics: MetricsSummary | null;
}

export function SummaryCards({ metrics }: SummaryCardsProps) {
  const byStatus = metrics?.byStatus;
  const inFlight = byStatus
    ? byStatus.pending + byStatus.processing + byStatus.retrying
    : null;

  return (
    <section className="kpi-grid" aria-label="Delivery summary metrics">
      <div className="kpi-card">
        <span className="kpi-label">Total Deliveries</span>
        <strong className="kpi-value tabular">
          {metrics ? metrics.total.toLocaleString() : "—"}
        </strong>
        <span className="kpi-hint">
          {byStatus ? `${byStatus.succeeded} succeeded` : "Loading summary…"}
        </span>
      </div>

      <div className="kpi-card">
        <span className="kpi-label">In-Flight</span>
        <strong className="kpi-value tabular">
          {inFlight !== null ? inFlight.toLocaleString() : "—"}
        </strong>
        <span className="kpi-hint tabular">
          {byStatus
            ? `${byStatus.pending} pending · ${byStatus.processing} proc · ${byStatus.retrying} retrying`
            : "—"}
        </span>
      </div>

      <div className={`kpi-card ${byStatus && byStatus.dlq > 0 ? "kpi-alert" : ""}`}>
        <span className="kpi-label">DLQ</span>
        <strong className="kpi-value tabular">
          {byStatus ? byStatus.dlq.toLocaleString() : "—"}
        </strong>
        <span className="kpi-hint">
          {byStatus && byStatus.dlq > 0
            ? "Awaiting manual replay"
            : "No dead-lettered events"}
        </span>
      </div>

      <div className="kpi-card">
        <span className="kpi-label">Terminal Success Rate</span>
        <strong className="kpi-value tabular">
          {formatPercent(metrics ? metrics.successRate : null)}
        </strong>
        <span className="kpi-hint">
          {byStatus
            ? `succeeded / (succeeded + dlq) · ${byStatus.retrying} retrying`
            : "succeeded / (succeeded + dlq)"}
        </span>
      </div>

      <div className="kpi-card">
        <span className="kpi-label">Avg Latency</span>
        <strong className="kpi-value tabular">
          {formatLatency(metrics ? metrics.avgLatencyMs : null)}
        </strong>
        <span className="kpi-hint tabular">
          {`p50 ${formatLatency(metrics ? metrics.p50LatencyMs : null)} · p95 ${formatLatency(metrics ? metrics.p95LatencyMs : null)}`}
        </span>
      </div>
    </section>
  );
}
