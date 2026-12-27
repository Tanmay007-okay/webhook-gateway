import type { WindowOption } from "../types";

interface HeaderBarProps {
  apiOnline: boolean | null;
  lastUpdated: Date | null;
  windowHours: WindowOption;
  onWindowChange: (next: WindowOption) => void;
  onRefresh: () => void;
  isRefreshing: boolean;
}

export function HeaderBar({
  apiOnline,
  lastUpdated,
  windowHours,
  onWindowChange,
  onRefresh,
  isRefreshing,
}: HeaderBarProps) {
  const healthLabel =
    apiOnline === true
      ? "API Online"
      : apiOnline === false
        ? "API Unreachable"
        : "Checking API…";

  const healthClass =
    apiOnline === true
      ? "health-online"
      : apiOnline === false
        ? "health-offline"
        : "health-unknown";

  return (
    <header className="app-header">
      <div className="brand-group">
        <div className="brand-mark" aria-hidden="true">
          WG
        </div>
        <div>
          <h1>Webhook Delivery &amp; Replay Gateway</h1>
          <div className="header-meta">
            <span className={`health-pill ${healthClass}`}>
              <span className="health-dot" aria-hidden="true" />
              {healthLabel}
            </span>
            {lastUpdated && (
              <span className="meta-text">
                Synced{" "}
                {lastUpdated.toLocaleTimeString(undefined, {
                  hour: "2-digit",
                  minute: "2-digit",
                  second: "2-digit",
                })}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="header-actions">
        <label className="inline-field">
          <span className="field-label-sr">Metrics window</span>
          <select
            className="select-input"
            value={windowHours}
            onChange={(e) => onWindowChange(e.target.value as WindowOption)}
            aria-label="Metrics time window"
          >
            <option value="">All time</option>
            <option value="1">Last 1h</option>
            <option value="24">Last 24h</option>
            <option value="168">Last 7d</option>
          </select>
        </label>

        <button
          type="button"
          className="btn btn-secondary"
          onClick={onRefresh}
          disabled={isRefreshing}
        >
          {isRefreshing ? "Refreshing…" : "Refresh"}
        </button>
      </div>
    </header>
  );
}
