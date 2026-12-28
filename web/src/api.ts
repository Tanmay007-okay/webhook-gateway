import type {
  ChaosResponse,
  CreateEventPayload,
  CreateEventResponse,
  CreateEventResult,
  DeliveriesResponse,
  DeliveryDetailResponse,
  DeliveryFilters,
  EndpointsResponse,
  HealthResponse,
  MetricsSummary,
  ReplayResponse,
  WindowOption,
} from "./types";

export class ApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  let parsed: unknown = null;

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    parsed = await response.json().catch(() => null);
  }

  if (!response.ok) {
    const serverMessage =
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Request failed (HTTP ${response.status})`;
    throw new ApiError(response.status, serverMessage);
  }

  return parsed as T;
}

export function getHealth(signal?: AbortSignal): Promise<HealthResponse> {
  return requestJson<HealthResponse>("/health", { signal });
}

export function getActiveEndpoints(
  signal?: AbortSignal
): Promise<EndpointsResponse> {
  return requestJson<EndpointsResponse>("/v1/endpoints?activeOnly=true", {
    signal,
  });
}

export function getAllEndpoints(
  signal?: AbortSignal
): Promise<EndpointsResponse> {
  return requestJson<EndpointsResponse>("/v1/endpoints?activeOnly=false", {
    signal,
  });
}

export function getDeliveries(
  filters: DeliveryFilters,
  signal?: AbortSignal
): Promise<DeliveriesResponse> {
  // Omit empty/unset query parameters because backend Zod rejects empty strings with 400.
  const params = new URLSearchParams();

  if (filters.status) {
    params.set("status", filters.status);
  }
  if (filters.endpointId) {
    params.set("endpointId", filters.endpointId);
  }
  const trimmedEventType = filters.eventType.trim();
  if (trimmedEventType.length > 0) {
    params.set("eventType", trimmedEventType);
  }

  params.set("limit", String(filters.limit));
  params.set("offset", String(filters.offset));

  return requestJson<DeliveriesResponse>(`/v1/deliveries?${params.toString()}`, {
    signal,
  });
}

export function getDeliveryDetail(
  id: string,
  signal?: AbortSignal
): Promise<DeliveryDetailResponse> {
  return requestJson<DeliveryDetailResponse>(
    `/v1/deliveries/${encodeURIComponent(id)}`,
    { signal }
  );
}

export function getMetricsSummary(
  windowHours: WindowOption,
  signal?: AbortSignal
): Promise<MetricsSummary> {
  const params = new URLSearchParams();
  if (windowHours) {
    params.set("windowHours", windowHours);
  }
  const query = params.toString();
  const url = query ? `/v1/metrics/summary?${query}` : "/v1/metrics/summary";
  return requestJson<MetricsSummary>(url, { signal });
}

export async function createEvent(
  body: CreateEventPayload,
  idempotencyKey?: string
): Promise<CreateEventResult> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const trimmedKey = idempotencyKey?.trim();
  if (trimmedKey) {
    headers["Idempotency-Key"] = trimmedKey;
  }

  const response = await fetch("/v1/events", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  let parsed: unknown = null;
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    parsed = await response.json().catch(() => null);
  }

  if (!response.ok) {
    const serverMessage =
      parsed &&
      typeof parsed === "object" &&
      "error" in parsed &&
      typeof (parsed as { error?: unknown }).error === "string"
        ? (parsed as { error: string }).error
        : `Request failed (HTTP ${response.status})`;
    throw new ApiError(response.status, serverMessage);
  }

  return {
    statusCode: response.status,
    data: parsed as CreateEventResponse,
  };
}

export function replayDelivery(id: string): Promise<ReplayResponse> {
  return requestJson<ReplayResponse>(
    `/v1/deliveries/${encodeURIComponent(id)}/replay`,
    { method: "POST" }
  );
}

export function setChaosRate(failRate: number): Promise<ChaosResponse> {
  return requestJson<ChaosResponse>("/mock-chaos", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ failRate }),
  });
}
