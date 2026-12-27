import { formatRetryCountdown, formatShortId, formatTimestamp } from "../format";
import type {
  DeliveryFilters,
  DeliveryStatus,
  DeliverySummary,
  EndpointRecord,
} from "../types";
import { StatusBadge } from "./StatusBadge";

interface DeliveriesTableProps {
  deliveries: DeliverySummary[];
  total: number;
  filters: DeliveryFilters;
  allEndpoints: EndpointRecord[];
  selectedId: string | null;
  replayingId: string | null;
  nowMs: number;
  isPollingPaused: boolean;
  onFilterChange: (patch: Partial<DeliveryFilters>) => void;
  onResetFilters: () => void;
  onSelectDelivery: (id: string) => void;
  onReplayDelivery: (id: string) => void;
  onRefresh: () => void;
  onBackToPageOne: () => void;
}

const STATUS_OPTIONS: Array<DeliveryStatus | ""> = [
  "",
  "pending",
  "processing",
  "retrying",
  "succeeded",
  "dlq",
];

export function DeliveriesTable({
  deliveries,
  total,
  filters,
  allEndpoints,
  selectedId,
  replayingId,
  nowMs,
  isPollingPaused,
  onFilterChange,
  onResetFilters,
  onSelectDelivery,
  onReplayDelivery,
  onRefresh,
  onBackToPageOne,
}: DeliveriesTableProps) {
  const pageNumber = Math.floor(filters.offset / filters.limit) + 1;
  const startIndex = total === 0 ? 0 : filters.offset + 1;
  const endIndex = Math.min(filters.offset + deliveries.length, total);
  const hasPrev = filters.offset > 0;
  const hasNext = filters.offset + filters.limit < total;
  const hasActiveFilter =
    Boolean(filters.status) ||
    Boolean(filters.endpointId) ||
    filters.eventType.trim().length > 0;

  return (
    <section className="panel table-panel" aria-label="Deliveries table">
      <div className="table-header-row">
        <div className="table-title-group">
          <h2>Deliveries</h2>
          {isPollingPaused ? (
            <div className="poll-pill poll-paused">
              <span>Auto-refresh paused on page {pageNumber}</span>
              <button type="button" className="pill-link" onClick={onRefresh}>
                Refresh
              </button>
              <button type="button" className="pill-link" onClick={onBackToPageOne}>
                Back to page 1
              </button>
            </div>
          ) : (
            <span className="poll-pill poll-live">
              <span className="live-dot" aria-hidden="true" />
              Auto-refreshing every 2.5s
            </span>
          )}
        </div>

        <div className="table-count tabular">
          Showing {startIndex}–{endIndex} of {total}
        </div>
      </div>

      <div className="filters-bar">
        <label className="filter-field">
          <span>Status</span>
          <select
            className="select-input"
            value={filters.status}
            onChange={(e) =>
              onFilterChange({
                status: e.target.value as DeliveryStatus | "",
                offset: 0,
              })
            }
          >
            {STATUS_OPTIONS.map((opt) => (
              <option key={opt || "all"} value={opt}>
                {opt === "" ? "All statuses" : opt}
              </option>
            ))}
          </select>
        </label>

        <label className="filter-field">
          <span>Endpoint</span>
          <select
            className="select-input"
            value={filters.endpointId}
            onChange={(e) =>
              onFilterChange({ endpointId: e.target.value, offset: 0 })
            }
          >
            <option value="">All endpoints</option>
            {allEndpoints.map((ep) => (
              <option key={ep.id} value={ep.id}>
                {ep.url}
                {ep.is_active ? "" : " (inactive)"}
              </option>
            ))}
          </select>
        </label>

        <label className="filter-field filter-grow">
          <span>Event type (exact, case-sensitive)</span>
          <input
            type="text"
            className="text-input"
            value={filters.eventType}
            onChange={(e) =>
              onFilterChange({ eventType: e.target.value, offset: 0 })
            }
            placeholder="payment.succeeded"
          />
        </label>

        <button
          type="button"
          className="btn btn-ghost filter-reset"
          onClick={onResetFilters}
          disabled={!hasActiveFilter && filters.offset === 0}
        >
          Reset filters
        </button>
      </div>

      <div className="table-scroll">
        <table className="deliveries-table">
          <thead>
            <tr>
              <th>Status</th>
              <th>Event Type</th>
              <th>Endpoint</th>
              <th>Attempts</th>
              <th>Timing</th>
              <th className="th-actions">Actions</th>
            </tr>
          </thead>
          <tbody>
            {deliveries.length === 0 ? (
              <tr>
                <td colSpan={6} className="empty-cell">
                  {hasActiveFilter
                    ? "No deliveries match the current filters."
                    : "No deliveries recorded yet. Send a test event above to watch it flow through the worker."}
                </td>
              </tr>
            ) : (
              deliveries.map((row) => (
                <tr
                  key={row.id}
                  className={row.id === selectedId ? "row-selected" : undefined}
                  onClick={() => onSelectDelivery(row.id)}
                >
                  <td>
                    <StatusBadge status={row.status} />
                  </td>
                  <td>
                    <div className="cell-primary mono">{row.event_type}</div>
                    <div className="cell-sub mono" title={row.id}>
                      {formatShortId(row.id)}
                    </div>
                  </td>
                  <td>
                    <div className="cell-url mono" title={row.endpoint_url}>
                      {row.endpoint_url}
                    </div>
                  </td>
                  <td className="tabular">
                    {row.attempt_count} / {row.max_attempts}
                  </td>
                  <td>
                    {row.status === "retrying" ? (
                      <div className="retry-timing">
                        <span className="retry-countdown tabular">
                          Next retry {formatRetryCountdown(row.next_retry_at, nowMs)}
                        </span>
                        <span className="cell-sub tabular">
                          {formatTimestamp(row.next_retry_at)}
                        </span>
                      </div>
                    ) : (
                      <span className="cell-sub tabular">
                        {formatTimestamp(row.created_at)}
                      </span>
                    )}
                  </td>
                  <td
                    className="td-actions"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => onSelectDelivery(row.id)}
                    >
                      Inspect
                    </button>
                    {row.status === "dlq" && (
                      <button
                        type="button"
                        className="btn btn-replay btn-sm"
                        disabled={replayingId === row.id}
                        onClick={() => onReplayDelivery(row.id)}
                      >
                        {replayingId === row.id ? "Replaying…" : "Replay"}
                      </button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="pagination-bar">
        <div className="pagination-meta tabular">Page {pageNumber}</div>
        <div className="pagination-actions">
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!hasPrev}
            onClick={() =>
              onFilterChange({
                offset: Math.max(0, filters.offset - filters.limit),
              })
            }
          >
            Previous
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            disabled={!hasNext}
            onClick={() =>
              onFilterChange({ offset: filters.offset + filters.limit })
            }
          >
            Next
          </button>
        </div>
      </div>
    </section>
  );
}
