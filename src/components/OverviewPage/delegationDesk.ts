import type {
  DeskModelActivity,
  DeskModelUse,
  DelegationDeskStatus,
  DeskOverride,
  DeskQuotaWindow,
  DeskRoute,
  DeskSignal,
  DeskTrialArm,
  DeskTrialVerdict,
  DeskTrialVerdictResult,
} from "../../api/types";

/** How long a budget override lasts at the desk before it expires. */
export const OVERRIDE_HOURS = 4;
/** The desk treats a cloud route as full below this percent left on any window. */
export const QUOTA_CUTOFF = 10;
/** Minimum tasks per arm before a c8 trial arm is large enough to judge. */
export const TRIAL_MIN_PER_ARM = 5;

export const plural = (n: number, one: string, many = `${one}s`) => (n === 1 ? one : many);

const finite = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

/** "3h 05m", "2d 4h", "12m"; "now" once it has passed. */
export function timeLeft(seconds: number): string {
  if (seconds <= 0) return "now";
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.floor((seconds % 3_600) / 60);
  if (d) return `${d}d ${h}h`;
  if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${Math.max(m, 1)}m`;
}

export function ago(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(seconds)) return "age unknown";
  if (seconds < 60) return `${Math.round(seconds)} s ago`;
  return `${Math.round(seconds / 60)} min ago`;
}

/** The model id without its endpoint prefix: "qualitycorp-oq/DeepSeek-V4" → "DeepSeek-V4". */
export function shortModel(model: string): string {
  const slash = model.lastIndexOf("/");
  return slash >= 0 ? model.slice(slash + 1) : model;
}

/** Local routes report sparkDash saturation; everything else is judged on quota. */
/**
 * Local means a machine sparkDash measures. A route the desk reads saturation for but
 * maps to no unit (a hosted subscription such as OpenCode Go, or Terra) is cloud.
 * An older desk sends no `unit` field at all, and its saturation routes stay local.
 */
export function isLocal(route: DeskRoute): boolean {
  return route.signal?.kind === "saturation" && route.signal.unit !== null;
}

/** Providers whose routes draw on one shared allowance and share a column. */
const SHARED_ALLOWANCE = new Set(["Codex", "Claude", "Antigravity"]);

export interface Allowance {
  key: string;
  /** The column title: the provider for a shared allowance, else the route's own name. */
  title: string;
  sub: string;
  routes: DeskRoute[];
  /** The route whose quota reading speaks for the whole allowance. */
  quotaRoute: DeskRoute;
}

const hasQuota = (route: DeskRoute) =>
  route.signal?.kind === "quota" || Object.values(route.signals ?? {}).some((s) => s?.kind === "quota");

/** Cloud routes grouped by what runs out together, in the desk's route order. */
export function allowances(routes: DeskRoute[]): Allowance[] {
  const groups: Allowance[] = [];
  for (const route of routes) {
    const shared = SHARED_ALLOWANCE.has(route.provider);
    const key = shared ? `provider:${route.provider}` : `route:${route.key}`;
    const group = groups.find((g) => g.key === key);
    if (group) {
      group.routes.push(route);
      if (!hasQuota(group.quotaRoute) && hasQuota(route)) group.quotaRoute = route;
      continue;
    }
    groups.push({ key, title: "", sub: "", routes: [route], quotaRoute: route });
  }
  for (const group of groups) {
    if (group.key.startsWith("provider:")) {
      // Named for the allowance, so a status tag never squeezes a long model name.
      group.title = group.routes[0].provider;
      group.sub = group.routes.map((r) => cloudHeading(r).title).join(" + ");
    } else {
      const heading = cloudHeading(group.routes[0]);
      group.title = heading.title;
      group.sub = heading.sub;
    }
  }
  // Shared allowances first; a lone route without one fills the last row.
  return [...groups.filter((g) => g.key.startsWith("provider:")), ...groups.filter((g) => !g.key.startsWith("provider:"))];
}

/** Display name: a local route is named after its sparkDash unit, a cloud route after its model. */
export function routeName(route: DeskRoute, unitNames: Record<string, string> = {}): string {
  const unit = route.signal?.unit;
  if (isLocal(route) && unit) return unitNames[unit] ?? unit;
  return isLocal(route) ? route.key : route.model;
}

/** A roster name like "DeepSeek V4.1, QualityCorp": the model is before the comma, the machine after it. */
function splitLocalName(name: string): { title: string; sub: string } | null {
  const parts = name.split(",");
  if (parts.length !== 2) return null;
  const model = parts[0].trim();
  const machine = parts[1].trim();
  return model && machine ? { title: machine, sub: model } : null;
}

/**
 * A local column's heading: the desk's roster name split into the machine and
 * model parts. An older desk omits the name, so fall back to the unit name and
 * the dispatch model id as before.
 */
export function localHeading(route: DeskRoute, unitNames: Record<string, string> = {}): { title: string; sub: string } {
  const name = typeof route.name === "string" ? route.name.trim() : "";
  return splitLocalName(name) ?? { title: routeName(route, unitNames), sub: shortModel(route.model) };
}

/**
 * A cloud column's heading: the desk's roster name. An older desk omits it, so
 * fall back to the model id as before. The subtitle stays the provider.
 */
export function cloudHeading(route: DeskRoute): { title: string; sub: string } {
  const name = typeof route.name === "string" ? route.name.trim() : "";
  // "DeepSeek V4.1, OpenCode Go" is a model on a named service, like a local machine.
  return splitLocalName(name) ?? { title: name || route.model, sub: route.provider };
}

export function rosterBudget(route: DeskRoute): number | null {
  return route.roster_budget !== undefined ? route.roster_budget : route.budget;
}

export interface LocalReading {
  state: string;
  age: number | null;
  /** null = the source did not report it. */
  running: number | null;
  waiting: number | null;
  kvPercent: number | null;
  /** The desk has a current sparkDash reading for this unit. */
  confirmed: boolean;
}

function fromDetail(detail: string, pattern: RegExp): number | null {
  const match = pattern.exec(detail);
  return match ? finite(Number(match[1])) : null;
}

/** Read a saturation signal without inventing values: anything unreported stays null. */
export function localReading(signal: DeskSignal | null | undefined): LocalReading {
  const state = signal?.state ?? "no-signal";
  const detail = signal?.detail ?? "";
  const live = state !== "no-signal";
  // A current desk reports the gauges directly. Only an older desk, which has
  // no structured fields at all, keeps them in the detail text. A null gauge
  // stays null: never fall back to a stale number on the other path.
  const waiting = signal?.waiting !== undefined
    ? finite(signal?.waiting)
    : fromDetail(detail, /\bwaiting (\d+(?:\.\d+)?)/) ?? fromDetail(detail, /(\d+(?:\.\d+)?) requests waiting/);
  const kv = signal?.kv_cache !== undefined
    ? finite(signal?.kv_cache)
    : fromDetail(detail, /KV cache (\d+(?:\.\d+)?)/);
  return {
    state,
    age: finite(signal?.age),
    running: live ? finite(signal?.running) : null,
    waiting: live ? waiting : null,
    kvPercent: live && kv != null ? Math.round(kv * 100) : null,
    confirmed: state === "room" || state === "saturated",
  };
}

export type Tone = "free" | "muted" | "warn";

export interface Verdict {
  tone: Tone;
  text: string;
}

/**
 * One line on what the desk will do with the next request for this route.
 * `state` is the route's signal state; `confirmed` is false when no live reading backs it.
 */
export function slotVerdict(load: number, budget: number, reading: { state: string; confirmed: boolean; running: number | null }): Verdict {
  const free = budget - load;
  if (reading.state === "unavailable") return { tone: "muted", text: "Server down · new work skips it" };
  if (budget === 0) return { tone: "muted", text: "Paused · running work continues, new work skips it" };
  if (load > budget) return { tone: "warn", text: `${load - budget} over budget · running work continues` };
  if (reading.state === "saturated") return { tone: "warn", text: "Requests queuing · new work goes to the next route" };
  if (reading.state === "full") return { tone: "warn", text: `Under ${QUOTA_CUTOFF}% quota left · new work goes to the next route` };
  if (!reading.confirmed) {
    return free > 0
      ? { tone: "muted", text: `${free} ${plural(free, "slot")} by budget · no live data to confirm` }
      : { tone: "muted", text: "Budget full · no live data" };
  }
  if (free > 0) return { tone: "free", text: `${free} delegate ${plural(free, "slot")} free` };
  if (reading.running === 0) return { tone: "muted", text: "Budget full · runtime idle" };
  return { tone: "muted", text: "Budget full" };
}

/** A cloud route's verdict: the slot verdict when it has a budget, otherwise only what its quota says. */
export function cloudVerdict(route: DeskRoute, quotaState: string): Verdict | null {
  if (route.budget != null) {
    return slotVerdict(route.load, route.budget, { state: quotaState, confirmed: quotaState !== "no-signal", running: null });
  }
  if (quotaState === "full") return { tone: "warn", text: `Under ${QUOTA_CUTOFF}% left · treated as full` };
  if (quotaState === "no-signal") return { tone: "muted", text: "No quota reading · not checked before dispatch" };
  return null;
}

/** Free delegate slots the desk can confirm, and the local routes it can't. */
export function localCapacity(routes: DeskRoute[], unitNames?: Record<string, string>) {
  let free = 0;
  const unconfirmed: string[] = [];
  for (const route of routes) {
    const reading = localReading(route.signal);
    if (!reading.confirmed) unconfirmed.push(routeName(route, unitNames));
    else if (reading.state === "room" && route.budget != null) free += Math.max(route.budget - route.load, 0);
  }
  return { free, unconfirmed };
}

/** Windows still current at `nowSec`. A window without a reset time is kept as reported. */
function current(windows: DeskQuotaWindow[] | undefined, nowSec: number): DeskQuotaWindow[] {
  return (windows ?? []).filter(
    (w) => finite(w.remaining) != null && (w.resets_at == null || w.resets_at > nowSec)
  );
}

const lowest = (windows: DeskQuotaWindow[]) => Math.min(...windows.map((w) => w.remaining));

export interface HubQuota {
  kind: "hub";
  state: string;
  age: number | null;
  /** The account window with the least left, shown up front. */
  tightest: { account: string; window: DeskQuotaWindow } | null;
  accounts: { account: string; usable: boolean; reason: string | null; windows: DeskQuotaWindow[] }[];
}

export interface HostQuota {
  kind: "hosts";
  state: string;
  /** Youngest reading across hosts. */
  age: number | null;
  windows: DeskQuotaWindow[];
  hostCount: number;
  /** Set when hosts report different quota: each host's lowest window. */
  disagreement: { host: string; lowest: number }[] | null;
}

export type QuotaView = HubQuota | HostQuota | { kind: "none"; state: string };

export function quotaView(route: DeskRoute, nowSec: number): QuotaView {
  const hub = route.signal;
  if (hub?.kind === "quota" && Array.isArray(hub.accounts)) {
    const accounts = hub.accounts.map((a) => ({
      account: a.account, usable: a.usable, reason: a.reason, windows: current(a.windows, nowSec),
    }));
    let tightest: HubQuota["tightest"] = null;
    for (const a of accounts) {
      if (!a.usable) continue;
      for (const w of a.windows) if (!tightest || w.remaining < tightest.window.remaining) tightest = { account: a.account, window: w };
    }
    return { kind: "hub", state: hub.state, age: finite(hub.age), tightest, accounts };
  }
  const perHost = Object.entries(route.signals ?? {})
    .map(([host, signal]) => ({ host, signal, windows: current(signal.windows, nowSec) }));
  const reporting = perHost.filter((h) => h.windows.length > 0);
  if (!reporting.length) {
    // A hub signal with no account list, or no host reading at all.
    return { kind: "none", state: hub?.state ?? "no-signal" };
  }
  const shape = (windows: DeskQuotaWindow[]) =>
    JSON.stringify([...windows].sort((a, b) => a.name.localeCompare(b.name)).map((w) => [w.name, Math.round(w.remaining)]));
  const agree = reporting.every((h) => shape(h.windows) === shape(reporting[0].windows));
  // Each window shows the lowest any host reports for it, so no host's tighter reading is hidden.
  const lowestByName = new Map<string, DeskQuotaWindow>();
  for (const h of reporting) {
    for (const w of h.windows) {
      const seen = lowestByName.get(w.name);
      if (!seen || w.remaining < seen.remaining) lowestByName.set(w.name, w);
    }
  }
  const ages = perHost.map((h) => finite(h.signal.age)).filter((a): a is number => a != null);
  return {
    kind: "hosts",
    state: perHost.some((h) => h.signal.state === "full") ? "full"
      : reporting.some((h) => h.signal.state === "room") ? "room" : reporting[0].signal.state,
    age: ages.length ? Math.min(...ages) : null,
    windows: [...lowestByName.values()],
    hostCount: reporting.length,
    disagreement: agree ? null : reporting.map((h) => ({ host: h.host, lowest: Math.round(lowest(h.windows)) })),
  };
}

export const windowName = (name: string) => (name === "5h" ? "5-hour" : name === "weekly" ? "Weekly" : name);

export function prIsOpen(override: DeskOverride | undefined): boolean {
  return Boolean(override?.pr && (override.pr.state ?? "open") === "open");
}

/** A PR link is only rendered for a plain https URL. */
export function safePrUrl(url: string | undefined): string | null {
  return typeof url === "string" && /^https:\/\/[^\s"<>]+$/.test(url) ? url : null;
}

/** The status with one route's override replaced by the desk's acknowledged answer. */
export function withOverride(
  data: DelegationDeskStatus,
  key: string,
  override: DeskOverride | null
): DelegationDeskStatus {
  const overrides = { ...(data.overrides ?? {}) };
  if (override) overrides[key] = override;
  else delete overrides[key];
  return {
    ...data,
    overrides,
    routes: data.routes.map((route) =>
      route.key === key ? { ...route, budget: override ? override.budget : rosterBudget(route) } : route
    ),
  };
}

/** "claude-fable-5-2" → "Fable 5.2", "gpt-6.1-sol" → "GPT-6.1 Sol", "gemini-4-hydrogen" → "Gemini 4 Hydrogen". */
export function modelName(model: string): string {
  const title = (word: string) => `${word[0].toUpperCase()}${word.slice(1)}`;
  const claude = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(model);
  if (claude) return `${title(claude[1])} ${claude[2]}${claude[3] ? `.${claude[3]}` : ""}`;
  const gpt = /^gpt-(\d[\d.]*)-([a-z]+)$/.exec(model);
  if (gpt) return `GPT-${gpt[1]} ${title(gpt[2])}`;
  const gemini = /^gemini-(\d[\d.]*)-([a-z-]+)$/.exec(model);
  if (gemini) return `Gemini ${gemini[1]} ${gemini[2].split("-").map(title).join(" ")}`;
  return model;
}

/** Which activity source counts a provider's models; none for a provider no source reads. */
const ACTIVITY_SOURCE: Record<string, "hub" | "hosts"> = { Claude: "hub", Codex: "hosts", Antigravity: "hosts" };

function sourceReady(activity: DeskModelActivity, provider: string): { ok: boolean; detail: string } {
  const kind = ACTIVITY_SOURCE[provider];
  const sources = Object.entries(activity.sources ?? {}).filter(([name]) =>
    kind === "hub" ? name === "hub" : name.startsWith("host:"));
  const ok = sources.some(([, s]) => s.state === "ok");
  return { ok, detail: sources.map(([name, s]) => `${name}: ${s.detail}`).join("; ") || "no source reported" };
}

export type RouteActivity =
  | { state: "ok"; use: Omit<DeskModelUse, "provider" | "sources"> }
  | { state: "no-signal"; detail: string };

/** A route's own models summed; null for a provider no activity source reads (local Pi routes). */
export function routeActivity(route: DeskRoute, activity: DeskModelActivity | null | undefined): RouteActivity | null {
  if (!activity || !ACTIVITY_SOURCE[route.provider]) return null;
  const ready = sourceReady(activity, route.provider);
  if (!ready.ok) return { state: "no-signal", detail: ready.detail };
  const use = { running: 0, peak_5m: null as number | null, requests_24h: 0, last_seen: null as number | null };
  for (const model of route.models ?? [route.model]) {
    const entry = activity.models?.[model];
    if (!entry) continue;
    use.running += entry.running ?? 0;
    use.requests_24h += entry.requests_24h ?? 0;
    // Peaks of several ids are not additive in time; the larger is the honest floor.
    if (entry.peak_5m != null) use.peak_5m = Math.max(use.peak_5m ?? 0, entry.peak_5m);
    if (entry.last_seen != null) use.last_seen = Math.max(use.last_seen ?? 0, entry.last_seen);
  }
  return { state: "ok", use };
}

export interface OtherModel extends DeskModelUse {
  model: string;
  name: string;
}

/** Models in use that no route lists, most recently used first. */
export function otherModels(routes: DeskRoute[], activity: DeskModelActivity | null | undefined): OtherModel[] {
  if (!activity) return [];
  const claimed = new Set(routes.flatMap((r) => r.models ?? [r.model]));
  return Object.entries(activity.models ?? {})
    .filter(([model]) => !claimed.has(model))
    .map(([model, entry]) => ({ ...entry, model, name: modelName(model) }))
    .sort((a, b) => (b.running - a.running) || ((b.last_seen ?? 0) - (a.last_seen ?? 0)));
}

/** Sources that are not reading, by name, for the section header. */
export function quietSources(activity: DeskModelActivity | null | undefined): string[] {
  return Object.entries(activity?.sources ?? {})
    .filter(([, s]) => s.state !== "ok")
    .map(([name]) => name.replace(/^host:/, ""));
}

/** Off-route models drawing on one provider's allowance; the rest go to Other models. */
export function allowanceModels(provider: string, others: OtherModel[]): OtherModel[] {
  return SHARED_ALLOWANCE.has(provider) ? others.filter((o) => o.provider === provider) : [];
}

/** Compact label for the outcomes aggregation window, e.g. "14 d" or "24 h". */
export function outcomeWindowLabel(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "";
  if (seconds % 86_400 === 0) return `${seconds / 86_400} d`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} h`;
  if (seconds % 60 === 0) return `${seconds / 60} m`;
  return `${Math.round(seconds)} s`;
}

/** Format a median rework rounds value without trailing ".0", or "—" when unavailable. */
export function formatRounds(rounds: number | null | undefined): string {
  const n = finite(rounds);
  if (n == null) return "—";
  return Number.isInteger(n) ? String(n) : String(Number(n.toFixed(1)));
}

/** Format remaining trial days, e.g. "6.5 days left", "1 day left", "0 days left". */
export function formatDaysLeft(days: number): string {
  const clamped = Math.max(0, Number.isFinite(days) ? days : 0);
  const rounded = Number(clamped.toFixed(1));
  return `${rounded} ${plural(rounded, "day")} left`;
}

/** Tag modifier for a frozen trial verdict. */
export function trialVerdictTone(result: DeskTrialVerdictResult): "good" | "bad" | "warn" {
  if (result === "as good") return "good";
  if (result === "worse") return "bad";
  return "warn";
}

function armSummary(name: string, arm: DeskTrialArm, includeMedian: boolean): string {
  const base = `${name} ${arm.passes}/${arm.tasks} ${plural(arm.passes, "pass", "passes")}`;
  if (!includeMedian || arm.median_rework_rounds == null) return base;
  const med = formatRounds(arm.median_rework_rounds);
  return `${base} (median ${med} ${plural(arm.median_rework_rounds, "round")})`;
}

/** One-line reason derived from a frozen trial verdict's arm counts. */
export function trialVerdictReason(verdict: DeskTrialVerdict): string {
  const { deepseek: ds, ladder: lad, result } = verdict;
  if (result === "inconclusive") {
    return `${armSummary("DeepSeek", ds, false)} vs ${armSummary("Ladder", lad, false)} — fewer than ${TRIAL_MIN_PER_ARM} tasks in an arm.`;
  }
  if (result === "as good") {
    return `${armSummary("DeepSeek", ds, true)} matched or beat ${armSummary("Ladder", lad, true)}.`;
  }
  const dsRate = ds.pass_rate ?? 0;
  const ladRate = lad.pass_rate ?? 0;
  const why = dsRate < ladRate ? "lower pass rate" : "higher rework rounds";
  return `${armSummary("DeepSeek", ds, true)} vs ${armSummary("Ladder", lad, true)} — ${why}; c8 stays on the ladder.`;
}
