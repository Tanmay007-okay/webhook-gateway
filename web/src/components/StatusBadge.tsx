import type { DeliveryStatus } from "../types";

const STATUS_LABELS: Record<DeliveryStatus, string> = {
  pending: "Pending",
  processing: "Processing",
  retrying: "Retrying",
  succeeded: "Succeeded",
  dlq: "DLQ",
};

interface StatusBadgeProps {
  status: DeliveryStatus;
}

export function StatusBadge({ status }: StatusBadgeProps) {
  return (
    <span className={`status-badge status-${status}`}>
      <span className="status-dot" aria-hidden="true" />
      {STATUS_LABELS[status]}
    </span>
  );
}
