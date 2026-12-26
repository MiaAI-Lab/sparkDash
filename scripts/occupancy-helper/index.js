/**
 * One occupancy helper per host. It keeps one ACP bridge per enabled ACP
 * harness and one private adapter each for Hermes, DSH, Pi and oh-my-pi. HTTP handlers
 * only read the cache: concurrent dashboard polls cannot spawn another bridge.
 *
 *   OCCUPANCY_BIND=127.0.0.1 OCCUPANCY_TOKEN="$(openssl rand -hex 32)" \
 *   OCCUPANCY_ADAPTERS=openclaw,opencode,omp,hermes,dsh,pi \
 *   node scripts/occupancy-helper/index.js
 */
import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { HARNESSES } from "../../server/occupancy/catalog.js";
import { argvFromEnv, createAcpBridge, defaultOpenProcess } from "./acpBridge.js";
import { loadDsh } from "./dshAdapter.js";
import { loadHermes } from "./hermesAdapter.js";
import { loadOmp } from "./ompAdapter.js";
import { loadPi } from "./piAdapter.js";
import { loadOpenCode, OPENCODE_POLL_MS } from "./opencodeAdapter.js";
import { loadPrime, PRIME_POLL_MS } from "./primeAdapter.js";

const SCHEMA_VERSION = 1;
const REFRESH_MS = 10_000;

export function createOccupancyHelper(opts = {}) {
  const env = opts.env || process.env;
  const adapters = selectedAdapters(opts.adapters || env.OCCUPANCY_ADAPTERS);
  const token = opts.token ?? env.OCCUPANCY_TOKEN ?? "";
  const host = opts.host ?? env.OCCUPANCY_BIND ?? "127.0.0.1";
  const port = Number(opts.port ?? env.OCCUPANCY_PORT ?? 8790);
  const refreshMs = Number(opts.refreshMs ?? env.OCCUPANCY_REFRESH_MS ?? REFRESH_MS);
  const slots = new Map();
  const piSeen = new Map();
  const ompSeen = new Map();
  const openCodeState = {};
  const primeState = {};
  let timer = null;
  let server = null;

  for (const id of adapters) {
    slots.set(id, createSlot(id, opts, env, piSeen, ompSeen, openCodeState, primeState));
  }

  function payload(now = Date.now()) {
    const rows = [];
    const summary = {};
    for (const [id, slot] of slots) {
      const cache = slot.current();
      summary[id] = {
        coverage: cache.coverage,
        stale: Boolean(cache.stale),
        rows: cache.rows.length,
        error: cache.error,
      };
      for (const row of cache.rows) rows.push(row);
    }
    return { schemaVersion: SCHEMA_VERSION, observedAt: now, adapters: summary, rows };
  }

  async function refresh() {
    await Promise.all([...slots.values()].map((slot) => slot.refresh()));
    return payload();
  }

  function start() {
    assertBind(host, token);
    if (timer) return listen();
    const wait = Math.min(120_000, Math.max(2_000, refreshMs || REFRESH_MS));
    timer = setInterval(() => {
      void refresh();
    }, wait);
    timer.unref?.();
    void refresh();
    return listen();
  }

  function listen() {
    if (server) return Promise.resolve(server);
    server = http.createServer((req, res) => {
      void onRequest(req, res);
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => resolve(server));
    });
  }

  async function onRequest(req, res) {
    res.setHeader("cache-control", "no-store");
    res.setHeader("content-type", "application/json");
    const pathname = urlPath(req);
    if (req.method !== "GET" || (pathname !== "/occupancy" && pathname !== "/health")) {
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    if (!authorized(req, token)) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    const body = pathname === "/health" ? healthBody(payload()) : payload();
    res.statusCode = 200;
    res.end(JSON.stringify(body));
  }

  async function close() {
    for (const slot of slots.values()) slot.stop();
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    const current = server;
    server = null;
    if (!current) return;
    await new Promise((resolve, reject) => current.close((err) => (err ? reject(err) : resolve())));
  }

  return {
    start,
    close,
    refresh,
    payload,
    onRequest,
    host,
    port,
    adapters: [...slots.keys()],
    spawnCounts: () => Object.fromEntries([...slots].map(([id, slot]) => [id, slot.spawns?.() || 0])),
  };
}

function createSlot(id, opts, env, piSeen, ompSeen, openCodeState, primeState) {
  const spec = HARNESSES.find((item) => item.id === id);
  if (spec?.transport === "acp") {
    const command = opts.commands?.[id] ?? env[spec.commandEnv] ?? spec.defaultCommand;
    let spawns = 0;
    const bridge = createAcpBridge({
      harness: id,
      argv: argvFromEnv(command),
      openProcess: (argv) => {
        spawns += 1;
        if (opts.openProcess) return opts.openProcess(id, argv);
        return defaultOpenProcess(argv);
      },
    });
    return {
      current: () => bridge.current(),
      refresh: () => bridge.refresh(),
      stop: () => bridge.stop(),
      spawns: () => spawns,
    };
  }
  let cache = { coverage: "unavailable", stale: false, error: null, observedAt: null, rows: [] };
  let generation = 0;
  let inflight = null;
  let controller = null;
  // Opening a store or spawning a CLI process is not free, so OpenCode and Prime
  // keep their own slower cadences even when the helper refreshes faster.
  const minIntervalMs = id === "opencode"
    ? Number(opts.openCodePollMs ?? OPENCODE_POLL_MS) || 0
    : id === "prime"
    ? Number(opts.primePollMs ?? PRIME_POLL_MS) || 0
    : 0;
  let lastStart = 0;
  return {
    current: () => cache,
    refresh() {
      if (inflight) return inflight;
      const now = Date.now();
      if (minIntervalMs > 0 && lastStart > 0 && now - lastStart < minIntervalMs) return Promise.resolve(cache);
      lastStart = now;
      controller = new AbortController();
      inflight = run(controller.signal).finally(() => { inflight = null; });
      return inflight;
    },
    stop() {
      generation += 1;
      controller?.abort();
      cache = { coverage: "unavailable", stale: false, error: null, observedAt: null, rows: [] };
    },
    spawns: () => 0,
  };
  async function run(signal) {
    const gen = generation;
    const result = id === "pi"
      ? await loadPi({
          stateDir: opts.piStateDir ?? env.OCCUPANCY_PI_STATE_DIR,
          now: opts.now,
          filesystem: opts.filesystem,
          seen: piSeen,
        })
      : id === "omp"
      ? await loadOmp({
          stateDir: opts.ompStateDir ?? env.OCCUPANCY_OMP_STATE_DIR,
          now: opts.now,
          filesystem: opts.filesystem,
          seen: ompSeen,
        })
      : id === "opencode"
      ? await loadOpenCode({
          store: opts.openCodeStore ?? env.OCCUPANCY_OPENCODE_STORE,
          configPath: opts.openCodeConfig ?? env.OCCUPANCY_OPENCODE_CONFIG,
          state: openCodeState,
          stat: opts.openCodeStat,
          statConfig: opts.openCodeStatConfig,
          readConfig: opts.openCodeReadConfig,
          read: opts.openCodeRead,
          now: opts.now,
        })
      : id === "prime"
      ? await loadPrime({
          bin: opts.primeBin ?? env.OCCUPANCY_PRIME_BIN,
          socket: opts.primeSocket ?? env.OCCUPANCY_PRIME_SOCKET,
          modelsPath: opts.primeModelsPath ?? env.OCCUPANCY_PRIME_MODELS,
          run: opts.primeRun,
          stat: opts.primeStat,
          statModels: opts.primeStatModels,
          readModels: opts.primeReadModels,
          state: primeState,
          signal,
        })
      : id === "hermes"
      ? await loadHermes({ signal, stateDir: opts.hermesStateDir ?? env.HERMES_STATE_DIR, readFile: opts.readFile, readDb: opts.readDb })
      : await loadDsh({
          webUrl: opts.dshWebUrl ?? env.DSH_WEB_URL,
          profileDir: opts.dshProfileDir ?? env.DSH_PROFILE_DIR,
          token: opts.dshWebToken ?? env.DSH_WEB_TOKEN,
          fetchFn: opts.fetchFn,
          readProfiles: opts.readProfiles,
          signal,
          timeoutMs: opts.dshTimeoutMs,
        });
    if (gen !== generation) return;
    if (result.coverage === "unavailable" && cache.rows.length > 0 && result.idle !== true) {
      cache = { ...cache, stale: true, coverage: "partial", error: result.error };
      return;
    }
    cache = {
      coverage: result.coverage,
      stale: false,
      error: result.error,
      observedAt: Date.now(),
      rows: result.rows,
    };
  }
}

function selectedAdapters(value) {
  const wanted = String(value || "openclaw,opencode,omp,hermes,dsh,pi")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const known = new Set(HARNESSES.map((item) => item.id));
  return [...new Set(wanted.filter((id) => known.has(id)))];
}

function assertBind(host, token) {
  if (host === "0.0.0.0" || host === "::" || host === "") {
    throw new Error("Refusing to bind all interfaces. Set OCCUPANCY_BIND to a loopback or tailnet address.");
  }
  const loopback = host === "127.0.0.1" || host === "::1" || host === "localhost";
  if (!loopback && !token) {
    throw new Error("Refusing a reachable bind without OCCUPANCY_TOKEN.");
  }
}

function authorized(req, token) {
  if (!token) return true;
  const header = String(req.headers.authorization || "");
  const got = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  const left = Buffer.from(got);
  const right = Buffer.from(String(token));
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function healthBody(body) {
  return {
    ok: true,
    schemaVersion: body.schemaVersion,
    observedAt: body.observedAt,
    adapters: body.adapters,
  };
}

function urlPath(req) {
  try {
    return new URL(req.url || "/", "http://127.0.0.1").pathname;
  } catch {
    return "/";
  }
}

/** True when this file is the entrypoint, including when started through a symlink. */
export function isMainModule(argv1, moduleUrl) {
  if (!argv1) return false;
  try {
    return fileURLToPath(moduleUrl) === realpathSync(path.resolve(argv1));
  } catch {
    return false;
  }
}

const isMain = isMainModule(process.argv[1], import.meta.url);

if (isMain) {
  const helper = createOccupancyHelper();
  await helper.start();
  console.error(`Occupancy helper on http://${helper.host}:${helper.port}/occupancy (${helper.adapters.join(", ")})`);
}
