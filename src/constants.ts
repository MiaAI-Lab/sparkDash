/** Reserved tab id for the cross-Spark overview (not a real Spark). */
export const OVERVIEW_ID = "__overview__";
/** Reserved ids for the dedicated fleet pages. */
export const TOKENS_ID = "__tokens__";
export const ENERGY_ID = "__energy__";
export const TEMPS_ID = "__temps__";
export const ACTIVITY_ID = "__activity__";
/** Storage Manager: what fills a Spark's disk, Docker images, and deleting them. */
export const STORAGE_ID = "__storage__";
export const SHOWCASE_ID = "__showcase__";
/** Cost compare page: fleet token usage priced as a hosted API model. */
export const COST_ID = "__cost__";
/** Kiosk wall display: rendered outside the dashboard shell (useAppRoute), so the app never navigates to it in place. */
export const KIOSK_ID = "__kiosk__";
/** Opt-in API Keys page (Settings → API Keys); only reachable while that setting is on. */
export const API_KEYS_ID = "__apikeys__";
/** Read-only JSON training progress; present only when the server capability is enabled. */
export const TRAINING_ID = "__training__:json";
/** Plugin pages: this prefix + the plugin name; only running plugins with a page have one. */
export const PLUGIN_PREFIX = "__plugin__:";
/** Benchmark pages: the active id is this prefix + the benchmark type (decode, tool-eval, …). */
export const BENCH_PREFIX = "__bench__:";
/** LLM Servers: the list page, and a detail page per Spark via this prefix. */
export const LLM_SERVERS_ID = "__llm__";
export const LLM_PREFIX = "__llm__:";

/** Detail-page id for one Spark's LLM server. */
export function llmServerId(sparkId: string): string {
  return `${LLM_PREFIX}${sparkId}`;
}

/** The Spark id behind an LLM detail-page id, or null. */
export function llmServerIdOf(id: string | null | undefined): string | null {
  return id && id.startsWith(LLM_PREFIX) ? id.slice(LLM_PREFIX.length) : null;
}

const FIXED_PATHS: Record<string, string> = {
  [OVERVIEW_ID]: "/",
  [TOKENS_ID]: "/tokens",
  [ENERGY_ID]: "/energy",
  [TEMPS_ID]: "/temps",
  [ACTIVITY_ID]: "/activity",
  [STORAGE_ID]: "/storage",
  [SHOWCASE_ID]: "/showcase",
  [COST_ID]: "/cost",
  [KIOSK_ID]: "/kiosk",
  [API_KEYS_ID]: "/api-keys",
  [LLM_SERVERS_ID]: "/llm",
  [TRAINING_ID]: "/training",
};

export function benchId(type: string): string {
  return `${BENCH_PREFIX}${type}`;
}

/** Benchmark type when `id` is a benchmark page id, otherwise null. */
export function benchTypeOf(id: string | null | undefined): string | null {
  return id && id.startsWith(BENCH_PREFIX) ? id.slice(BENCH_PREFIX.length) : null;
}

export function pluginId(name: string): string {
  return `${PLUGIN_PREFIX}${name}`;
}

/** Plugin name when `id` is a plugin page id, otherwise null. */
export function pluginNameOf(id: string | null | undefined): string | null {
  return id && id.startsWith(PLUGIN_PREFIX) ? id.slice(PLUGIN_PREFIX.length) : null;
}

/** True for every id that is a page rather than a Spark. */
export function isPageId(id: string | null | undefined): boolean {
  return (
    Boolean(id) &&
    (id! in FIXED_PATHS || id!.startsWith(BENCH_PREFIX) || id!.startsWith(LLM_PREFIX) || id!.startsWith(PLUGIN_PREFIX))
  );
}

/** URL path for an active id (a Spark id gets its detail page; null is the overview). */
export function idToPath(id: string | null): string {
  if (!id) return "/";
  if (id in FIXED_PATHS) return FIXED_PATHS[id];
  const llmSpark = llmServerIdOf(id);
  if (llmSpark) return `/llm/${encodeURIComponent(llmSpark)}`;
  const bench = benchTypeOf(id);
  if (bench) return `/bench/${encodeURIComponent(bench)}`;
  const plugin = pluginNameOf(id);
  if (plugin) return `/plugins/${encodeURIComponent(plugin)}`;
  return `/spark/${encodeURIComponent(id)}`;
}

/** Active id for a URL path, or null when the path is not an app page (e.g. /showcase/...). */
export function pathToId(pathname: string): string | null {
  if (pathname.startsWith("/showcase/")) return null;
  const llm = pathname.match(/^\/llm\/([^/]+)\/?$/);
  if (llm) return llmServerId(decodeURIComponent(llm[1]));
  for (const [id, p] of Object.entries(FIXED_PATHS)) {
    if (p !== "/" && (pathname === p || pathname === `${p}/`)) return id;
  }
  const bench = pathname.match(/^\/bench\/([a-z0-9-]+)\/?$/);
  if (bench) return benchId(bench[1]);
  const plugin = pathname.match(/^\/plugins\/([a-z0-9-]+)\/?$/);
  if (plugin) return pluginId(plugin[1]);
  const spark = pathname.match(/^\/spark\/([^/]+)/);
  if (spark) return decodeURIComponent(spark[1]);
  return OVERVIEW_ID;
}

/** Active id for the URL the page was opened on, read synchronously so a deep link never paints Overview first. */
export function initialActiveId(): string {
  try {
    const path = window.location.pathname;
    if (typeof path !== "string") return OVERVIEW_ID;
    return pathToId(path) ?? OVERVIEW_ID;
  } catch {
    return OVERVIEW_ID;
  }
}

/**
 * True when `activeId` names a Spark that is not in the fleet any more, so the URL should be
 * replaced with the Overview. Pages and the Overview are always valid, and nothing is judged
 * before the first fleet list has arrived (`loaded`).
 */
export function isStaleSparkId(
  activeId: string | null | undefined,
  sparkIds: readonly string[],
  loaded: boolean
): boolean {
  if (!loaded || !activeId || activeId === OVERVIEW_ID || isPageId(activeId)) return false;
  return !sparkIds.includes(activeId);
}
