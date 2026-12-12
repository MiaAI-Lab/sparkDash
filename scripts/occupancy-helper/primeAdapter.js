/**
 * Native Prime Agent sessions for the occupancy helper.
 *
 * Prime's own CLI is the source: `prime-agent list --json` asks the running
 * daemon for the sessions it hosts and reports `isStreaming` and liveness. The
 * helper never starts a daemon (a missing socket is reported, not created),
 * never uses a shell, and copies metadata only.
 *
 * `isSessionActive` means "a turn is in flight", so it never decides whether a
 * row exists: the plain listing (which excludes saved sessions) does.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { adapterEnv } from './adapterEnv.js';
import { canonicalDestinationUrl } from '../../server/occupancy/destinationUrl.js';

/** Prime polls slower than Pi: the CLI is a fresh process every time. */
export const PRIME_POLL_MS = 5_000;
export const PRIME_TIMEOUT_MS = 3_000;
export const PRIME_KILL_GRACE_MS = 1_000;
export const PRIME_MAX_STDOUT = 4 * 1024 * 1024;
/** Coverage may not flap on a single hiccup, so a run of failures is tolerated. */
export const PRIME_UNAVAILABLE_AFTER = 3;
/** Prime's own model configuration is far smaller than this; anything larger is refused. */
export const PRIME_MODELS_MAX_BYTES = 64 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FOLDER_MAX = 200;

const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isoTime = (value) => {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? value : null;
};

/** The row's folder field is the last path segment, never the path. */
export function folderName(cwd) {
  if (typeof cwd !== 'string') return '';
  const trimmed = cwd.replace(/[\\/]+$/, '');
  const name = trimmed.split(/[\\/]/).pop() || '';
  return name.slice(0, FOLDER_MAX);
}

/**
 * Keep only what the dashboard may see. Every other field of Prime's listing —
 * `firstMessage`, `sessionName`, `sessionFile`, `usage`, worker ids, absolute
 * paths — is dropped here by construction, not filtered out later.
 */
export function mapPrimeSession(session) {
  if (!object(session)) return null;
  const sessionId = session.sessionId;
  if (typeof sessionId !== 'string' || !UUID.test(sessionId)) return null;
  // A session the daemon hosts has a worker state; a saved-only session does not.
  if (!text(session.workerState, 40)) return null;
  if (typeof session.isStreaming !== 'boolean') return null;
  const lastActivityAt = isoTime(session.lastActivityAt);
  if (!lastActivityAt) return null;
  const model = session.model;
  if (!object(model) || !text(model.provider, 200) || !text(model.id, 200)) return null;
  return {
    harness: 'prime',
    sessionId,
    title: '',
    cwd: folderName(session.cwd),
    updatedAt: lastActivityAt,
    // Prime reports the turn state itself; that is the only generator claim here.
    activity: session.isStreaming ? 'generating' : 'idle',
    activityProvenance: 'native',
    agent: `${model.provider}/${model.id}`,
    provider: model.provider,
    model: model.id,
  };
}

function listingRows(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { error: 'Prime listing is malformed' };
  }
  if (!object(parsed) || !Array.isArray(parsed.sessions)) return { error: 'Prime listing is malformed' };
  const rows = [];
  for (const session of parsed.sessions) {
    const row = mapPrimeSession(session);
    // A session Prime lists in a shape we do not know is skipped, never guessed at.
    if (row) rows.push(row);
  }
  return { rows };
}

/**
 * Prime keeps no address in its session listing: the provider's base URL lives
 * in its own `models.json`. Read it read-only, one parse per `(mtime, size)`,
 * keep only the addresses, and never fall back to `auth.json`.
 */
export function readProviderBaseUrls({ file, stat = fs.statSync, readFile = (target) => fs.readFileSync(target, 'utf8'), cache = {} } = {}) {
  const miss = (error) => ({ map: null, error });
  if (!text(file, 4096) || !path.isAbsolute(file)) return miss('Prime model configuration is not configured');
  let info;
  try {
    info = stat(file);
  } catch {
    return miss('Prime model configuration is missing');
  }
  if (!Number.isFinite(info?.mtimeMs) || !Number.isFinite(info?.size)) return miss('Prime model configuration is unreadable');
  if (info.size > PRIME_MODELS_MAX_BYTES) return miss('Prime model configuration is too large');
  const key = `${info.mtimeMs}:${info.size}`;
  if (cache.key === key && cache.map) return { map: cache.map, error: null };
  let parsed;
  try {
    parsed = JSON.parse(readFile(file));
  } catch {
    return miss('Prime model configuration is unreadable');
  }
  if (!object(parsed) || !object(parsed.providers)) return miss('Prime model configuration is malformed');
  const map = new Map();
  for (const [name, provider] of Object.entries(parsed.providers)) {
    // Only the address is kept; the rest of the provider, keys included, is dropped here.
    const baseUrl = object(provider) ? canonicalDestinationUrl(provider.baseUrl) : null;
    if (baseUrl) map.set(name, baseUrl);
  }
  cache.key = key;
  cache.map = map;
  return { map, error: null };
}

/**
 * Prime's own default binary, resolved for whoever runs the helper: the caller's
 * home bin directory (which is what `prime-agent` installs into), else the bare
 * name so PATH decides. No host path is hard-coded here.
 */
export function defaultPrimeBin(env = process.env) {
  const home = typeof env.HOME === 'string' && env.HOME.length > 0 ? env.HOME : os.homedir();
  if (typeof home !== 'string' || !path.isAbsolute(home)) return 'prime-agent';
  return path.join(home, '.local', 'bin', 'prime-agent');
}

/** The default location of Prime's configuration, before any environment override. */
export function defaultModelsPath(env = process.env) {
  const dir = env.PRIME_AGENT_CODING_AGENT_DIR || path.join(os.homedir(), '.prime', 'agent');
  return path.join(dir, 'models.json');
}

/**
 * One `execFile`, no shell, with a hard timeout and a byte cap. The stop signal
 * goes to this child only, so the daemon and its workers are never touched. An
 * abort signal (the helper closing) kills the child the same way a timeout does,
 * so `close()` never waits out a poll that is already discarded.
 */
export function runPrimeCli(file, args, { timeoutMs = PRIME_TIMEOUT_MS, killGraceMs = PRIME_KILL_GRACE_MS, maxBytes = PRIME_MAX_STDOUT, env, signal } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let aborted = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    let timer;
    let killTimer;
    let child;
    const killChild = () => {
      try { child?.kill('SIGTERM'); } catch { /* the child is already gone */ }
      killTimer = setTimeout(() => { try { child?.kill('SIGKILL'); } catch { /* ditto */ } }, killGraceMs);
    };
    const stop = () => {
      timedOut = true;
      killChild();
    };
    const onAbort = () => {
      aborted = true;
      killChild();
    };
    if (signal?.aborted) {
      finish({ kind: 'aborted' });
      return;
    }
    try {
      child = execFile(file, args, {
        encoding: 'utf8',
        maxBuffer: maxBytes,
        timeout: 0,
        shell: false,
        windowsHide: true,
        env: env || adapterEnv(),
      }, (error, stdout, stderr) => {
        if (aborted) return finish({ kind: 'aborted' });
        if (timedOut) return finish({ kind: 'timeout' });
        if (!error) return finish({ kind: 'ok', stdout: String(stdout || '') });
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' || error.code === 'ERR_OUT_OF_RANGE') {
          return finish({ kind: 'truncated' });
        }
        if (error.code === 'ENOENT' || error.code === 'EACCES') return finish({ kind: 'missing' });
        // stderr is never read: an error stream may carry session content.
        void stderr;
        return finish({ kind: 'exit' });
      });
    } catch {
      return finish({ kind: 'missing' });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    timer = setTimeout(stop, timeoutMs);
  });
}

/** A daemon socket must exist and be a socket before the CLI is allowed to run. */
function socketPresent(socket, stat) {
  try {
    const info = stat(socket);
    const isSocket = typeof info.isSocket === 'function' ? info.isSocket() : info.isSocket === true;
    return Boolean(isSocket);
  } catch {
    return false;
  }
}

const KINDS = {
  timeout: 'Prime CLI timed out',
  truncated: 'Prime CLI output exceeded the cap',
  missing: 'Prime CLI is missing',
  exit: 'Prime CLI exited non-zero',
};

/**
 * A failed poll: the first two keep the last good rows as stale (so one hiccup
 * does not blank the card), the third and beyond report unavailable with none.
 */
function degrade(kind, state) {
  const failures = (state.failures || 0) + 1;
  state.failures = failures;
  const kept = failures < PRIME_UNAVAILABLE_AFTER && Array.isArray(state.rows) ? state.rows : null;
  if (kept && kept.length > 0) {
    return { coverage: 'partial', stale: true, error: kind, rows: kept, failures };
  }
  return { coverage: 'unavailable', stale: false, error: kind, rows: [], failures };
}

/**
 * An absent daemon socket is a definite idle state, not a failed poll: Stanley
 * runs Prime's daemon only while Prime is used, so the stopped daemon must
 * never keep last session's rows for a few refreshes.
 */
function daemonStopped(state) {
  state.failures = 0;
  state.rows = [];
  // `idle` tells the helper this empty answer is the current truth, so it must
  // not be re-flagged as a stale partial read of the previous refresh.
  return { coverage: 'unavailable', stale: false, error: 'Prime daemon is not running', rows: [], failures: 0, idle: true };
}

/**
 * Read the daemon-hosted sessions. `state` carries the consecutive-failure count
 * across polls so coverage does not flap, and the last good rows while it does.
 */
export async function loadPrime({
  bin = process.env.OCCUPANCY_PRIME_BIN || defaultPrimeBin(),
  socket = process.env.OCCUPANCY_PRIME_SOCKET || '',
  modelsPath = process.env.OCCUPANCY_PRIME_MODELS || defaultModelsPath(),
  stat = fs.lstatSync,
  statModels = fs.statSync,
  readModels = (target) => fs.readFileSync(target, 'utf8'),
  run = runPrimeCli,
  state = {},
  signal,
} = {}) {
  if (signal?.aborted) {
    // The helper is closing: report nothing and do not count a failure.
    return { coverage: 'unavailable', stale: false, error: null, rows: [], failures: state.failures || 0 };
  }
  if (!text(socket, 1024) || !path.isAbsolute(socket)) {
    return degrade('Prime daemon socket is not configured', state);
  }
  if (!socketPresent(socket, stat)) {
    // No daemon: report it and never exec, so the helper cannot start one.
    return daemonStopped(state);
  }
  const result = await run(bin, ['list', '--json', '--daemon-socket', socket], { signal });
  if (result.kind === 'aborted') {
    // The helper was closed mid-poll: this result is discarded, not a failed one.
    return { coverage: 'unavailable', stale: false, error: null, rows: [], failures: state.failures || 0 };
  }
  if (result.kind !== 'ok') {
    return degrade(KINDS[result.kind] || 'Prime CLI failed', state);
  }
  const { rows, error } = listingRows(result.stdout);
  if (error) {
    return degrade(error, state);
  }
  // An unreadable configuration is not a failed poll: rows are still reported,
  // and a row whose provider has no address stays unplaced on every card.
  const { map } = readProviderBaseUrls({
    file: modelsPath,
    stat: statModels,
    readFile: readModels,
    cache: (state.models ??= {}),
  });
  for (const row of rows) row.baseUrl = map?.get(row.provider) ?? null;
  state.failures = 0;
  state.rows = rows;
  return { coverage: 'supported', stale: false, error: null, rows, failures: 0 };
}
