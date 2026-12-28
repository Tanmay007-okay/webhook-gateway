export type DeliveryStatus =
  | "pending"
  | "processing"
  | "retrying"
  | "succeeded"
  | "dlq";

export type WindowOption = "" | "1" | "24" | "168";

export interface HealthResponse {
  ok: boolean;
  mockFailRate: number;
}

export interface EndpointRecord {
  id: string;
  workspace_id: string;
  url: string;
  is_active: boolean;
  created_at: string;
}

export interface EndpointsResponse {
  endpoints: EndpointRecord[];
}

export interface DeliverySummary {
  id: string;
  workspace_id: string;
  endpoint_id: string;
  endpoint_url: string;
  event_type: string;
  status: DeliveryStatus;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: string;
  locked_at: string | null;
  created_at: string;
}

export interface DeliveryDetail extends DeliverySummary {
  payload: Record<string, unknown>;
  idempotency_key: string | null;
}

export interface DeliveryAttempt {
  id: string;
  delivery_id: string;
  attempt_number: number;
  response_status: number | null;
  response_body: string | null;
  duration_ms: number | null;
  error_message: string | null;
  attempted_at: string;
}

export interface DeliveriesResponse {
  deliveries: DeliverySummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface DeliveryDetailResponse {
  delivery: DeliveryDetail;
  attempts: DeliveryAttempt[];
}

export interface MetricsSummary {
  total: number;
  byStatus: {
    pending: number;
    processing: number;
    retrying: number;
    succeeded: number;
    dlq: number;
  };
  successRate: number | null;
  avgLatencyMs: number | null;
  p50LatencyMs: number | null;
  p95LatencyMs: number | null;
  mockFailRate: number;
}

export interface CreateEventPayload {
  endpointId: string;
  eventType: string;
  payload: Record<string, unknown>;
}

export interface CreateEventResponse {
  id: string;
  status: string;
  idempotencyKey?: string;
  deduplicated?: boolean;
}

export interface CreateEventResult {
  statusCode: number;
  data: CreateEventResponse;
}

export interface ReplayResponse {
  id: string;
  status: string;
  attempt_count: number;
}

export interface ChaosResponse {
  failRate: number;
}

export interface DeliveryFilters {
  status: DeliveryStatus | "";
  endpointId: string;
  eventType: string;
  limit: number;
  offset: number;
}

export function isTerminalStatus(status: DeliveryStatus): boolean {
  return status === "succeeded" || status === "dlq";
}
