import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { showcaseStatusLabel, useShowcaseText } from "./showcaseText";
import "../../styles/showcase.css";
import {
  cancelShowcase,
  cancelShowcaseBeacon,
  clearShowcaseHistory,
  fetchSettings,
  fetchSparkMetrics,
  fetchSparks,
  getShowcase,
  listShowcase,
  startShowcase,
} from "../../api/client";
import type {
  ShowcaseHistorySummary,
  ShowcaseSessionState,
  SparkConfig,
} from "../../api/types";
import { isLlmMonitoringEnabled } from "../../api/sparkRole";
import { formatDateTime, publishHour12, useHour12 } from "../../shared/timeFormat";
import { setConfiguredTimeZone } from "../../shared/timeZone";
import { BoltIcon } from "../ui/icons";
import { ThemeSwitch } from "../ThemeSwitch";
import { TerminalCard } from "./TerminalCard";
import { TrendLine } from "../ui/TrendLine";
import {
  PROMPT_TYPES,
  pickShowcasePrompts,
  type ShowcasePromptType,
} from "./showcasePrompts";

const POLL_MS = 300;
const DEFAULT_MAX_TOKENS = 512;
const DEFAULT_PROMPT_TYPE: ShowcasePromptType = "mixed";
const DEFAULT_TEMPERATURE = 0.7;
const MIN_TEMPERATURE = 0;
const MAX_TEMPERATURE = 2;
const MIN_TERMINALS = 1;
const MAX_TERMINALS = 32;
const TERMINAL_COUNTS = Array.from(
  { length: MAX_TERMINALS - MIN_TERMINALS + 1 },
  (_, i) => i + MIN_TERMINALS
);

/**
 * Choose a column count that fills the viewport grid with few empty cells
 * and a near-square shape (e.g. 4→2×2, 9→3×3, 8→4×2).
 */
function optimalGridCols(n: number): number {
  const count = Math.max(1, Math.min(MAX_TERMINALS, Math.floor(n)));
  if (count <= 1) return 1;
  if (count === 2) return 2;
  if (count === 3) return 3;
  if (count === 4) return 2;

  const maxCols = Math.min(8, count);
  const ideal = Math.sqrt(count);
  let bestCols = Math.min(maxCols, Math.max(1, Math.round(ideal)));
  let bestScore = Number.POSITIVE_INFINITY;

  for (let cols = 1; cols <= maxCols; cols++) {
    const rows = Math.ceil(count / cols);
    const empty = cols * rows - count;
    const score =
      empty * 20 +
      (cols - ideal) ** 2 * 6 +
      (rows - ideal) ** 2 * 6 +
      (rows > cols ? 2 : 0);
    if (score < bestScore) {
      bestScore = score;
      bestCols = cols;
    }
  }
  return bestCols;
}

interface ShowcasePageProps {
  sparkId: string;
  /** Rendered inside the dashboard shell: no brand or theme switch, sized to the page. */
  embedded?: boolean;
}

interface LocalStream {
  streamId: string;
  label: string;
  prompt: string;
  status: string;
  content: string;
  reasoning: string;
  tokenCount: number;
  ttftMs: number | null;
  decodeTps: number;
  liveTokPerSec: number;
  peakTokPerSec: number;
  error: string | null;
}

function readPortQuery(fallback: number): number {
  try {
    const q = new URLSearchParams(window.location.search).get("port");
    if (q == null || q === "") return fallback;
    const n = parseInt(q, 10);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
  } catch {
    /* ignore */
  }
  return fallback;
}

function readModelQuery(): string | null {
  try {
    const q = new URLSearchParams(window.location.search).get("model");
    if (q == null || q === "") return null;
    const trimmed = q.trim();
    return trimmed || null;
  } catch {
    return null;
  }
}

function buildTerminalPlainText(s: LocalStream, t: TFunction<"showcase">): string {
  const header = [`## ${s.label || s.streamId}`, t("text.status", { status: showcaseStatusLabel(s.status, t) })];
  if (s.liveTokPerSec > 0 || s.decodeTps > 0 || s.peakTokPerSec > 0) {
    const live = s.liveTokPerSec || s.decodeTps;
    header.push(
      `tok/s: ${live > 0 ? live.toFixed(1) : "—"}` +
        (s.peakTokPerSec > 0 ? `  ${t("text.peak")} ${s.peakTokPerSec.toFixed(1)}` : "") +
        (s.ttftMs != null ? `  TTFT ${s.ttftMs.toFixed(0)}ms` : "")
    );
  }
  const sections = [header.join("\n")];
  if (s.reasoning) sections.push(`### ${t("text.thinking")}\n${s.reasoning}`);
  if (s.content) sections.push(`${t("text.answer")}\n${s.content}`);
  if (s.error) sections.push(t("text.error", { error: s.error }));
  return sections.join("\n\n");
}

function buildAllPlainText(
  streams: LocalStream[],
  meta: {
    name: string;
    port: number;
    modelId: string | null;
    serverTps: number | null;
    sessionAvgTps?: number | null;
  },
  t: TFunction<"showcase">
): string {
  const head = [
    t("text.showcaseTitle", { name: meta.name }),
    t("text.portValue", { port: meta.port }) +
      (meta.modelId ? `  ·  ${meta.modelId}` : "") +
      (meta.sessionAvgTps != null && meta.sessionAvgTps > 0
        ? t("text.avgStream", { value: meta.sessionAvgTps.toFixed(0) })
        : "") +
      (meta.serverTps != null ? t("text.serverTps", { value: meta.serverTps.toFixed(0) }) : ""),
    "",
  ];
  return [...head, ...streams.map((s) => buildTerminalPlainText(s, t))].join("\n");
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    /* fall through */
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function ShowcasePage({ sparkId, embedded = false }: ShowcasePageProps) {
  const { t, i18n } = useTranslation("showcase");
  useHour12();
  const { promptType: promptTypeText, error: showcaseError, status: showcaseStatus } = useShowcaseText();
  const [spark, setSpark] = useState<SparkConfig | null>(null);
  useEffect(() => {
    if (embedded) return;
    const previous = document.title;
    document.title = t("text.showcaseTitle", { name: spark?.name ?? "sparkDash" });
    return () => { document.title = previous; };
  }, [embedded, spark?.name, t]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [promptType, setPromptType] = useState<ShowcasePromptType>(DEFAULT_PROMPT_TYPE);
  const [prompts, setPrompts] = useState<string[]>(() =>
    pickShowcasePrompts(DEFAULT_PROMPT_TYPE, 4)
  );
  const [terminalCount, setTerminalCount] = useState(4);
  const [port, setPort] = useState(8888);
  const [modelId, setModelId] = useState<string | null>(() => readModelQuery());
  const [maxTokens, setMaxTokens] = useState(DEFAULT_MAX_TOKENS);
  const [temperature, setTemperature] = useState(DEFAULT_TEMPERATURE);
  const [thinking, setThinking] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [barVisible, setBarVisible] = useState(true);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessionStatus, setSessionStatus] = useState<string | null>(null);
  const [streams, setStreams] = useState<LocalStream[]>([]);
  const [runError, setRunError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [serverTps, setServerTps] = useState<number | null>(null);
  const [serverTpsMax, setServerTpsMax] = useState<number | null>(null);
  const [aggregatePeakTps, setAggregatePeakTps] = useState(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<ShowcaseHistorySummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [viewingHistory, setViewingHistory] = useState(false);

  useEffect(() => {
    // The dashboard already loaded settings for an embedded page. A direct /showcase
    // visit has to read them itself so the run times follow 12-hour time.
    if (embedded) return;
    let cancelled = false;
    fetchSettings()
      .then((s) => {
        if (cancelled) return;
        setConfiguredTimeZone(s.timeZone);
        publishHour12(s.hour12);
      })
      .catch(() => {
        /* keep the clock the dashboard already published */
      });
    return () => {
      cancelled = true;
    };
  }, [embedded]);

  const revRef = useRef<number | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const pollTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const running = sessionStatus === "running";
  const controlsLocked = running || starting;

  const llmPorts = useMemo(() => {
    if (!spark) return [8888];
    if (Array.isArray(spark.llmPorts) && spark.llmPorts.length) return spark.llmPorts;
    if (spark.llmPort) return [spark.llmPort];
    return [8888];
  }, [spark]);

  const canRun =
    Boolean(spark) &&
    isLlmMonitoringEnabled(spark!) &&
    !spark!.workerNode &&
    !controlsLocked;

  const displayStreams = useMemo(() => {
    // Keep finished-run results only while the stream count still matches selection.
    if (streams.length > 0 && streams.length === prompts.length) {
      return streams;
    }
    return prompts.map((p, i) => ({
      streamId: String(i),
      label: p.replace(/\s+/g, " ").trim().slice(0, 120),
      prompt: p,
      status: "pending",
      content: "",
      reasoning: "",
      tokenCount: 0,
      ttftMs: null,
      decodeTps: 0,
      liveTokPerSec: 0,
      peakTokPerSec: 0,
      error: null,
    }));
  }, [streams, prompts]);

  /** Sum of per-stream live (or final decode) tok/s — concurrent aggregate throughput. */
  const aggregateTps = useMemo(() => {
    return displayStreams.reduce((sum, s) => {
      const rate =
        s.liveTokPerSec > 0
          ? s.liveTokPerSec
          : s.status === "completed"
            ? s.decodeTps
            : 0;
      return sum + rate;
    }, 0);
  }, [displayStreams]);

  const totalTokens = useMemo(
    () => displayStreams.reduce((sum, s) => sum + (s.tokenCount || 0), 0),
    [displayStreams]
  );

  /** Mean final/live decode tok/s across active streams (session avg per terminal). */
  const sessionAvgTps = useMemo(() => {
    const rates = displayStreams
      .map((s) => {
        if (s.decodeTps > 0) return s.decodeTps;
        if (s.liveTokPerSec > 0) return s.liveTokPerSec;
        return 0;
      })
      .filter((r) => r > 0);
    if (!rates.length) return 0;
    return rates.reduce((sum, r) => sum + r, 0) / rates.length;
  }, [displayStreams]);

  const runFinished =
    sessionStatus != null &&
    sessionStatus !== "running" &&
    sessionStatus !== "pending";

  useEffect(() => {
    if (aggregateTps <= 0) return;
    setAggregatePeakTps((prev) => (aggregateTps > prev ? aggregateTps : prev));
  }, [aggregateTps]);

  // A short history of the aggregate rate for the hero sparkline (one sample per ~400 ms).
  const [aggHistory, setAggHistory] = useState<number[]>([]);
  const aggLatest = useRef(0);
  aggLatest.current = aggregateTps;
  useEffect(() => {
    setAggHistory([]);
  }, [sessionId]);
  useEffect(() => {
    const t = window.setInterval(() => {
      if (aggLatest.current > 0) setAggHistory((h) => [...h.slice(-79), aggLatest.current]);
    }, 400);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchSparks()
      .then(({ sparks }) => {
        if (cancelled) return;
        const found = sparks.find((s) => s.id === sparkId) || null;
        if (!found) {
          setLoadError("Spark not found");
          setSpark(null);
          return;
        }
        setSpark(found);
        setLoadError(null);
        const ports =
          Array.isArray(found.llmPorts) && found.llmPorts.length
            ? found.llmPorts
            : found.llmPort
              ? [found.llmPort]
              : [8888];
        setPort(readPortQuery(ports[0]));
        const fromQuery = readModelQuery();
        if (fromQuery) setModelId(fromQuery);
      })
      .catch((err) => {
        if (!cancelled) setLoadError(err?.message || "Failed to load Spark");
      });
    return () => {
      cancelled = true;
    };
  }, [sparkId]);

  useEffect(() => {
    if (!sparkId || !spark) return;
    let cancelled = false;
    const ports =
      Array.isArray(spark.llmPorts) && spark.llmPorts.length
        ? spark.llmPorts
        : spark.llmPort
          ? [spark.llmPort]
          : [8888];
    fetchSparkMetrics(sparkId)
      .then((snap) => {
        if (cancelled) return;
        const llmList = Array.isArray(snap?.metrics?.llm) ? snap.metrics.llm : [];
        const portIndex = ports.indexOf(port);
        const llm =
          (portIndex >= 0 ? llmList[portIndex] : null) ||
          llmList.find((m) => m?.available && m?.modelId) ||
          llmList[0];
        const id = llm?.modelId?.trim() || null;
        if (id) setModelId(id);
      })
      .catch(() => {
        /* keep query / prior modelId */
      });
    return () => {
      cancelled = true;
    };
  }, [sparkId, spark, port]);

  const setTerminalCountSafe = useCallback(
    (n: number) => {
      setTerminalCount(n);
      if (!running && !starting) {
        // Preserve edited prompts; only fill new slots from the catalog.
        setPrompts((prev) => {
          const catalog = pickShowcasePrompts(promptType, n);
          return catalog.map((d, i) =>
            i < prev.length && prev[i] != null && prev[i] !== "" ? prev[i] : d
          );
        });
        setStreams([]);
        setViewingHistory(false);
      }
    },
    [running, starting, promptType]
  );

  const setPromptTypeSafe = useCallback(
    (t: ShowcasePromptType) => {
      setPromptType(t);
      if (!running && !starting) {
        setPrompts(pickShowcasePrompts(t, terminalCount));
        setStreams([]);
        setViewingHistory(false);
      }
    },
    [running, starting, terminalCount]
  );

  const stopPolling = useCallback(() => {
    if (pollTimer.current != null) {
      clearTimeout(pollTimer.current);
      pollTimer.current = null;
    }
  }, []);

  const flashCopied = useCallback((id: string) => {
    setCopiedId(id);
    if (copyTimer.current) clearTimeout(copyTimer.current);
    copyTimer.current = setTimeout(() => setCopiedId(null), 1500);
  }, []);

  const handleCopyOne = useCallback(
    async (s: LocalStream) => {
      const ok = await copyText(buildTerminalPlainText(s, t));
      if (ok) flashCopied(s.streamId);
      else setRunError("Could not copy to clipboard");
    },
    [flashCopied, t]
  );

  const handleCopyAll = useCallback(async () => {
    if (!spark || !displayStreams.some((s) => s.content || s.reasoning || s.error)) {
      return;
    }
    const ok = await copyText(
      buildAllPlainText(displayStreams, {
        name: spark.name,
        port,
        modelId,
        serverTps,
        sessionAvgTps: runFinished ? sessionAvgTps : null,
      }, t)
    );
    if (ok) flashCopied("all");
    else setRunError("Could not copy to clipboard");
  }, [spark, displayStreams, port, modelId, serverTps, runFinished, sessionAvgTps, flashCopied, t]);

  const applySession = useCallback((data: ShowcaseSessionState, full: boolean) => {
    setSessionStatus(data.status);
    revRef.current = data.rev;
    if (data.modelId) setModelId(data.modelId);
    else {
      const fromStream = data.streams.find((s) => s.model)?.model;
      if (fromStream) setModelId(fromStream);
    }
    if (data.serverGenerationTps != null) setServerTps(data.serverGenerationTps);
    if (data.serverGenerationTpsMax != null) setServerTpsMax(data.serverGenerationTpsMax);
    setStreams((prev) => {
      const byId = new Map(prev.map((s) => [s.streamId, s]));
      return data.streams.map((s) => {
        const old = byId.get(s.streamId);
        let content = old?.content ?? "";
        let reasoning = old?.reasoning ?? "";
        if (full || s.resetContent || s.content != null) {
          content = s.content ?? "";
        } else if (s.contentAppend) {
          content += s.contentAppend;
        }
        if (full || s.resetContent || s.reasoning != null) {
          reasoning = s.reasoning ?? "";
        } else if (s.reasoningAppend) {
          reasoning += s.reasoningAppend;
        }
        const live = s.liveTokPerSec || 0;
        const peak = Math.max(
          old?.peakTokPerSec ?? 0,
          s.peakTokPerSec ?? 0,
          live,
          s.decodeTps || 0
        );
        return {
          streamId: s.streamId,
          label: s.label,
          prompt: s.prompt,
          status: s.status,
          content,
          reasoning,
          tokenCount: s.tokenCount,
          ttftMs: s.ttftMs,
          decodeTps: s.decodeTps,
          liveTokPerSec: live,
          peakTokPerSec: peak,
          error: s.error,
        };
      });
    });
  }, []);

  const refreshHistory = useCallback(async () => {
    if (!sparkId) return;
    setHistoryLoading(true);
    try {
      const data = await listShowcase(sparkId);
      setHistory(data.history || []);
    } catch {
      /* ignore list failures in UI */
    } finally {
      setHistoryLoading(false);
    }
  }, [sparkId]);

  useEffect(() => {
    void refreshHistory();
  }, [refreshHistory]);

  useEffect(() => {
    if (historyOpen) void refreshHistory();
  }, [historyOpen, refreshHistory]);

  useEffect(() => {
    if (runFinished) void refreshHistory();
  }, [runFinished, refreshHistory]);

  const pollOnce = useCallback(
    async (sid: string) => {
      const since = revRef.current;
      const data = await getShowcase(
        sparkId,
        sid,
        since != null ? { since } : undefined
      );
      applySession(data, since == null);
      return data;
    },
    [sparkId, applySession]
  );

  const schedulePoll = useCallback(
    (sid: string) => {
      stopPolling();
      pollTimer.current = setTimeout(() => {
        void (async () => {
          if (sessionIdRef.current !== sid) return;
          try {
            const data = await pollOnce(sid);
            if (sessionIdRef.current !== sid) return;
            if (data.status === "running") {
              schedulePoll(sid);
            } else {
              stopPolling();
            }
          } catch (err) {
            setRunError(err instanceof Error ? err.message : String(err));
            stopPolling();
          }
        })();
      }, POLL_MS);
    },
    [pollOnce, stopPolling]
  );

  const handleStop = useCallback(async () => {
    const sid = sessionIdRef.current;
    if (!sid) return;
    stopPolling();
    try {
      const data = await cancelShowcase(sparkId, sid);
      applySession(data, false);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err));
    }
  }, [sparkId, applySession, stopPolling]);

  const handleRun = useCallback(async () => {
    if (!canRun) return;
    setRunError(null);
    setStarting(true);
    setViewingHistory(false);
    revRef.current = null;
    setStreams([]);
    setServerTps(null);
    setServerTpsMax(null);
    setAggregatePeakTps(0);
    try {
      const trimmed = prompts.map((p) => p.trim()).filter(Boolean);
      if (trimmed.length < MIN_TERMINALS || trimmed.length > MAX_TERMINALS) {
        throw new Error(`Use between ${MIN_TERMINALS} and ${MAX_TERMINALS} non-empty prompts`);
      }
      const started = await startShowcase(sparkId, {
        port,
        maxTokens,
        temperature,
        thinking,
        modelId: modelId || undefined,
        promptType,
        prompts: trimmed,
      });
      sessionIdRef.current = started.sessionId;
      setSessionId(started.sessionId);
      setSessionStatus("running");
      setConfigOpen(false);
      setHistoryOpen(false);
      const data = await pollOnce(started.sessionId);
      if (data.status === "running") schedulePoll(started.sessionId);
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err));
      setSessionStatus(null);
      sessionIdRef.current = null;
      setSessionId(null);
    } finally {
      setStarting(false);
    }
  }, [
    canRun,
    prompts,
    sparkId,
    port,
    maxTokens,
    temperature,
    thinking,
    modelId,
    promptType,
    pollOnce,
    schedulePoll,
  ]);

  const handleOpenHistoryRun = useCallback(
    async (sid: string) => {
      if (running || starting) return;
      setRunError(null);
      stopPolling();
      revRef.current = null;
      try {
        const data = await getShowcase(sparkId, sid);
        setViewingHistory(Boolean(data.fromHistory) || data.status !== "running");
        sessionIdRef.current = data.sessionId;
        setSessionId(data.sessionId);
        applySession(data, true);
        if (typeof data.port === "number") setPort(data.port);
        if (data.maxTokens != null) setMaxTokens(data.maxTokens);
        if (data.temperature != null) setTemperature(data.temperature);
        if (typeof data.thinking === "boolean") setThinking(data.thinking);
        if (
          data.promptType === "text" ||
          data.promptType === "structural" ||
          data.promptType === "mixed"
        ) {
          setPromptType(data.promptType);
        }
        if (Array.isArray(data.streams) && data.streams.length) {
          setTerminalCount(data.streams.length);
          setPrompts(data.streams.map((s) => s.prompt || ""));
        }
        const peaks = (data.streams || []).map(
          (s) => Math.max(s.peakTokPerSec || 0, s.decodeTps || 0, s.liveTokPerSec || 0)
        );
        const aggPeak = peaks.reduce((a, b) => a + b, 0);
        setAggregatePeakTps(aggPeak);
        setHistoryOpen(false);
      } catch (err) {
        setRunError(err instanceof Error ? err.message : String(err));
      }
    },
    [running, starting, sparkId, stopPolling, applySession]
  );

  const handleUseHistorySettings = useCallback(
    (row: ShowcaseHistorySummary) => {
      if (running || starting) return;
      if (row.port) setPort(row.port);
      if (row.maxTokens != null) setMaxTokens(row.maxTokens);
      if (row.temperature != null) setTemperature(row.temperature);
      if (typeof row.thinking === "boolean") setThinking(row.thinking);
      if (row.modelId) setModelId(row.modelId);
      if (
        row.promptType === "text" ||
        row.promptType === "structural" ||
        row.promptType === "mixed"
      ) {
        setPromptType(row.promptType);
      }
      // Load full session only for prompts
      void (async () => {
        try {
          const data = await getShowcase(sparkId, row.sessionId);
          if (
            data.promptType === "text" ||
            data.promptType === "structural" ||
            data.promptType === "mixed"
          ) {
            setPromptType(data.promptType);
          }
          if (Array.isArray(data.streams) && data.streams.length) {
            setTerminalCount(data.streams.length);
            setPrompts(data.streams.map((s) => s.prompt || ""));
          }
          setConfigOpen(true);
          setHistoryOpen(false);
          setViewingHistory(false);
        } catch (err) {
          setRunError(err instanceof Error ? err.message : String(err));
        }
      })();
    },
    [running, starting, sparkId]
  );

  const handleClearHistory = useCallback(async () => {
    if (running || starting) return;
    if (!window.confirm(t("text.clearHistory"))) return;
    try {
      await clearShowcaseHistory(sparkId);
      setHistory([]);
      if (viewingHistory) {
        setViewingHistory(false);
        setStreams([]);
        setSessionId(null);
        setSessionStatus(null);
        sessionIdRef.current = null;
      }
    } catch (err) {
      setRunError(err instanceof Error ? err.message : String(err));
    }
  }, [running, sparkId, starting, t, viewingHistory]);

  useEffect(() => {
    const cancelBeacon = () => {
      const sid = sessionIdRef.current;
      if (!sid || sessionStatus !== "running") return;
      try {
        cancelShowcaseBeacon(sparkId, sid);
      } catch {
        /* ignore */
      }
    };
    window.addEventListener("pagehide", cancelBeacon);
    window.addEventListener("beforeunload", cancelBeacon);
    return () => {
      window.removeEventListener("pagehide", cancelBeacon);
      window.removeEventListener("beforeunload", cancelBeacon);
    };
  }, [sparkId, sessionStatus]);

  // Leaving the page (embedded in the shell) must not leave the model generating for nobody.
  const leaveRef = useRef<{ sparkId: string }>({ sparkId });
  leaveRef.current = { sparkId };
  useEffect(
    () => () => {
      const sid = sessionIdRef.current;
      if (embedded && sid) cancelShowcaseBeacon(leaveRef.current.sparkId, sid);
    },
    [embedded]
  );

  useEffect(
    () => () => {
      stopPolling();
      if (copyTimer.current) clearTimeout(copyTimer.current);
    },
    [stopPolling]
  );

  if (loadError) {
    return (
      <div className={`showcase-page${embedded ? " showcase-page--embedded" : ""}`}>
        <div className="showcase-page__empty">
          <h1>{t("text.showcase")}</h1>
          <p>{showcaseError(loadError)}</p>
        </div>
      </div>
    );
  }

  if (!spark) {
    return (
      <div className={`showcase-page${embedded ? " showcase-page--embedded" : ""}`}>
        <div className="showcase-page__empty">
          <p>{t("text.loading")}</p>
        </div>
      </div>
    );
  }

  const monitoringOff = !isLlmMonitoringEnabled(spark) || spark.workerNode;
  const hasCopyable = displayStreams.some((s) => s.content || s.reasoning || s.error);
  const showMetricsStrip =
    aggregateTps > 0 ||
    sessionAvgTps > 0 ||
    totalTokens > 0 ||
    serverTps != null ||
    serverTpsMax != null ||
    running ||
    (sessionStatus != null && sessionStatus !== "pending");

  const gridCols = optimalGridCols(displayStreams.length);
  const gridRows = Math.max(1, Math.ceil(displayStreams.length / gridCols));

  const formatToks = (n: number) =>
    n >= 10_000 ? `${(n / 1000).toFixed(1)}k` : n.toLocaleString(i18n.language);

  return (
    <div className={`showcase-page${embedded ? " showcase-page--embedded" : ""}`}>
      {!barVisible ? (
        <div className="showcase-config-peek">
          <div className="showcase-config__title">
            <a href="/" className="logo-pill showcase-brand" title={t("text.sparkdashHome")}>
              <BoltIcon className="showcase-brand__bolt" />
              <span>
                spark<span className="logo-pill-dash">Dash</span>
              </span>
            </a>
            <div className="showcase-config__subtitle">
              <span className="showcase-config__name">{spark.name}</span>
              <span className="showcase-config__meta">
                <span className="showcase-config__meta-label">{t("text.promptShowcase")}</span>
              </span>
            </div>
          </div>
          <div className="showcase-config-peek__actions">
            <button
              type="button"
              className="showcase-btn showcase-btn--ghost showcase-config-peek__show"
              onClick={() => setBarVisible(true)}
              title={t("text.showControls")}
            >
              {t("text.showControls")}
            </button>
            {(aggregateTps > 0 || totalTokens > 0) && (
              <div className="showcase-config-peek__tps" title={t("text.aggregateTokens")}>
                <span className="showcase-config-peek__tps-value font-tabular">
                  {aggregateTps > 0 ? `${aggregateTps.toFixed(0)}` : "—"}
                </span>
                <span className="showcase-config-peek__tps-unit">tok/s</span>
                {totalTokens > 0 && (
                  <span className="showcase-config-peek__tps-tokens font-tabular">
                    · {formatToks(totalTokens)} tok
                  </span>
                )}
              </div>
            )}
            {running && (
              <button
                type="button"
                className="showcase-btn showcase-btn--danger"
                onClick={() => {
                  if (window.confirm(t("text.stopAll"))) void handleStop();
                }}
              >
                {t("text.stop")}
              </button>
            )}
          </div>
        </div>
      ) : (
      <div className={`showcase-config${configOpen ? "" : " is-collapsed"}`}>
        <div className="showcase-config__bar">
          <div className="showcase-config__title">
            <a href="/" className="logo-pill showcase-brand" title={t("text.sparkdashHome")}>
              <BoltIcon className="showcase-brand__bolt" />
              <span>
                spark<span className="logo-pill-dash">Dash</span>
              </span>
            </a>
            <div className="showcase-config__subtitle">
              <span className="showcase-config__name">{spark.name}</span>
              <span className="showcase-config__meta">
                <span className="showcase-config__meta-label">{t("text.promptShowcase")}</span>
              </span>
            </div>
          </div>
          <div className="showcase-config__controls">
            <fieldset className="showcase-config__lockgroup" disabled={controlsLocked}>
              <label className="showcase-field">
                <span className="showcase-field__label">{t("text.port")}</span>
                <select
                  value={port}
                  disabled={controlsLocked}
                  onChange={(e) => setPort(Number(e.target.value))}
                >
                  {llmPorts.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
              </label>
              <label className="showcase-field">
                <span className="showcase-field__label">{t("text.terminals")}</span>
                <select
                  value={terminalCount}
                  disabled={controlsLocked}
                  onChange={(e) => setTerminalCountSafe(Number(e.target.value))}
                >
                  {TERMINAL_COUNTS.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              </label>
              <label
                className="showcase-field"
                title={promptTypeText(promptType).hint}
              >
                <span className="showcase-field__label">{t("text.promptType")}</span>
                <select
                  value={promptType}
                  disabled={controlsLocked}
                  onChange={(e) =>
                    setPromptTypeSafe(e.target.value as ShowcasePromptType)
                  }
                >
                  {PROMPT_TYPES.map((t) => (
                    <option key={t.id} value={t.id} title={promptTypeText(t.id).hint}>
                      {promptTypeText(t.id).label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="showcase-field">
                <span className="showcase-field__label">{t("text.maxTokens")}</span>
                <input
                  type="number"
                  min={64}
                  max={2048}
                  step={64}
                  value={maxTokens}
                  disabled={controlsLocked}
                  onChange={(e) => setMaxTokens(Number(e.target.value) || DEFAULT_MAX_TOKENS)}
                />
              </label>
              <label className="showcase-field">
                <span className="showcase-field__label">{t("text.temp")}</span>
                <input
                  type="number"
                  min={MIN_TEMPERATURE}
                  max={MAX_TEMPERATURE}
                  step={0.1}
                  value={temperature}
                  disabled={controlsLocked}
                  title={t("text.samplingTemperature")}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (!Number.isFinite(n)) {
                      setTemperature(DEFAULT_TEMPERATURE);
                      return;
                    }
                    setTemperature(
                      Math.min(MAX_TEMPERATURE, Math.max(MIN_TEMPERATURE, n))
                    );
                  }}
                />
              </label>
              <div className="showcase-field">
                <span className="showcase-field__label showcase-field__label--spacer" aria-hidden="true">
                  &nbsp;
                </span>
                <label className="showcase-check" title={t("text.enableThinking")}>
                  <input
                    type="checkbox"
                    checked={thinking}
                    disabled={controlsLocked}
                    onChange={(e) => setThinking(e.target.checked)}
                  />
                  <span>{t("text.thinking")}</span>
                </label>
              </div>
            </fieldset>
            <div className="showcase-field">
              <span className="showcase-field__label showcase-field__label--spacer" aria-hidden="true">
                &nbsp;
              </span>
              <label className="showcase-check">
                <input
                  type="checkbox"
                  checked={configOpen}
                  onChange={(e) => setConfigOpen(e.target.checked)}
                />
                <span>{t("text.showPrompts")}</span>
              </label>
            </div>
            <div className="showcase-field showcase-field--actions">
              <span className="showcase-field__label showcase-field__label--spacer" aria-hidden="true">
                &nbsp;
              </span>
              <div className="showcase-config__actions">
                <button
                  type="button"
                  className="showcase-btn showcase-btn--primary"
                  disabled={!canRun || monitoringOff || controlsLocked}
                  onClick={() => void handleRun()}
                >
                  {starting ? t("text.starting") : t("text.run")}
                </button>
                {running && (
                  <button
                    type="button"
                    className="showcase-btn showcase-btn--danger"
                    onClick={() => {
                      if (window.confirm(t("text.stopAll"))) void handleStop();
                    }}
                  >
                  {t("text.stop")}
                  </button>
                )}
                <button
                  type="button"
                  className="showcase-btn showcase-btn--ghost"
                  disabled={!hasCopyable}
                  onClick={() => void handleCopyAll()}
                  title={t("text.copyAllTitle")}
                >
                  {copiedId === "all" ? t("text.copied") : t("text.copyAll")}
                </button>
                <button
                  type="button"
                  className={`showcase-btn showcase-btn--ghost${historyOpen ? " is-active" : ""}`}
                  onClick={() => setHistoryOpen((o) => !o)}
                  title={t("text.pastRunsTitle")}
                >
                  {t("text.history")}{history.length > 0 ? ` (${history.length})` : ""}
                </button>
                <button
                  type="button"
                  className="showcase-btn showcase-btn--ghost"
                  onClick={() => setBarVisible(false)}
                  title={t("text.hideControls")}
                >
                  {t("text.hide")}
                </button>
                {embedded ? null : <ThemeSwitch />}
              </div>
            </div>
          </div>
        </div>

        {historyOpen && (
          <div className="showcase-history">
            <div className="showcase-history__head">
              <span className="showcase-history__title">{t("text.pastRuns")}</span>
              <div className="showcase-history__head-actions">
                <button
                  type="button"
                  className="showcase-btn showcase-btn--ghost"
                  disabled={historyLoading}
                  onClick={() => void refreshHistory()}
                >
                  {historyLoading ? t("text.loading") : t("text.refresh")}
                </button>
                <button
                  type="button"
                  className="showcase-btn showcase-btn--ghost"
                  disabled={!history.length || controlsLocked}
                  onClick={() => void handleClearHistory()}
                >
                  {t("text.clear")}
                </button>
              </div>
            </div>
            {!history.length && !historyLoading ? (
              <p className="showcase-history__empty">
                {t("text.noSavedRuns")}
              </p>
            ) : (
              <ul className="showcase-history__list">
                {history.map((row) => {
                  const when = row.startedAt
                    ? formatDateTime(row.startedAt, {
                        month: "short",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                      })
                    : "—";
                  const active = viewingHistory && sessionId === row.sessionId;
                  return (
                    <li
                      key={row.sessionId}
                      className={`showcase-history__item${active ? " is-active" : ""}`}
                    >
                      <button
                        type="button"
                        className="showcase-history__main"
                        disabled={controlsLocked}
                        onClick={() => void handleOpenHistoryRun(row.sessionId)}
                        title={t("text.viewRun")}
                      >
                        <span className="showcase-history__when">{when}</span>
                        <span className="showcase-history__meta">
                          <span className={`showcase-history__status showcase-history__status--${row.status}`}>
                            {showcaseStatus(row.status)}
                          </span>
                          <span>· :{row.port}</span>
                          <span>· {row.streamCount} {t("text.term")}</span>
                          {row.promptType ? (
                            <span>· {row.promptType}</span>
                          ) : null}
                          {row.meanDecodeTps > 0 && (
                            <span>· {t("text.avg")} {row.meanDecodeTps.toFixed(0)} tok/s</span>
                          )}
                          {row.totalTokens > 0 && (
                            <span>· {formatToks(row.totalTokens)} tok</span>
                          )}
                        </span>
                        {row.modelId ? (
                          <span className="showcase-history__model" title={row.modelId}>
                            {row.modelId}
                          </span>
                        ) : null}
                      </button>
                      <button
                        type="button"
                        className="showcase-btn showcase-btn--ghost showcase-history__reuse"
                        disabled={controlsLocked}
                        onClick={() => handleUseHistorySettings(row)}
                        title={t("text.reuseTitle")}
                      >
                        {t("text.reuse")}
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}

        {configOpen && (
          <div className="showcase-config__prompts">
            {prompts.map((p, i) => (
              <label key={i} className="showcase-prompt">
                <span className="showcase-prompt__label">{t("text.prompt")} {i + 1}</span>
                <textarea
                  value={p}
                  disabled={controlsLocked}
                  rows={2}
                  onChange={(e) => {
                    const v = e.target.value;
                    setPrompts((prev) => prev.map((x, j) => (j === i ? v : x)));
                  }}
                />
              </label>
            ))}
          </div>
        )}

        {(runError || monitoringOff) && (
          <p className="showcase-config__error">
            {monitoringOff
              ? t("text.unavailable")
              : (runError ? showcaseError(runError) : null)}
          </p>
        )}
      </div>
      )}

      {modelId ? (
        <header className="showcase-model-header" title={modelId}>
          <span className="showcase-model-header__label">{t("text.model")}</span>
          <h1 className="showcase-model-header__name">{modelId}</h1>
        </header>
      ) : null}

      {showMetricsStrip && (
        <div className="showcase-metrics" aria-live="polite">
          <div className="showcase-metrics__hero" title={t("text.aggregateTitle")}>
            <span className="showcase-metrics__label">{t("text.aggregate")}</span>
            <span className="showcase-metrics__hero-value font-tabular">
              {aggregateTps > 0 ? aggregateTps.toFixed(0) : "—"}
              <span className="showcase-metrics__hero-unit">tok/s</span>
            </span>
            {aggregatePeakTps > 0 && (
                <span className="showcase-metrics__sub">
                  {t("text.peak")} {aggregatePeakTps.toFixed(0)}
                </span>
              )}
            {aggHistory.length > 2 && (
              <span className="showcase-metrics__spark" aria-hidden>
                <TrendLine data={aggHistory} height={34} color="var(--color-accent)" min={0} />
              </span>
            )}
          </div>
          {runFinished && sessionAvgTps > 0 && (
            <>
              <span className="showcase-metrics__sep" aria-hidden>
                ·
              </span>
              <div
                className="showcase-metrics__item"
                title={t("text.averageTitle")}
              >
                <span className="showcase-metrics__label">{t("text.avg")}</span>
                <span className="showcase-metrics__value font-tabular">
                  {sessionAvgTps.toFixed(0)}
                  <span className="showcase-metrics__unit"> tok/s</span>
                </span>
                <span className="showcase-metrics__sub">{t("text.perStream")}</span>
              </div>
            </>
          )}
          <span className="showcase-metrics__sep" aria-hidden>
            ·
          </span>
          <div className="showcase-metrics__item">
            <span className="showcase-metrics__label">{t("text.tokens")}</span>
            <span className="showcase-metrics__value font-tabular">
              {totalTokens > 0 ? formatToks(totalTokens) : "—"}
            </span>
          </div>
          <span className="showcase-metrics__sep" aria-hidden>
            ·
          </span>
          <div className="showcase-metrics__item">
            <span className="showcase-metrics__label">{t("text.server")}</span>
            <span className="showcase-metrics__value font-tabular">
              {serverTps != null ? `${serverTps.toFixed(0)}` : "—"}
              {serverTps != null && (
                <span className="showcase-metrics__unit"> tok/s</span>
              )}
            </span>
            {serverTpsMax != null && serverTpsMax > 0 && (
                <span className="showcase-metrics__sub">
                  {t("text.peak")} {serverTpsMax.toFixed(0)}
                </span>
              )}
          </div>
          <span className="showcase-metrics__sep" aria-hidden>
            ·
          </span>
          <div className="showcase-metrics__item">
            <span className="showcase-metrics__label">{t("text.streams")}</span>
            <span className="showcase-metrics__value font-tabular">
              {
                displayStreams.filter(
                  (s) => s.status === "streaming" || s.status === "completed"
                ).length
              }
              /{displayStreams.length}
            </span>
          </div>
        </div>
      )}

      <div
        className="showcase-grid"
        style={{
          ["--showcase-cols" as string]: String(gridCols),
          ["--showcase-rows" as string]: String(gridRows),
        }}
      >
        {displayStreams.map((s) => (
          <TerminalCard
            key={s.streamId}
            label={s.label}
            status={s.status}
            liveTokPerSec={s.liveTokPerSec}
            peakTokPerSec={s.peakTokPerSec}
            tokenCount={s.tokenCount}
            content={s.content}
            reasoning={s.reasoning}
            error={s.error}
            onCopy={
              s.content || s.reasoning || s.error
                ? () => void handleCopyOne(s)
                : undefined
            }
            copied={copiedId === s.streamId}
          />
        ))}
      </div>

      {sessionId && sessionStatus && sessionStatus !== "running" && (
        <p className="showcase-page__footer-note">
          {viewingHistory ? t("text.historyPrefix") : `${t("text.session")} `}
          {showcaseStatus(sessionStatus)}
          {sessionId ? ` · ${sessionId.slice(0, 8)}…` : ""}
          {viewingHistory ? ` · ${t("text.readOnly")}` : ""}
        </p>
      )}
    </div>
  );
}
