import { BenchIcon } from "./components/bench/BenchIcon";
import { setHour12 } from "./shared/timeFormat";
import { setConfiguredTimeZone } from "./shared/timeZone";
import { useState, useCallback, useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useBenchLabels } from "./components/shell/useBenchLabels";
import { useSnapshot } from "./hooks/useSnapshot";
import { useFleetAlerts } from "./hooks/useFleetAlerts";
import { useBrowserAlerts } from "./hooks/useBrowserAlerts";
import { useAppRoute, useRoute } from "./hooks/useRoute";
import { useSmoothWheel } from "./hooks/useSmoothWheel";
import { usePlugins } from "./hooks/usePlugins";
import { fetchSparks, reorderSparks, fetchSettings, fetchHealth, fetchUpdateStatus } from "./api/client";
import type { UpdateStatus } from "./api/types";
import { AppSidebar } from "./components/shell/AppSidebar";
import { MobileTabBar } from "./components/shell/MobileTabBar";
import { InstallPrompt } from "./components/shell/InstallPrompt";
import { CommandPalette, type PaletteCommand } from "./components/shell/CommandPalette";
import { openShowcase, showcaseTarget } from "./components/shell/sparkSummary";
import { AddSparkDialog } from "./components/AddSparkDialog";
import { EditSparkDialog } from "./components/EditSparkDialog";
import { SparkPage } from "./components/SparkPage/SparkPage";
import { HermesUpdateDialog } from "./components/SparkPage/HermesUpdateDialog";
import { LlmServersPage } from "./components/LlmServersPage/LlmServersPage";
import { LlmServerDetailPage } from "./components/LlmServersPage/LlmServerDetailPage";
import {
  UpdateAvailableDialog,
  readDismissedVersion,
  rememberDismissedVersion,
  shouldOfferUpdate,
} from "./components/UpdateAvailableDialog";
import { OverviewPage } from "./components/OverviewPage/OverviewPage";
import { ShowcasePage } from "./components/ShowcasePage/ShowcasePage";
import { ShowcaseView } from "./components/ShowcasePage/ShowcaseView";
import { KioskPage } from "./components/KioskPage/KioskPage";
import { ThemeSwitch } from "./components/ThemeSwitch";
import { SettingsDialog } from "./components/SettingsDialog";
import { HarnessWizard } from "./components/HarnessWizard";
import {
  GearIcon,
  GridIcon,
  PlusIcon,
  EditIcon,
  SearchIcon,
  TerminalIcon,
  SunIcon,
  ServerIcon,
  BoltIcon,
  ListIcon,
  PanelLeftIcon,
  TokensIcon,
  ThermometerIcon,
  BotIcon,
  CoinsIcon,
  ExpandIcon,
  KeyIcon,
  DiskIcon,
} from "./components/ui/icons";
import { ConnectionBanner } from "./components/ui/ConnectionBanner";
import { ErrorBanner } from "./components/ui/ErrorBanner";
import {
  ACTIVITY_ID,
  STORAGE_ID,
  SHOWCASE_ID,
  ENERGY_ID,
  OVERVIEW_ID,
  TEMPS_ID,
  TOKENS_ID,
  COST_ID,
  KIOSK_ID,
  API_KEYS_ID,
  LLM_SERVERS_ID,
  llmServerId,
  llmServerIdOf,
  TRAINING_ID,
  pluginId,
  pluginNameOf,
  benchId,
  benchTypeOf,
  idToPath,
  isPageId,
  isStaleSparkId,
} from "./constants";
import { TokensPage } from "./components/TokensPage/TokensPage";
import { CostPage } from "./components/CostPage/CostPage";
import { ApiKeysPage } from "./components/ApiKeysPage/ApiKeysPage";
import { TrainingPage } from "./components/TrainingPage/TrainingPage";
import { PluginPage, PluginsLoadFailed } from "./components/PluginPage/PluginPage";
import { PluginIcon } from "./components/PluginPage/PluginIcon";
import { EnergyPage } from "./components/EnergyPage/EnergyPage";
import { TempsPage } from "./components/TempsPage/TempsPage";
import { ActivityPage } from "./components/ActivityPage/ActivityPage";
import { StoragePage } from "./components/StoragePage/StoragePage";
import { BenchPage } from "./components/bench/BenchPage";
import { BENCH_SPARK_KEY, NAV_BENCH_TYPES } from "./components/bench/benchCatalog";
import type { AuthMode, Settings, SparkSnapshot } from "./api/types";
import { AccessTokenPrompt } from "./components/AccessTokenDialog";
import { onTokenChange } from "./api/authToken";
import { isWorkerSpark } from "./api/sparkRole";
import { mergeTabOrderKeepingHidden } from "./api/tabOrder";
import { clearSettingsHash, useSettingsHash } from "./hooks/settingsLink";

function placeholderSnapshot(
  id: string,
  name: string,
  disabledDevices: string[] = [],
  disabledInterfaces: string[] = [],
  llmPorts: number[] = [8888],
  roleFields?: {
    role?: SparkSnapshot["role"];
    workerNode?: boolean;
    workerLabel?: string | null;
    workerHeadId?: string | null;
    llmMonitoring?: boolean;
    comfyMonitoring?: boolean;
    comfyPort?: number;
    tailscaleMonitoring?: boolean;
    atticMonitoring?: boolean;
    kind?: "spark" | "host" | "mac" | "nas";
  }
): SparkSnapshot {
  const role =
    roleFields?.role === "head" ||
    roleFields?.role === "worker" ||
    roleFields?.role === "standalone"
      ? roleFields.role
      : roleFields?.workerNode
        ? "worker"
        : "standalone";
  const workerNode = role === "worker";
  return {
    id,
    name,
    kind: roleFields?.kind ?? "spark",
    online: false,
    uptime: null,
    disabledDevices,
    disabledInterfaces,
    llmPort: llmPorts[0] ?? 8888,
    llmPorts,
    workerNode,
    role,
    workerLabel: workerNode ? roleFields?.workerLabel ?? null : null,
    workerHeadId: workerNode ? roleFields?.workerHeadId ?? null : null,
    llmMonitoring:
      role === "worker"
        ? false
        : role === "head"
          ? true
          : roleFields?.llmMonitoring !== false,
    comfyMonitoring: Boolean(roleFields?.comfyMonitoring),
    comfyPort: roleFields?.comfyPort ?? 8188,
    tailscaleMonitoring: Boolean(roleFields?.tailscaleMonitoring),
    atticMonitoring: Boolean(roleFields?.atticMonitoring),
    hermes: {
      monitoring: false,
      installed: null,
      version: null,
      updateAvailable: null,
      behindCommits: null,
      checkedAt: null,
      status: "idle",
      startedAt: null,
      finishedAt: null,
      error: null,
    },
    hardware: {
      device: "NVIDIA DGX Spark",
      cpuModel: "…",
      cpuCores: 0,
      totalMemoryGB: 0,
      gpuChip: "…",
      cudaDriver: null,
      storageModel: null,
    },
    metrics: {
      gpu: null,
      cpu: null,
      ram: null,
      storage: [],
      network: null,
      unifiedMemory: null,
      llm: [],
      comfy: null,
      tailscale: null,
      attic: null,
    },
  };
}

function DashboardApp() {
  const { t } = useTranslation("shell");
  const benchLabels = useBenchLabels();
  const {
    sparks: snapSparks,
    activeId,
    setActiveId,
    activeSpark: liveActive,
    connected,
    lastValidSnapshotAt,
    snapshotError,
    refreshInterval,
    serverAlerts,
  } = useSnapshot();
  const sparks = snapSparks;
  const activeSpark = liveActive;
  const [telemetryNow, setTelemetryNow] = useState(Date.now());
  const { navigate, replace } = useRoute(setActiveId);
  const [showAdd, setShowAdd] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  // A "#settings/<section>" link (e.g. the Energy page's price hint) opens Settings at that section.
  const [settingsSection, setSettingsSection] = useState<string | null>(null);
  const openSettingsAt = useCallback((section: string | null) => {
    setSettingsSection(section);
    setShowSettings(true);
  }, []);
  useSettingsHash(openSettingsAt);
  const closeSettings = useCallback(() => {
    clearSettingsHash();
    setSettingsSection(null);
    setShowSettings(false);
  }, []);
  const [showHarness, setShowHarness] = useState(false);
  const [harnessSparkId, setHarnessSparkId] = useState<string | undefined>();
  // Desktop sidebar can be hidden to give the page the full width; remembered per browser.
  const [sideHidden, setSideHidden] = useState(() => {
    try {
      return localStorage.getItem("sparkdash.sidebar.hidden") === "1";
    } catch {
      return false;
    }
  });
  const toggleSidebar = useCallback(() => {
    setSideHidden((v) => {
      const next = !v;
      try {
        localStorage.setItem("sparkdash.sidebar.hidden", next ? "1" : "0");
      } catch {
        /* storage blocked: it still toggles for this session */
      }
      return next;
    });
  }, []);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [authMode, setAuthMode] = useState<AuthMode | null>(null);
  /** Version the running server reports; Settings falls back to this page's own build. */
  const [serverVersion, setServerVersion] = useState<string | null>(null);
  /** Upstream comparison from the server; null until the one-shot request settles. */
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [showUpdate, setShowUpdate] = useState(false);
  const [actionError, setActionError] = useState<{
    kind: "settings" | "refresh" | "reorder";
    detail: string;
  } | null>(null);
  const actionErrorMessage = actionError == null ? null
    : actionError.kind === "settings" ? t("app.settingsError", { detail: actionError.detail })
    : actionError.kind === "refresh" ? t("app.refreshError", { detail: actionError.detail })
    : t("app.reorderError", { detail: actionError.detail });
  /** Used when WS is down so add/delete still updates the tab bar */
  const [fallbackSparks, setFallbackSparks] = useState<SparkSnapshot[]>([]);
  const staleAfterMs = Math.max(10_000, 3 * (refreshInterval ?? 2_000));
  const telemetryStale =
    lastValidSnapshotAt != null && telemetryNow - lastValidSnapshotAt > staleAfterMs;

  useEffect(() => {
    if (lastValidSnapshotAt == null) return;
    setTelemetryNow(Date.now());
    const timer = window.setInterval(() => setTelemetryNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [lastValidSnapshotAt]);

  // Prefer live WS data; fall back to API-fetched list when empty
  const liveSparks = sparks.length > 0 ? sparks : fallbackSparks;
  /** Optimistic tab order while drag-save races the next WS snapshot */
  const [orderOverride, setOrderOverride] = useState<string[] | null>(null);

  const displaySparks = useMemo(() => {
    if (!orderOverride?.length) return liveSparks;
    const map = new Map(liveSparks.map((s) => [s.id, s]));
    const ordered: SparkSnapshot[] = [];
    for (const id of orderOverride) {
      const s = map.get(id);
      if (s) {
        ordered.push(s);
        map.delete(id);
      }
    }
    for (const s of map.values()) ordered.push(s);
    return ordered;
  }, [liveSparks, orderOverride]);

  // Tab badge + desktop notifications (both opt-in, per browser): the strip's own
  // list, every alert whatever the strip shows. Live snapshots only — placeholders from the REST fallback are all "offline".
  const fleetAlerts = useFleetAlerts({
    sparks,
    alertsEnabled: settings?.alertsEnabled ?? false,
    serverAlerts,
    temperatureUnit: settings?.temperatureUnit ?? "celsius",
  });
  useBrowserAlerts(fleetAlerts.rows, fleetAlerts.ready && settings != null, fleetAlerts.source);

  // Drop override once server/WS order matches
  useEffect(() => {
    if (!orderOverride) return;
    const live = liveSparks.map((s) => s.id).join("\0");
    if (live === orderOverride.join("\0")) setOrderOverride(null);
  }, [liveSparks, orderOverride]);


  const isOverview = activeId === OVERVIEW_ID;
  const apiKeysEnabled = settings?.apiKeysEnabled === true;
  const trainingEnabled = settings?.trainingProgressEnabled === true;
  const pluginsEnabled = settings?.pluginsEnabled === true;
  const { plugins, failed: pluginsFailed } = usePlugins(pluginsEnabled);
  const pluginPages = useMemo(() => (plugins ?? []).filter((plugin) => plugin.page), [plugins]);
  const pluginName = pluginNameOf(activeId);
  const activePlugin = pluginPages.find((plugin) => plugin.name === pluginName);
  const stalePlugin =
    pluginName != null && !activePlugin && settings != null && (!pluginsEnabled || plugins != null);
  const onPage = isPageId(activeId);
  const benchType = benchTypeOf(activeId);
  const hideWorkers = settings?.hideWorkers ?? false;
  // Charts read the time zone and the 12-hour clock from module values; set them before
  // the pages render, and re-key <main> below so a change in Settings redraws them.
  const chartTimeZone = settings?.timeZone ?? "";
  const hour12 = settings?.hour12 === true;
  setConfiguredTimeZone(chartTimeZone);
  setHour12(hour12);
  const hiddenWorkerIds = useMemo(() => {
    if (!hideWorkers) return new Set<string>();
    return new Set(
      displaySparks
        .filter((s) => isWorkerSpark(s) && s.id !== activeId)
        .map((s) => s.id)
    );
  }, [displaySparks, hideWorkers, activeId]);
  const tabSparks = useMemo(
    () => (hideWorkers ? displaySparks.filter((s) => !hiddenWorkerIds.has(s.id)) : displaySparks),
    [displaySparks, hideWorkers, hiddenWorkerIds]
  );
  // No silent fallback to another Spark: that would show it under a URL that names a different one.
  const displayActive = onPage
    ? null
    : displaySparks.find((s) => s.id === activeId) || activeSpark || null;
  const fleetLoaded = lastValidSnapshotAt != null || fallbackSparks.length > 0;
  const staleSpark = isStaleSparkId(
    activeId,
    displaySparks.map((s) => s.id),
    fleetLoaded
  );

  // The active Spark is gone (deleted, renamed id, bad deep link): fix the URL to the Overview
  // in place, so Back does not return to a page that no longer exists.
  useEffect(() => {
    if (staleSpark) replace(OVERVIEW_ID);
  }, [staleSpark, replace]);

  // The same for a plugin that is unknown, broken or has no page.
  useEffect(() => {
    if (stalePlugin) replace(OVERVIEW_ID);
  }, [stalePlugin, replace]);

  useEffect(() => {
    if (sparks.length > 0) setFallbackSparks([]);
  }, [sparks]);

  // Fetch global settings on mount, and again when a new access token is
  // saved (the first load may have been refused for the missing token).
  useEffect(() => {
    const load = (afterTokenChange: boolean) =>
      fetchSettings()
        .then((s) => {
          setHour12(s.hour12);
          setSettings(s);
          if (afterTokenChange) setActionError(null);
        })
        .catch((err) =>
          setActionError({ kind: "settings", detail: err instanceof Error ? err.message : String(err) })
        );
    void load(false);
    return onTokenChange((token) => {
      if (token) void load(true);
    });
  }, []);

  // Auth posture once on load — drives the "Open access" header warning.
  useEffect(() => {
    fetchHealth()
      .then((h) => {
        setAuthMode(h.authMode);
        setServerVersion(h.version ?? null);
      })
      .catch(() => {
        setAuthMode(null);
        setServerVersion(null);
      });
  }, []);

  // One request per load; the server caches upstream for six hours. Offline is
  // silent — an update notice is never a reason to show an error. A tokened
  // remote bind refuses the first request until the token dialog is answered,
  // so the same request runs again when a token is stored.
  useEffect(() => {
    let cancelled = false;
    const load = () => {
      fetchUpdateStatus()
        .then((status) => {
          if (!cancelled) setUpdateStatus(status);
        })
        .catch(() => {
          /* No notice without a definite answer. */
        });
    };
    load();
    const off = onTokenChange((token) => {
      if (token) load();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, []);

  // Open once per upstream version per browser; the rail badge reopens it.
  useEffect(() => {
    if (shouldOfferUpdate(updateStatus, readDismissedVersion())) setShowUpdate(true);
  }, [updateStatus]);

  const closeUpdate = useCallback(() => {
    setShowUpdate(false);
    if (updateStatus?.latestVersion) rememberDismissedVersion(updateStatus.latestVersion);
  }, [updateStatus]);

  const handleSettingsSaved = useCallback((s: Settings) => {
    setHour12(s.hour12);
    setSettings(s);
  }, []);

  // One layout density: compact. (The old per-browser "comfortable" option is gone, so a saved
  // value from before cannot leave anyone on a layout they can no longer change.)
  useEffect(() => {
    document.documentElement.setAttribute("data-density", "compact");
  }, []);

  const refreshFromApi = useCallback(async () => {
    try {
      const { sparks: configs } = await fetchSparks();
      setFallbackSparks(
        configs.map((c) => {
          const existing = sparks.find((s) => s.id === c.id);
          if (existing) {
            // Keep live metrics, but never let a stale WS snapshot override
            // role fields that were just saved via the API.
            return {
              ...existing,
              name: c.name,
              role: c.role ?? existing.role,
              workerNode: c.workerNode ?? existing.workerNode,
              workerLabel: c.workerLabel ?? existing.workerLabel,
              workerHeadId: c.workerHeadId ?? existing.workerHeadId,
              llmMonitoring: c.llmMonitoring ?? existing.llmMonitoring,
              comfyMonitoring: c.comfyMonitoring ?? existing.comfyMonitoring,
              comfyPort: c.comfyPort ?? existing.comfyPort,
              tailscaleMonitoring: c.tailscaleMonitoring ?? existing.tailscaleMonitoring,
              atticMonitoring: c.atticMonitoring ?? existing.atticMonitoring,
              disabledDevices: c.disabledDevices || existing.disabledDevices,
              disabledInterfaces: c.disabledInterfaces || existing.disabledInterfaces,
              llmPorts: c.llmPorts ?? existing.llmPorts,
              llmPort: c.llmPorts?.[0] ?? c.llmPort ?? existing.llmPort,
              kind: c.kind ?? existing.kind,
            };
          }
          return placeholderSnapshot(
            c.id,
            c.name,
            c.disabledDevices || [],
            c.disabledInterfaces || [],
            c.llmPorts ?? (c.llmPort ? [c.llmPort] : [8888]),
            {
              role: c.role,
              workerNode: c.workerNode,
              workerLabel: c.workerLabel,
              workerHeadId: c.workerHeadId,
              llmMonitoring: c.llmMonitoring,
              comfyMonitoring: c.comfyMonitoring,
              comfyPort: c.comfyPort,
              tailscaleMonitoring: c.tailscaleMonitoring,
              atticMonitoring: c.atticMonitoring,
              kind: c.kind,
            }
          );
        })
      );
      if (isStaleSparkId(activeId, configs.map((c) => c.id), true)) replace(OVERVIEW_ID);
    } catch (err) {
      console.error("Failed to refresh sparks:", err);
      setActionError({ kind: "refresh", detail: err instanceof Error ? err.message : String(err) });
    }
  }, [sparks, activeId, replace]);

  const handleReorder = useCallback(
    async (orderedIds: string[]) => {
      const next = mergeTabOrderKeepingHidden(displaySparks, orderedIds, hiddenWorkerIds);
      setOrderOverride(next);
      try {
        await reorderSparks(next);
      } catch (err) {
        console.error("Failed to reorder Sparks:", err);
        setOrderOverride(null);
        setActionError({ kind: "reorder", detail: err instanceof Error ? err.message : String(err) });
      }
    },
    [displaySparks, hiddenWorkerIds]
  );

  const [showPalette, setShowPalette] = useState(false);

  // Deep components (e.g. the LLM panel's "Tool Eval" button) navigate without prop drilling.
  useEffect(() => {
    const onNav = (e: Event) => {
      const detail = (e as CustomEvent<string | { id: string; spark?: string }>).detail;
      const id = typeof detail === "string" ? detail : detail?.id;
      const spark = typeof detail === "object" ? detail?.spark : undefined;
      if (spark) {
        try {
          localStorage.setItem(BENCH_SPARK_KEY, spark);
        } catch {
          /* private mode */
        }
      }
      if (typeof id === "string" && id) navigate(id);
    };
    window.addEventListener("sparkdash:navigate", onNav);
    return () => window.removeEventListener("sparkdash:navigate", onNav);
  }, [navigate]);

  // Ctrl/⌘ K opens the palette from anywhere.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setShowPalette((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        // Not while typing in a field, where Ctrl+B may mean something else.
        const t = e.target as HTMLElement | null;
        if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggleSidebar]);

  // The opt-in API Keys page does not exist while its setting is off: a deep link lands on Overview.
  useEffect(() => {
    if (settings && activeId === API_KEYS_ID && !apiKeysEnabled) navigate(OVERVIEW_ID);
    if (settings && activeId === TRAINING_ID && !trainingEnabled) navigate(OVERVIEW_ID);
  }, [settings, activeId, apiKeysEnabled, trainingEnabled, navigate]);

  const paletteCommands = useMemo<PaletteCommand[]>(() => {
    const cmds: PaletteCommand[] = [
      { id: "nav:overview", group: t("commands.goTo"), label: t("nav.overview"), hint: t("nav.fleet"), icon: <GridIcon className="h-4 w-4" />, keywords: "Overview home fleet", run: () => navigate(OVERVIEW_ID) },
    ];
    cmds.push(
      { id: "nav:tokens", group: t("commands.goTo"), label: t("nav.tokens"), hint: t("commands.page"), icon: <TokensIcon className="h-4 w-4" />, keywords: "Token totals llm tokens generated prompt cached usage", run: () => navigate(TOKENS_ID) },
      { id: "nav:llm", group: t("commands.goTo"), label: t("nav.llmServers"), hint: t("commands.page"), icon: <BotIcon className="h-4 w-4" />, keywords: "LLM servers queue prefill decode cache KV tok/s engine models", run: () => navigate(LLM_SERVERS_ID) },
      { id: "nav:cost", group: t("commands.goTo"), label: t("nav.cost"), hint: t("commands.page"), icon: <CoinsIcon className="h-4 w-4" />, keywords: "Cost compare cost price money usd dollars api hosted opus sonnet gpt gemini compare", run: () => navigate(COST_ID) },
      { id: "nav:energy", group: t("commands.goTo"), label: t("nav.energy"), hint: t("commands.page"), icon: <BoltIcon className="h-4 w-4" />, keywords: "Fleet energy power kwh watts cost electricity", run: () => navigate(ENERGY_ID) },
      { id: "nav:temps", group: t("commands.goTo"), label: t("nav.temps"), hint: t("commands.page"), icon: <ThermometerIcon className="h-4 w-4" />, keywords: "Temps gpu temperature thermal temps heat cooling", run: () => navigate(TEMPS_ID) },
      { id: "nav:showcase", group: t("commands.goTo"), label: t("nav.showcase"), hint: t("commands.page"), icon: <TerminalIcon className="h-4 w-4" />, keywords: "Showcase prompts terminals stream demo", run: () => navigate(SHOWCASE_ID) },
      { id: "nav:activity", group: t("commands.goTo"), label: t("nav.activity"), hint: t("commands.page"), icon: <ListIcon className="h-4 w-4" />, keywords: "Activity events log history recent", run: () => navigate(ACTIVITY_ID) },
      { id: "nav:kiosk", group: t("commands.goTo"), label: t("nav.kiosk"), hint: t("commands.wallDisplay"), icon: <ExpandIcon className="h-4 w-4" />, keywords: "Kiosk wall tv display fullscreen full screen", run: () => window.location.assign(idToPath(KIOSK_ID)) },
      { id: "nav:storage", group: t("commands.goTo"), label: t("nav.storageManager"), hint: t("commands.page"), icon: <DiskIcon className="h-4 w-4" />, keywords: "storage disk space folders files docker images delete clean cleanup du", run: () => navigate(STORAGE_ID) },
    );
    for (const s of displaySparks) {
      cmds.push({
        id: `nav:${s.id}`,
        group: t("commands.goTo"),
        label: s.name,
        hint: s.online ? t("commands.online") : t("commands.offline"),
        icon: <ServerIcon className="h-4 w-4" />,
        keywords: `spark ${s.id}`,
        run: () => navigate(s.id),
      });
    }
    for (const b of NAV_BENCH_TYPES) {
      cmds.push({
        id: `bench:${b.id}`,
        group: t("commands.benchmarks"),
        label: t("commands.benchmark", { name: benchLabels[b.id].label }),
        hint: b.family,
        icon: <BenchIcon id={b.id} className="h-4 w-4" />,
        keywords: `bench benchmark ${b.label} ${b.blurb} ${benchLabels[b.id].blurb}`,
        run: () => navigate(benchId(b.id)),
      });
    }
    cmds.push({ id: "act:add", group: t("commands.actions"), label: t("commands.add"), icon: <PlusIcon className="h-4 w-4" />, keywords: "Add a Spark or GPU host new register connect", run: () => setShowAdd(true) });
    const sc = showcaseTarget(displaySparks);
    if (sc) {
      cmds.push({ id: "act:showcase", group: t("commands.actions"), label: t("commands.showcase", { name: sc.name }), icon: <TerminalIcon className="h-4 w-4" />, keywords: `Open showcase on ${sc.name} in a new window demo streams terminals`, run: () => openShowcase(sc) });
    }
    if (displayActive) {
      cmds.push({ id: "act:edit", group: t("commands.actions"), label: t("commands.edit", { name: displayActive.name }), icon: <EditIcon className="h-4 w-4" />, keywords: `Edit ${displayActive.name} settings role ports`, run: () => setEditId(displayActive.id) });
    }
    cmds.push(
      { id: "act:theme", group: t("commands.actions"), label: t("commands.theme"), hint: t("commands.themeHint"), icon: <SunIcon className="h-4 w-4" />, keywords: "Switch theme appearance dark light", run: () => window.dispatchEvent(new Event("sparkdash:cycle-theme")) },
      { id: "act:sidebar", group: t("commands.actions"), label: t("commands.sidebar"), icon: <PanelLeftIcon className="h-4 w-4" />, keywords: "Show or hide the sidebar collapse expand navigation rail menu", run: toggleSidebar },
      { id: "act:settings", group: t("commands.actions"), label: t("commands.settings"), icon: <GearIcon className="h-4 w-4" />, keywords: "Open settings preferences density refresh", run: () => setShowSettings(true) },
      { id: "act:harness", group: t("commands.actions"), label: t("commands.harness"), icon: <BotIcon className="h-4 w-4" />, keywords: "Set up harness sessions occupancy openclaw opencode hermes oh-my-pi wizard", run: () => { setHarnessSparkId(undefined); setShowHarness(true); } }
    );
    if (trainingEnabled) {
      cmds.push({ id: "nav:training", group: t("commands.goTo"), label: t("nav.training"), hint: t("commands.page"), icon: <ListIcon className="h-4 w-4" />, keywords: "training evaluation progress stages", run: () => navigate(TRAINING_ID) });
    }
    if (apiKeysEnabled) {
      cmds.push({ id: "nav:apikeys", group: t("commands.goTo"), label: t("nav.apiKeys"), hint: t("commands.page"), icon: <KeyIcon className="h-4 w-4" />, keywords: "api keys litellm virtual keys spend budget", run: () => navigate(API_KEYS_ID) });
    }
    for (const plugin of pluginPages) {
      cmds.push({ id: `nav:${pluginId(plugin.name)}`, group: t("commands.goTo"), label: plugin.title, hint: t("commands.page"), icon: <PluginIcon name={plugin.icon} className="h-4 w-4" />, keywords: `plugin ${plugin.name}`, run: () => navigate(pluginId(plugin.name)) });
    }
    return cmds;
  }, [displaySparks, displayActive, navigate, toggleSidebar, t, benchLabels, apiKeysEnabled, trainingEnabled, pluginPages]);

  return (
    <div className="min-h-screen text-text">
      <div className={`app-shell${sideHidden ? " app-shell--side-hidden" : ""}`}>
        <AppSidebar
          onCollapse={toggleSidebar}
          sparks={displaySparks} // hidden workers stay reachable here
          activeId={displayActive?.id ?? activeId}
          onSelect={navigate}
          onAdd={() => setShowAdd(true)}
          onReorder={handleReorder}
          onOpenSettings={() => setShowSettings(true)}
          onOpenSearch={() => setShowPalette(true)}
          benchType={benchType}
          onSelectBench={(type) => navigate(benchId(type))}
          connected={connected}
          refreshInterval={refreshInterval}
          authMode={authMode}
          showApiKeys={apiKeysEnabled}
          showTraining={trainingEnabled}
          plugins={pluginPages}
          updateVersion={updateStatus?.updateAvailable ? updateStatus.latestVersion : null}
          onOpenUpdate={() => setShowUpdate(true)}
        />
        <div className="side-strip" aria-hidden={!sideHidden}>
          <button type="button" className="icon-circle" onClick={toggleSidebar} tabIndex={sideHidden ? 0 : -1} title={t("nav.showSidebarTitle")} aria-label={t("nav.showSidebar")}>
            <PanelLeftIcon className="h-3.5 w-3.5" />
          </button>
        </div>
        <div className="app-main">
          {/* Phone-only bar: on larger screens search and theme live in the sidebar. */}
          <header className="app-topbar">
            <a
              href={idToPath(OVERVIEW_ID)}
              className="brand"
              aria-label={t("nav.brandOverview")}
              onClick={(e) => {
                if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
                e.preventDefault();
                navigate(OVERVIEW_ID);
              }}
            >
              <span className="brand__mark">
                <BoltIcon className="h-[17px] w-[17px]" />
              </span>
              <span>
                spark<span className="brand__dash">Dash</span>
              </span>
            </a>
            <button type="button" className="search-trigger" onClick={() => setShowPalette(true)} aria-label={t("nav.openSearch")}>
              <SearchIcon className="h-4 w-4" />
            </button>
            {updateStatus?.updateAvailable && updateStatus.latestVersion ? (
              <button
                type="button"
                className="topbar-update"
                onClick={() => setShowUpdate(true)}
                aria-label={t("update.badge", { version: updateStatus.latestVersion })}
                title={t("update.badge", { version: updateStatus.latestVersion })}
              >
                <span className="topbar-update__dot" aria-hidden />
                v{updateStatus.latestVersion}
              </button>
            ) : null}
            <ThemeSwitch />
          </header>
          <div className={`app-content${activeId === SHOWCASE_ID ? " app-content--wide" : ""}`}>
            <ConnectionBanner
              connected={connected}
              lastValidSnapshotAt={lastValidSnapshotAt}
              snapshotError={snapshotError}
              now={telemetryNow}
              stale={telemetryStale}
            />
            <ErrorBanner message={actionErrorMessage} onDismiss={() => setActionError(null)} />
            <main key={`${chartTimeZone}\0${hour12 ? "12" : "24"}`} className={telemetryStale || !connected ? "telemetry-stale" : undefined}>
              {activeId === TOKENS_ID ? (
                <TokensPage sparks={displaySparks} onSelectSpark={navigate} />
              ) : activeId === LLM_SERVERS_ID ? (
                <LlmServersPage
                  sparks={displaySparks}
                  onSelectSpark={(id) => navigate(llmServerId(id))}
                />
              ) : llmServerIdOf(activeId) ? (
                <LlmServerDetailPage
                  sparkId={llmServerIdOf(activeId)!}
                  sparks={displaySparks}
                  onBack={() => navigate(LLM_SERVERS_ID)}
                  onSelectSpark={navigate}
                />
              ) : activeId === COST_ID ? (
                <CostPage />
              ) : activeId === API_KEYS_ID ? (
                apiKeysEnabled ? <ApiKeysPage /> : null
              ) : activeId === TRAINING_ID ? (
                trainingEnabled ? <TrainingPage /> : null
              ) : pluginName != null ? (
                activePlugin ? <PluginPage plugin={activePlugin} /> : pluginsFailed ? <PluginsLoadFailed /> : null
              ) : activeId === ENERGY_ID ? (
                <EnergyPage sparks={displaySparks} settings={settings} onSelectSpark={navigate} />
              ) : activeId === TEMPS_ID ? (
                <TempsPage sparks={displaySparks} onSelectSpark={navigate} />
              ) : activeId === ACTIVITY_ID ? (
                <ActivityPage sparks={displaySparks} onSelectSpark={navigate} />
              ) : activeId === STORAGE_ID ? (
                <StoragePage sparks={displaySparks} />
              ) : activeId === SHOWCASE_ID ? (
                <ShowcaseView sparks={displaySparks} />
              ) : benchType ? (
                <BenchPage type={benchType} sparks={displaySparks} benchShareImage={settings?.benchShareImage ?? false} />
              ) : isOverview ? (
                <OverviewPage
                  sparks={displaySparks}
                  hideOffline={settings?.autoHideOffline ?? false}
                  hideWorkers={hideWorkers}
                  showFleetEnergy={settings?.showFleetEnergy ?? true}
                  showInferenceActivity={settings?.inferenceActivityEnabled === true}
                  showFleetExceptions={settings?.showFleetExceptions ?? false}
                  alertsEnabled={settings?.alertsEnabled ?? false}
                  serverAlerts={serverAlerts}
                  showOverviewSearch={settings?.showOverviewSearch ?? false}
                  showLlmTokenTotals={settings?.showLlmTokenTotals ?? true}
                  showActivityFeed={settings?.showActivityFeed ?? true}
                  kpis={{
                    decode: settings?.showKpiDecode ?? true,
                    power: settings?.showKpiPower ?? true,
                    memory: settings?.showKpiMemory ?? true,
                    tokens: settings?.showKpiTokens ?? true,
                    temp: settings?.showKpiTemp ?? true,
                  }}
                  showVramBreakdown={settings?.showVramBreakdown ?? true}
                  temperatureUnit={settings?.temperatureUnit ?? "celsius"}
                  onSelectSpark={navigate}
                  onNavigate={navigate}
                />
              ) : displayActive ? (
                <SparkPage
                  spark={displayActive}
                  fleet={displaySparks}
                  showVramBreakdown={settings?.showVramBreakdown ?? true}
                  temperatureUnit={settings?.temperatureUnit ?? "celsius"}
                  benchShareImage={settings?.benchShareImage ?? false}
                  metricsHistory={settings?.metricsHistory ?? false}
                  onEdit={() => setEditId(displayActive.id)}
                  onNavigate={navigate}
                  onAddHarness={() => {
                    setHarnessSparkId(displayActive.id);
                    setShowHarness(true);
                  }}
                />
              ) : !fleetLoaded || staleSpark ? null : (
                <div className="panel mx-auto mt-16 max-w-md p-8 text-center">
                  <div className="mx-auto mb-4 flex h-10 w-10 items-center justify-center rounded-full bg-accent-soft text-accent">
                    <PlusIcon className="h-5 w-5" />
                  </div>
                  <h2 className="text-sm font-semibold text-text-strong">{t("app.emptyTitle")}</h2>
                  <p className="mt-1 text-xs text-muted">{t("app.emptyDescription")}</p>
                  <button type="button" className="btn btn--primary mt-4" onClick={() => setShowAdd(true)}>
                    <PlusIcon className="h-3.5 w-3.5" />
                    {t("app.addSpark")}
                  </button>
                </div>
              )}
            </main>
          </div>
        </div>
      </div>
      <MobileTabBar
        sparks={tabSparks}
        activeId={displayActive?.id ?? activeId}
        onSelect={navigate}
        onAdd={() => setShowAdd(true)}
        onOpenSettings={() => setShowSettings(true)}
        showApiKeys={apiKeysEnabled}
        showTraining={trainingEnabled}
        plugins={pluginPages}
      />
      <InstallPrompt />
      <CommandPalette open={showPalette} onClose={() => setShowPalette(false)} commands={paletteCommands} />
      <HermesUpdateDialog />
      <UpdateAvailableDialog status={updateStatus} open={showUpdate} onClose={closeUpdate} />
      <AddSparkDialog
        open={showAdd}
        onClose={() => setShowAdd(false)}
        onAdded={() => {
          void refreshFromApi();
        }}
        defaultLlmPort={settings?.defaultLlmPort ?? 8888}
      />
      <EditSparkDialog
        open={editId != null}
        sparkId={editId}
        onClose={() => setEditId(null)}
        onSaved={() => {
          void refreshFromApi();
        }}
        onDeleted={(id) => {
          if (activeId === id) {
            const next = displaySparks.find((s) => s.id !== id);
            navigate(next?.id ?? OVERVIEW_ID);
          }
          void refreshFromApi();
        }}
      />
      <SettingsDialog
        open={showSettings}
        section={settingsSection}
        onClose={closeSettings}
        onSaved={handleSettingsSaved}
        serverVersion={serverVersion}
        onOpenHarness={() => {
          closeSettings();
          setHarnessSparkId(displayActive?.id);
          setShowHarness(true);
        }}
      />
      <HarnessWizard
        open={showHarness}
        onClose={() => setShowHarness(false)}
        sparkId={harnessSparkId}
        sparks={displaySparks.map((spark) => ({
          id: spark.id,
          name: spark.name,
          llmPorts: spark.llmPorts?.length ? spark.llmPorts : [spark.llmPort],
        }))}
      />
    </div>
  );
}

function App() {
  const route = useAppRoute();
  useSmoothWheel();
  return (
    <>
      {route.mode === "showcase" && route.showcaseSparkId ? (
        <ShowcasePage sparkId={route.showcaseSparkId} />
      ) : route.mode === "kiosk" ? (
        <KioskPage />
      ) : (
        <DashboardApp />
      )}
      <AccessTokenPrompt />
    </>
  );
}

export default App;
