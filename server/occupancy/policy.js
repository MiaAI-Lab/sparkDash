import dns from "node:dns/promises";
import { assertAllowedTarget } from "../validate.js";
import { fetchPinned } from "./pinnedFetch.js";
import { ACP_HARNESS_IDS, COVERAGE, HARNESS_IDS } from "./catalog.js";
import { normalizeOmpRow, normalizePiRow } from "./piSchema.js";
import { canonicalDestinationUrl } from "./destinationUrl.js";

const ACP = new Set(ACP_HARNESS_IDS);
const ROW_CAP = 500;
// OpenCode's own session ids, which are not UUIDs.
const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9_-]{1,96}$/;
const SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function helperAllowlist(env = process.env) {
  const allowed = new Set(["localhost", "127.0.0.1", "::1"]);
  for (const part of String(env.SPARKDASH_HELPER_HOSTS || "").split(",")) {
    const host = part.trim();
    if (host) allowed.add(host);
  }
  return allowed;
}

export function parseHelperUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw || "").trim());
  } catch {
    throw status(400, "Invalid helper URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw status(400, "Helper URL must be http or https");
  }
  if (parsed.username || parsed.password) {
    throw status(400, "URL userinfo is not allowed");
  }
  if (!parsed.hostname) throw status(400, "Helper URL needs a host");
  if (parsed.pathname === "" || parsed.pathname === "/") parsed.pathname = "/occupancy";
  return parsed;
}

/**
 * Resolve the helper host against the administrator allowlist, then GET it
 * pinned to those addresses. A second DNS lookup cannot move the connection.
 */
export async function fetchHelper(rawUrl, { token = "", allowlist, lookup = dns.lookup, signal, timeoutMs, maxBytes } = {}) {
  const parsed = parseHelperUrl(rawUrl);
  const addresses = await assertAllowedTarget(parsed.hostname, allowlist ?? helperAllowlist(), { lookup });
  if (token && parsed.protocol === "http:" && addresses.some(address =>
    !/^127\./.test(address) && address !== "::1" && !/^::ffff:127\./i.test(address))) {
    throw status(400, "Helper bearer tokens require HTTPS outside loopback");
  }
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetchPinned(parsed, { addresses, headers, signal, timeoutMs, maxBytes });
  let body;
  try {
    body = JSON.parse(response.body);
  } catch {
    throw status(502, "Helper response was not JSON");
  }
  return normalizeOccupancyPayload(body);
}

export function normalizeOccupancyPayload(body) {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      body.schemaVersion !== 1 || typeof body.observedAt !== "number" ||
      !Number.isFinite(body.observedAt) || body.observedAt < 0 ||
      !body.adapters || typeof body.adapters !== "object" || Array.isArray(body.adapters) ||
      !Array.isArray(body.rows)) {
    throw status(502, "Helper response was not a valid occupancy envelope");
  }
  const adapters = {};
  const rawAdapters = body.adapters;
  for (const id of HARNESS_IDS) {
    const item = rawAdapters[id];
    if (!Object.hasOwn(rawAdapters, id)) continue;
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !COVERAGE.includes(item.coverage) || typeof item.stale !== "boolean" ||
        !Number.isInteger(item.rows) || item.rows < 0 ||
        (item.error != null && typeof item.error !== "string")) {
      throw status(502, "Helper response had an invalid occupancy adapter summary");
    }
    adapters[id] = {
      coverage: item.coverage,
      stale: item.stale,
      rows: item.rows,
      // Rows this adapter lost to the shared ROW_CAP budget (0 = all included).
      dropped: 0,
      error: typeof item.error === "string" && item.error ? item.error.slice(0, 200) : null,
    };
  }
  // Fair-share the row budget across adapters instead of filling it in helper
  // order: one row per adapter per pass, so a small adapter's unused share
  // flows to a busy one rather than starving behind it.
  const buckets = new Map();
  for (const raw of body.rows) {
    const harness = raw && typeof raw === "object" ? String(raw.harness || "") : "";
    if (!HARNESS_IDS.includes(harness)) continue;
    const bucket = buckets.get(harness);
    if (bucket) bucket.push(raw);
    else buckets.set(harness, [raw]);
  }
  const order = [];
  for (const id of Object.keys(adapters)) if (buckets.has(id)) order.push(id);
  for (const id of HARNESS_IDS) if (buckets.has(id) && !order.includes(id)) order.push(id);
  const taken = new Map(order.map((id) => [id, 0]));
  const rows = [];
  while (rows.length < ROW_CAP) {
    let advanced = false;
    for (const id of order) {
      if (rows.length >= ROW_CAP) break;
      const bucket = buckets.get(id);
      const index = taken.get(id);
      if (index >= bucket.length) continue;
      taken.set(id, index + 1);
      advanced = true;
      const row = normalizeRow(bucket[index], body.observedAt);
      if (row) rows.push(row);
    }
    if (!advanced) break;
  }
  for (const id of order) {
    const adapter = adapters[id];
    if (adapter) adapter.dropped = buckets.get(id).length - taken.get(id);
  }
  return {
    schemaVersion: 1,
    observedAt: body.observedAt,
    adapters,
    rows,
    truncated: order.some((id) => taken.get(id) < buckets.get(id).length),
  };
}

function normalizeRow(raw, now = Date.now()) {
  if (!raw || typeof raw !== "object") return null;
  const harness = String(raw.harness || "");
  if (!HARNESS_IDS.includes(harness)) return null;
  // Pi and oh-my-pi share the pinned metadata schema. Generic activity and
  // origin fields are discarded rather than trusted, and invalid rows drop.
  if (harness === "pi" || harness === "omp") {
    const row = harness === "omp" ? normalizeOmpRow(raw, now) : normalizePiRow(raw, now);
    if (!row) return null;
    return {
      harness,
      sessionId: row.sessionId,
      title: row.title,
      cwd: row.cwd,
      updatedAt: row.updatedAt,
      activity: "unknown",
      activityProvenance: "none",
      origin: null,
      originProvenance: "none",
      contextUsed: null,
      contextWindow: null,
      contextApprox: false,
      agent: "",
      publisherId: row.publisherId,
      sequence: row.sequence,
      selection: row.selection,
      requestDestination: row.requestDestination,
      destinationEvidence: row.destinationEvidence,
      phase: row.phase,
      requestOpen: row.requestOpen,
      lastDeltaAt: row.lastDeltaAt,
      lastSeenAt: row.lastSeenAt,
    };
  }
  if (harness === "opencode") return normalizeDestinationRow(raw, harness, OPENCODE_SESSION_ID);
  if (harness === "prime") return normalizeDestinationRow(raw, harness, SESSION_UUID);
  const sessionId = String(raw.sessionId || "").trim();
  if (!sessionId || sessionId.length > 200) return null;
  const title = typeof raw.title === "string" ? raw.title.trim().slice(0, 200) : "";
  const cwd = typeof raw.cwd === "string" ? raw.cwd.trim().slice(0, 500) : "";
  const updatedAt = typeof raw.updatedAt === "string" ? raw.updatedAt : "";
  let activity = "unknown";
  let activityProvenance = "none";
  if (!ACP.has(harness) && raw.activityProvenance === "native") {
    if (raw.activity === "generating" || raw.activity === "stalled") {
      activity = raw.activity;
      activityProvenance = "native";
    }
  }
  let origin = null;
  let originProvenance = "none";
  if (
    !ACP.has(harness) &&
    raw.originProvenance === "native" &&
    raw.origin &&
    typeof raw.origin.host === "string" &&
    Number.isInteger(Number(raw.origin.port))
  ) {
    origin = { host: raw.origin.host, port: Number(raw.origin.port) };
    originProvenance = "native";
  }
  const contextUsed = finitePositive(raw.contextUsed);
  const contextWindow = finitePositive(raw.contextWindow);
  return {
    harness,
    sessionId,
    title,
    cwd,
    updatedAt,
    activity,
    activityProvenance,
    origin,
    originProvenance,
    contextUsed,
    contextWindow,
    contextApprox: raw.contextApprox === true,
    agent: typeof raw.agent === "string" ? raw.agent.trim().slice(0, 120) : "",
  };
}

/**
 * A native harness row (Prime, OpenCode) carries its own address, which is
 * what the alias table matches. A generator claim must be the harness's own,
 * and an address that is not absolute makes the row unplaceable rather than
 * guessed at. `sessionIdPattern` is the harness's own session id shape.
 */
function normalizeDestinationRow(raw, harness, sessionIdPattern) {
  const sessionId = String(raw.sessionId || "").trim();
  if (!sessionIdPattern.test(sessionId)) return null;
  const updatedAt = typeof raw.updatedAt === "string" && Number.isFinite(Date.parse(raw.updatedAt))
    ? raw.updatedAt
    : "";
  if (!updatedAt) return null;
  const claimed = raw.activity === "generating" || raw.activity === "idle";
  if (claimed && raw.activityProvenance !== "native") return null;
  const baseUrl = raw.baseUrl == null ? null : canonicalDestinationUrl(raw.baseUrl);
  if (raw.baseUrl != null && !baseUrl) return null;
  const provider = typeof raw.provider === "string" ? raw.provider.trim().slice(0, 200) : "";
  const model = typeof raw.model === "string" ? raw.model.trim().slice(0, 200) : "";
  if (baseUrl && (!provider || !model)) return null;
  return {
    harness,
    sessionId,
    title: "",
    cwd: typeof raw.cwd === "string" ? raw.cwd.trim().slice(0, 200) : "",
    updatedAt,
    activity: claimed ? raw.activity : "unknown",
    activityProvenance: claimed ? "native" : "none",
    origin: null,
    originProvenance: "none",
    contextUsed: null,
    contextWindow: null,
    contextApprox: false,
    agent: typeof raw.agent === "string" ? raw.agent.trim().slice(0, 120) : "",
    baseUrl,
    provider,
    model,
  };
}

function finitePositive(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

function status(code, message) {
  const err = new Error(message);
  err.status = code;
  return err;
}
