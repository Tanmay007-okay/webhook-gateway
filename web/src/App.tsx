import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  getActiveEndpoints,
  getAllEndpoints,
  getDeliveries,
  getDeliveryDetail,
  getHealth,
  getMetricsSummary,
  replayDelivery,
} from "./api";
import { ControlsPanel } from "./components/ControlsPanel";
import { DeliveriesTable } from "./components/DeliveriesTable";
import { DeliveryDrawer } from "./components/DeliveryDrawer";
import { HeaderBar } from "./components/HeaderBar";
import { SummaryCards } from "./components/SummaryCards";
import {
  isTerminalStatus,
  type DeliveryDetailResponse,
  type DeliveryFilters,
  type DeliverySummary,
  type EndpointRecord,
  type MetricsSummary,
  type WindowOption,
} from "./types";

const PAGE_LIMIT = 20;
const LIST_POLL_MS = 2_500;
const DRAWER_POLL_MS = 2_000;

const INITIAL_FILTERS: DeliveryFilters = {
  status: "",
  endpointId: "",
  eventType: "",
  limit: PAGE_LIMIT,
  offset: 0,
};

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === "AbortError";
}

export function App() {
  const [apiOnline, setApiOnline] = useState<boolean | null>(null);
  const [serverFailRate, setServerFailRate] = useState<number | null>(null);
  const [windowHours, setWindowHours] = useState<WindowOption>("");
  const [filters, setFilters] = useState<DeliveryFilters>(INITIAL_FILTERS);

  const [activeEndpoints, setActiveEndpoints] = useState<EndpointRecord[]>([]);
  const [allEndpoints, setAllEndpoints] = useState<EndpointRecord[]>([]);
  const [deliveries, setDeliveries] = useState<DeliverySummary[]>([]);
  const [total, setTotal] = useState(0);
  const [metrics, setMetrics] = useState<MetricsSummary | null>(null);
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [isRefreshing, setIsRefreshing] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<DeliveryDetailResponse | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [replayingId, setReplayingId] = useState<string | null>(null);
  const [replayMessage, setReplayMessage] = useState<{
    tone: "success" | "conflict" | "error";
    text: string;
  } | null>(null);

  const [isVisible, setIsVisible] = useState(
    typeof document === "undefined"
      ? true
      : document.visibilityState === "visible"
  );
  const [nowMs, setNowMs] = useState(() => Date.now());

  const listAbortRef = useRef<AbortController | null>(null);
  const listReqSeqRef = useRef(0);
  const detailAbortRef = useRef<AbortController | null>(null);
  const detailReqSeqRef = useRef(0);

  const isPollingPaused = filters.offset > 0;
  const hasRetryingRows =
    deliveries.some((row) => row.status === "retrying") ||
    detail?.delivery.status === "retrying";

  useEffect(() => {
    const handleVisibility = () => {
      setIsVisible(document.visibilityState === "visible");
    };
    document.addEventListener("visibilitychange", handleVisibility);
    return () => document.removeEventListener("visibilitychange", handleVisibility);
  }, []);

  useEffect(() => {
    if (!hasRetryingRows || !isVisible) {
      return;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [hasRetryingRows, isVisible]);

  const loadEndpoints = useCallback(async (signal?: AbortSignal) => {
    const [activeRes, allRes] = await Promise.all([
      getActiveEndpoints(signal),
      getAllEndpoints(signal),
    ]);
    setActiveEndpoints(activeRes.endpoints);
    setAllEndpoints(allRes.endpoints);
  }, []);

  const fetchDashboard = useCallback(
    async (opts?: { includeEndpoints?: boolean; manual?: boolean }) => {
      listAbortRef.current?.abort();
      const controller = new AbortController();
      listAbortRef.current = controller;
      const reqId = ++listReqSeqRef.current;

      if (opts?.manual) {
        setIsRefreshing(true);
      }

      try {
        const [healthRes, deliveriesRes, metricsRes] = await Promise.all([
          getHealth(controller.signal),
          getDeliveries(filters, controller.signal),
          getMetricsSummary(windowHours, controller.signal),
        ]);

        if (opts?.includeEndpoints) {
          await loadEndpoints(controller.signal);
        }

        if (reqId !== listReqSeqRef.current) {
          return;
        }

        setApiOnline(healthRes.ok);
        setServerFailRate(metricsRes.mockFailRate);
        setDeliveries(deliveriesRes.deliveries);
        setTotal(deliveriesRes.total);
        setMetrics(metricsRes);
        setLastUpdated(new Date());
        setDashboardError(null);
      } catch (err) {
        if (isAbortError(err) || reqId !== listReqSeqRef.current) {
          return;
        }
        setApiOnline(false);
        setDashboardError(
          err instanceof Error
            ? `Refresh failed: ${err.message}`
            : "Unable to reach the Webhook API."
        );
      } finally {
        if (reqId === listReqSeqRef.current && opts?.manual) {
          setIsRefreshing(false);
        }
      }
    },
    [filters, windowHours, loadEndpoints]
  );

  const fetchDetail = useCallback(async (id: string) => {
    detailAbortRef.current?.abort();
    const controller = new AbortController();
    detailAbortRef.current = controller;
    const reqId = ++detailReqSeqRef.current;

    setDetailLoading(true);
    try {
      const res = await getDeliveryDetail(id, controller.signal);
      if (reqId !== detailReqSeqRef.current) {
        return;
      }
      setDetail(res);
      setDetailError(null);
    } catch (err) {
      if (isAbortError(err) || reqId !== detailReqSeqRef.current) {
        return;
      }
      setDetailError(
        err instanceof Error ? err.message : "Failed to load delivery details."
      );
    } finally {
      if (reqId === detailReqSeqRef.current) {
        setDetailLoading(false);
      }
    }
  }, []);

  // Load endpoints once on mount.
  useEffect(() => {
    const controller = new AbortController();
    loadEndpoints(controller.signal).catch((err) => {
      if (!isAbortError(err)) {
        setDashboardError(
          err instanceof Error ? err.message : "Failed to load endpoints."
        );
      }
    });
    return () => controller.abort();
  }, [loadEndpoints]);

  // Fetch immediately whenever filters or window change.
  useEffect(() => {
    void fetchDashboard();
    return () => {
      listAbortRef.current?.abort();
    };
  }, [fetchDashboard]);

  // Auto-poll list + metrics ONLY on page 1 (offset === 0) and while tab is visible.
  useEffect(() => {
    if (filters.offset !== 0 || !isVisible) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchDashboard();
    }, LIST_POLL_MS);
    return () => window.clearInterval(timer);
  }, [filters.offset, isVisible, fetchDashboard]);

  // Fetch selected delivery when opened or changed.
  useEffect(() => {
    if (!selectedId) {
      detailAbortRef.current?.abort();
      setDetail(null);
      setDetailError(null);
      setReplayMessage(null);
      return;
    }
    setReplayMessage(null);
    void fetchDetail(selectedId);
    return () => {
      detailAbortRef.current?.abort();
    };
  }, [selectedId, fetchDetail]);

  // Auto-poll the open drawer ONLY while status is non-terminal and tab is visible.
  const openStatus = detail?.delivery.status ?? null;
  useEffect(() => {
    if (openStatus !== null && isTerminalStatus(openStatus)) {
      setReplayMessage((prev) => (prev?.tone === "success" ? null : prev));
    }
  }, [openStatus]);

  useEffect(() => {
    if (
      !selectedId ||
      !isVisible ||
      openStatus === null ||
      isTerminalStatus(openStatus)
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchDetail(selectedId);
    }, DRAWER_POLL_MS);
    return () => window.clearInterval(timer);
  }, [selectedId, openStatus, isVisible, fetchDetail]);

  const handleFilterChange = useCallback((patch: Partial<DeliveryFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }));
  }, []);

  const handleResetFilters = useCallback(() => {
    setFilters(INITIAL_FILTERS);
  }, []);

  const handleReplay = useCallback(
    async (id: string) => {
      setReplayingId(id);
      if (selectedId === id) {
        setReplayMessage(null);
      }

      try {
        await replayDelivery(id);
        if (selectedId === id) {
          setReplayMessage({
            tone: "success",
            text: "Replay queued — delivery reset to pending (attempt 0).",
          });
          await fetchDetail(id);
        }
        await fetchDashboard();
      } catch (err) {
        if (err instanceof ApiError && err.status === 409) {
          const conflictText = err.message || "Delivery is no longer in DLQ.";
          if (selectedId === id) {
            setReplayMessage({ tone: "conflict", text: conflictText });
            await fetchDetail(id);
          } else {
            setDashboardError(conflictText);
          }
          await fetchDashboard();
        } else {
          const message =
            err instanceof Error ? err.message : "Failed to replay delivery.";
          if (selectedId === id) {
            setReplayMessage({ tone: "error", text: message });
          } else {
            setDashboardError(message);
          }
        }
      } finally {
        setReplayingId(null);
      }
    },
    [selectedId, fetchDetail, fetchDashboard]
  );

  return (
    <div className="app-shell">
      <HeaderBar
        apiOnline={apiOnline}
        lastUpdated={lastUpdated}
        windowHours={windowHours}
        onWindowChange={setWindowHours}
        onRefresh={() => void fetchDashboard({ includeEndpoints: true, manual: true })}
        isRefreshing={isRefreshing}
      />

      {dashboardError && (
        <div className="banner banner-error" role="alert">
          <span>{dashboardError}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => void fetchDashboard({ manual: true })}
          >
            Retry
          </button>
        </div>
      )}

      <main className="main-content">
        <SummaryCards metrics={metrics} />

        <ControlsPanel
          activeEndpoints={activeEndpoints}
          serverFailRate={serverFailRate}
          onEventCreated={() => void fetchDashboard()}
          onChaosUpdated={(nextRate) => {
            setServerFailRate(nextRate);
            setMetrics((prev) =>
              prev ? { ...prev, mockFailRate: nextRate } : prev
            );
          }}
        />

        <DeliveriesTable
          deliveries={deliveries}
          total={total}
          filters={filters}
          allEndpoints={allEndpoints}
          selectedId={selectedId}
          replayingId={replayingId}
          nowMs={nowMs}
          isPollingPaused={isPollingPaused}
          onFilterChange={handleFilterChange}
          onResetFilters={handleResetFilters}
          onSelectDelivery={(id) => setSelectedId(id)}
          onReplayDelivery={(id) => void handleReplay(id)}
          onRefresh={() => void fetchDashboard({ manual: true })}
          onBackToPageOne={() => handleFilterChange({ offset: 0 })}
        />
      </main>

      <DeliveryDrawer
        deliveryId={selectedId}
        detail={detail}
        loading={detailLoading}
        error={detailError}
        replaying={selectedId !== null && replayingId === selectedId}
        replayMessage={replayMessage}
        nowMs={nowMs}
        onClose={() => setSelectedId(null)}
        onRefresh={() => {
          if (selectedId) {
            void fetchDetail(selectedId);
          }
        }}
        onReplay={(id) => void handleReplay(id)}
      />
    </div>
  );
}
