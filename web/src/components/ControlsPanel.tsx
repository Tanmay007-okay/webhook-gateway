import { useEffect, useState, type FormEvent } from "react";
import { ApiError, createEvent, setChaosRate } from "../api";
import type { EndpointRecord } from "../types";

interface ControlsPanelProps {
  activeEndpoints: EndpointRecord[];
  serverFailRate: number | null;
  onEventCreated: (deliveryId: string) => void;
  onChaosUpdated: (failRate: number) => void;
}

const DEFAULT_PAYLOAD = JSON.stringify(
  { orderId: "ord_1001", amount: 4900, currency: "usd" },
  null,
  2
);

function parsePlainJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

export function ControlsPanel({
  activeEndpoints,
  serverFailRate,
  onEventCreated,
  onChaosUpdated,
}: ControlsPanelProps) {
  const [endpointId, setEndpointId] = useState("");
  const [eventType, setEventType] = useState("payment.succeeded");
  const [idempotencyKey, setIdempotencyKey] = useState("");
  const [payloadText, setPayloadText] = useState(DEFAULT_PAYLOAD);
  const [eventError, setEventError] = useState<string | null>(null);
  const [eventSuccess, setEventSuccess] = useState<string | null>(null);
  const [submittingEvent, setSubmittingEvent] = useState(false);

  const [draftFailRate, setDraftFailRate] = useState<number>(0);
  const [isDraggingChaos, setIsDraggingChaos] = useState(false);
  const [savingChaos, setSavingChaos] = useState(false);
  const [chaosError, setChaosError] = useState<string | null>(null);

  useEffect(() => {
    if (!endpointId && activeEndpoints.length > 0) {
      setEndpointId(activeEndpoints[0].id);
    } else if (
      endpointId &&
      activeEndpoints.length > 0 &&
      !activeEndpoints.some((ep) => ep.id === endpointId)
    ) {
      setEndpointId(activeEndpoints[0].id);
    }
  }, [activeEndpoints, endpointId]);

  useEffect(() => {
    if (serverFailRate !== null && !isDraggingChaos && !savingChaos) {
      setDraftFailRate(serverFailRate);
    }
  }, [serverFailRate, isDraggingChaos, savingChaos]);

  async function handleSubmitEvent(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setEventError(null);
    setEventSuccess(null);

    if (!endpointId) {
      setEventError("Select an active endpoint first.");
      return;
    }

    const trimmedEventType = eventType.trim();
    if (!trimmedEventType) {
      setEventError("Event type is required.");
      return;
    }

    const parsedPayload = parsePlainJsonObject(payloadText);
    if (!parsedPayload) {
      setEventError("Payload must be a valid JSON object (e.g. {\"key\": \"value\"}).");
      return;
    }

    const trimmedKey = idempotencyKey.trim();
    if (trimmedKey.length > 128) {
      setEventError("Idempotency-Key must be at most 128 characters.");
      return;
    }

    setSubmittingEvent(true);
    try {
      const { statusCode, data } = await createEvent(
        {
          endpointId,
          eventType: trimmedEventType,
          payload: parsedPayload,
        },
        trimmedKey || undefined
      );
      if (data.deduplicated) {
        setEventSuccess(
          `Duplicate Idempotency-Key — returned existing delivery ${data.id} (${statusCode})`
        );
      } else {
        setEventSuccess(`Queued new delivery ${data.id} (${statusCode})`);
      }
      onEventCreated(data.id);
    } catch (err) {
      setEventError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to enqueue event."
      );
    } finally {
      setSubmittingEvent(false);
    }
  }

  async function handleApplyChaos(targetRate: number) {
    setChaosError(null);
    setSavingChaos(true);
    try {
      const updated = await setChaosRate(targetRate);
      setDraftFailRate(updated.failRate);
      onChaosUpdated(updated.failRate);
    } catch (err) {
      setChaosError(
        err instanceof ApiError || err instanceof Error
          ? err.message
          : "Failed to update chaos fail rate."
      );
    } finally {
      setSavingChaos(false);
    }
  }

  return (
    <section className="controls-grid" aria-label="Trigger and chaos controls">
      <div className="panel">
        <div className="panel-header">
          <h2>Trigger Test Event</h2>
          <span className="panel-tag">POST /v1/events</span>
        </div>

        <form className="event-form" onSubmit={handleSubmitEvent}>
          <div className="form-row">
            <label className="form-field">
              <span>Active Endpoint</span>
              <select
                className="select-input"
                value={endpointId}
                onChange={(e) => {
                  setEndpointId(e.target.value);
                  setEventError(null);
                  setEventSuccess(null);
                }}
                disabled={activeEndpoints.length === 0}
              >
                {activeEndpoints.length === 0 ? (
                  <option value="">No active endpoints</option>
                ) : (
                  activeEndpoints.map((ep) => (
                    <option key={ep.id} value={ep.id}>
                      {ep.url}
                    </option>
                  ))
                )}
              </select>
            </label>

            <label className="form-field">
              <span>Event Type</span>
              <input
                type="text"
                className="text-input"
                value={eventType}
                onChange={(e) => {
                  setEventType(e.target.value);
                  setEventError(null);
                  setEventSuccess(null);
                }}
                placeholder="payment.succeeded"
                maxLength={128}
              />
            </label>
          </div>

          <label className="form-field">
            <span>Idempotency Key (optional)</span>
            <input
              type="text"
              className="text-input mono"
              value={idempotencyKey}
              onChange={(e) => {
                setIdempotencyKey(e.target.value);
                setEventError(null);
                setEventSuccess(null);
              }}
              placeholder="evt_order_4821_v1"
              maxLength={128}
            />
          </label>

          <label className="form-field">
            <span>Payload (JSON object)</span>
            <textarea
              className="textarea-input mono"
              rows={4}
              value={payloadText}
              onChange={(e) => {
                setPayloadText(e.target.value);
                setEventError(null);
                setEventSuccess(null);
              }}
              spellCheck={false}
            />
          </label>

          <div className="form-footer">
            <div className="form-feedback">
              {eventError && <span className="feedback-error">{eventError}</span>}
              {eventSuccess && (
                <span className="feedback-success mono">{eventSuccess}</span>
              )}
            </div>

            <button
              type="submit"
              className="btn btn-primary"
              disabled={submittingEvent || activeEndpoints.length === 0}
            >
              {submittingEvent ? "Sending…" : "Send Event"}
            </button>
          </div>
        </form>
      </div>

      <div className="panel chaos-panel">
        <div className="panel-header">
          <h2>Mock Target Chaos</h2>
          <span className="panel-tag">POST /mock-chaos</span>
        </div>

        <p className="panel-copy">
          Simulate downstream HTTP 503 outages on <code>/mock-target</code> to test
          exponential backoff retries, DLQ transitions, and manual replay.
        </p>

        <div className="chaos-readout">
          <div>
            <span className="chaos-label">Draft fail rate</span>
            <strong className="chaos-value tabular">{draftFailRate}%</strong>
          </div>
          <div className="chaos-confirmed">
            <span className="chaos-label">Server active</span>
            <span
              className={`chaos-pill tabular ${
                serverFailRate !== null && serverFailRate > 0 ? "chaos-hot" : ""
              }`}
            >
              {serverFailRate !== null ? `${serverFailRate}%` : "—"}
            </span>
          </div>
        </div>

        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={draftFailRate}
          className="chaos-slider"
          aria-label="Mock target failure rate percentage"
          onPointerDown={() => setIsDraggingChaos(true)}
          onPointerUp={() => setIsDraggingChaos(false)}
          onBlur={() => setIsDraggingChaos(false)}
          onChange={(e) => setDraftFailRate(Number(e.target.value))}
        />

        <div className="chaos-presets">
          {[0, 25, 50, 100].map((preset) => (
            <button
              key={preset}
              type="button"
              className="btn btn-ghost btn-sm tabular"
              disabled={savingChaos}
              onClick={() => {
                setDraftFailRate(preset);
                void handleApplyChaos(preset);
              }}
            >
              {preset}%
            </button>
          ))}
        </div>

        <div className="form-footer">
          <div className="form-feedback">
            {chaosError && <span className="feedback-error">{chaosError}</span>}
          </div>
          <button
            type="button"
            className="btn btn-secondary"
            disabled={savingChaos || draftFailRate === serverFailRate}
            onClick={() => void handleApplyChaos(draftFailRate)}
          >
            {savingChaos ? "Applying…" : "Apply Fail Rate"}
          </button>
        </div>
      </div>
    </section>
  );
}
