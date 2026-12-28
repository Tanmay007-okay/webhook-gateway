import { useEffect, useState } from "react";
import {
  formatLatency,
  formatRetryCountdown,
  formatTimestamp,
  tryFormatJson,
} from "../format";
import { isTerminalStatus, type DeliveryDetailResponse } from "../types";
import { StatusBadge } from "./StatusBadge";

interface DeliveryDrawerProps {
  deliveryId: string | null;
  detail: DeliveryDetailResponse | null;
  loading: boolean;
  error: string | null;
  replaying: boolean;
  replayMessage: { tone: "success" | "conflict" | "error"; text: string } | null;
  nowMs: number;
  onClose: () => void;
  onRefresh: () => void;
  onReplay: (id: string) => void;
}

export function DeliveryDrawer({
  deliveryId,
  detail,
  loading,
  error,
  replaying,
  replayMessage,
  nowMs,
  onClose,
  onRefresh,
  onReplay,
}: DeliveryDrawerProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    setCopied(false);
  }, [deliveryId]);

  useEffect(() => {
    if (!deliveryId) {
      return;
    }

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [deliveryId, onClose]);

  if (!deliveryId) {
    return null;
  }

  const delivery = detail?.delivery ?? null;
  const attempts = detail?.attempts ?? [];
  const isPollingActive = delivery !== null && !isTerminalStatus(delivery.status);

  async function handleCopyId() {
    if (!deliveryId) {
      return;
    }
    try {
      await navigator.clipboard.writeText(deliveryId);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="drawer-backdrop" onClick={onClose} role="presentation">
      <aside
        className="drawer-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Delivery details"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="drawer-header">
          <div className="drawer-title-group">
            <h2>Delivery Details</h2>
            {delivery && <StatusBadge status={delivery.status} />}
          </div>
          <div className="drawer-header-actions">
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onRefresh}
              disabled={loading}
            >
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={onClose}
            >
              Close
            </button>
          </div>
        </div>

        <div className="drawer-body">
          {error && <div className="banner banner-error">{error}</div>}
          {replayMessage && (
            <div
              className={`banner ${
                replayMessage.tone === "success"
                  ? "banner-success"
                  : replayMessage.tone === "conflict"
                    ? "banner-warn"
                    : "banner-error"
              }`}
            >
              {replayMessage.text}
            </div>
          )}

          {loading && !delivery ? (
            <div className="drawer-loading">Loading delivery…</div>
          ) : delivery ? (
            <>
              <div className="drawer-id-row">
                <span className="mono drawer-id">{delivery.id}</span>
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => void handleCopyId()}
                >
                  {copied ? "Copied" : "Copy ID"}
                </button>
              </div>

              <div className="drawer-poll-note">
                {isPollingActive
                  ? "Live updates active (every 2s until terminal status)."
                  : "Terminal status reached — auto-refresh stopped."}
              </div>

              <dl className="meta-grid">
                <div>
                  <dt>Event Type</dt>
                  <dd className="mono">{delivery.event_type}</dd>
                </div>
                <div>
                  <dt>Attempts</dt>
                  <dd className="tabular">
                    {delivery.attempt_count} / {delivery.max_attempts}
                  </dd>
                </div>
                <div className="meta-span-2">
                  <dt>Endpoint URL</dt>
                  <dd className="mono break-all">{delivery.endpoint_url}</dd>
                </div>
                {delivery.idempotency_key && (
                  <div className="meta-span-2">
                    <dt>Idempotency Key</dt>
                    <dd className="mono break-all">{delivery.idempotency_key}</dd>
                  </div>
                )}
                <div>
                  <dt>Created</dt>
                  <dd className="tabular">{formatTimestamp(delivery.created_at)}</dd>
                </div>
                {delivery.status === "retrying" && (
                  <div>
                    <dt>Next Retry</dt>
                    <dd className="retry-countdown tabular">
                      {formatRetryCountdown(delivery.next_retry_at, nowMs)} (
                      {formatTimestamp(delivery.next_retry_at)})
                    </dd>
                  </div>
                )}
                {delivery.locked_at && (
                  <div>
                    <dt>Locked At</dt>
                    <dd className="tabular">{formatTimestamp(delivery.locked_at)}</dd>
                  </div>
                )}
              </dl>

              {delivery.status === "dlq" && (
                <div className="drawer-replay-box">
                  <div>
                    <strong>Dead-Letter Queue</strong>
                    <p>
                      Resets status to <code>pending</code> and{" "}
                      <code>attempt_count</code> to <code>0</code> atomically.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-replay"
                    disabled={replaying}
                    onClick={() => onReplay(delivery.id)}
                  >
                    {replaying ? "Replaying…" : "Replay Delivery"}
                  </button>
                </div>
              )}

              <div className="drawer-section">
                <h3>Payload</h3>
                <pre className="code-block mono">
                  {JSON.stringify(delivery.payload, null, 2)}
                </pre>
              </div>

              <div className="drawer-section">
                <div className="section-title-row">
                  <h3>Attempt History</h3>
                  <span className="meta-text tabular">
                    {attempts.length} {attempts.length === 1 ? "attempt" : "attempts"}
                  </span>
                </div>

                {attempts.length === 0 ? (
                  <p className="empty-inline">
                    No delivery attempts recorded yet.
                  </p>
                ) : (
                  <ol className="attempts-timeline">
                    {attempts.map((attempt, index) => {
                      const isOk =
                        attempt.response_status !== null &&
                        attempt.response_status >= 200 &&
                        attempt.response_status < 300;
                      const statusLabel =
                        attempt.response_status !== null
                          ? `HTTP ${attempt.response_status}`
                          : "Network / Timeout";

                      const showErrorMessage =
                        Boolean(attempt.error_message) &&
                        attempt.error_message !== statusLabel;

                      return (
                        <li key={attempt.id} className="attempt-card">
                          <div className="attempt-header">
                            <div className="attempt-title">
                              <strong>
                                Try #{index + 1} (attempt {attempt.attempt_number})
                              </strong>
                              <span
                                className={`http-badge tabular ${
                                  isOk ? "http-ok" : "http-fail"
                                }`}
                              >
                                {statusLabel}
                              </span>
                            </div>
                            <span className="meta-text tabular">
                              {formatLatency(attempt.duration_ms)}
                            </span>
                          </div>

                          <div className="attempt-meta tabular">
                            <span>{formatTimestamp(attempt.attempted_at)}</span>
                            {showErrorMessage && (
                              <span className="attempt-error">
                                {attempt.error_message}
                              </span>
                            )}
                          </div>

                          {attempt.response_body && (
                            <details className="attempt-body-details">
                              <summary>Response body</summary>
                              <pre className="code-block code-block-sm mono">
                                {tryFormatJson(attempt.response_body)}
                              </pre>
                            </details>
                          )}
                        </li>
                      );
                    })}
                  </ol>
                )}
              </div>
            </>
          ) : null}
        </div>
      </aside>
    </div>
  );
}
