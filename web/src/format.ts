export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return iso;
  }

  return date.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function formatShortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…${id.slice(-4)}` : id;
}

export function formatLatency(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) {
    return "—";
  }
  return `${Math.round(ms)} ms`;
}

export function formatPercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) {
    return "—";
  }
  return `${rate.toFixed(1).replace(/\.0$/, "")}%`;
}

export function formatRetryCountdown(nextRetryAtIso: string, nowMs: number): string {
  const targetMs = new Date(nextRetryAtIso).getTime();
  if (Number.isNaN(targetMs)) {
    return "scheduled";
  }

  const diffSeconds = Math.ceil((targetMs - nowMs) / 1000);
  if (diffSeconds <= 0) {
    return "due now";
  }
  if (diffSeconds < 60) {
    return `in ${diffSeconds}s`;
  }

  const mins = Math.floor(diffSeconds / 60);
  const secs = diffSeconds % 60;
  return `in ${mins}m ${secs}s`;
}

export function tryFormatJson(raw: string | null): string {
  if (!raw) {
    return "";
  }
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
