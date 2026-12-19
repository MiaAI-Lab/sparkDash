/**
 * Native OpenCode sessions for the occupancy helper.
 *
 * OpenCode's own SQLite store is the source. The ACP `session/list` path cannot
 * be used for placement: it carries no provider or model, so a row could never
 * be matched to a Spark card. This reader opens the store read-only, selects
 * one fixed list of columns from `session_v2`, and publishes folder name,
 * provider, model and timestamps only — never a prompt, a message, a part, a
 * summary or a token count from a message.
 *
 * The provider's address comes from OpenCode's own configuration, so the
 * dashboard's declared destination aliases decide the card. Keys in that
 * configuration are dropped at the parse boundary.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalDestinationUrl } from '../../server/occupancy/destinationUrl.js';

export const OPENCODE_FRESH_MS = 12 * 3600_000;
/** One store read per 10 s, whatever the helper's own refresh cadence is. */
export const OPENCODE_POLL_MS = 10_000;
export const OPENCODE_ROW_CAP = 200;
export const OPENCODE_STORE_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const OPENCODE_CONFIG_MAX_BYTES = 4 * 1024 * 1024;
const FOLDER_MAX = 200;
const MODEL_MAX = 200;

const text = (value, max) => typeof value === 'string' && value.length > 0 && value.length <= max
  && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

/** The row's folder field is the last path segment, never the path. */
export function folderName(directory) {
  if (typeof directory !== 'string') return '';
  const trimmed = directory.replace(/[\\/]+$/, '');
  const name = trimmed.split(/[\\/]/).pop() || '';
  return name.slice(0, FOLDER_MAX);
}

/** `{"id":"dgx-spark/latest","providerID":"omniroute"}` -> provider and model. */
export function parseModelColumn(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) return null;
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const provider = typeof parsed.providerID === 'string' ? parsed.providerID.trim() : '';
  const model = typeof parsed.id === 'string' ? parsed.id.trim() : '';
  if (!text(provider, MODEL_MAX) || !text(model, MODEL_MAX)) return null;
  return { provider, model };
}

/**
 * Keep only what the dashboard may see. Every other column of the store —
 * message ids, summaries, diffs, token counts, permission rules, share links —
 * is dropped here by construction, not filtered out later.
 */
export function mapOpenCodeSession(record) {
  if (!record || typeof record !== 'object') return null;
  const sessionId = typeof record.id === 'string' ? record.id.trim() : '';
  if (!text(sessionId, 200)) return null;
  const updated = Number(record.time_updated);
  if (!Number.isFinite(updated) || updated <= 0) return null;
  // A timestamp outside the Date range would throw in toISOString() and fail
  // the whole store read, so such a row is skipped like any other malformed one.
  const updatedAt = new Date(updated);
  if (!Number.isFinite(updatedAt.getTime())) return null;
  const cwd = folderName(record.directory);
  if (!cwd) return null;
  const model = parseModelColumn(record.model);
  return {
    harness: 'opencode',
    sessionId,
    // OpenCode titles are user text, so a row carries the folder and nothing else.
    title: '',
    cwd,
    updatedAt: updatedAt.toISOString(),
    // The store records no turn state this reader can vouch for, so no generator
    // claim is made at all.
    activity: 'unknown',
    activityProvenance: 'none',
    agent: model ? `${model.provider}/${model.model}` : '',
    provider: model ? model.provider : '',
    model: model ? model.model : '',
    baseUrl: null,
  };
}

/** The default store location, before any environment override. */
export function defaultStorePath(env = process.env) {
  const data = env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(data, 'opencode', 'opencode.db');
}

/** The default configuration location, before any environment override. */
export function defaultConfigPath(env = process.env) {
  const config = env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(config, 'opencode', 'opencode.json');
}

/** One fixed, allowlisted projection of the store. No SQL comes from a caller. */
const SELECT = `SELECT id, directory, model, time_updated
  FROM session_v2
  WHERE time_archived IS NULL AND time_updated >= ?
  ORDER BY time_updated DESC
  LIMIT ${OPENCODE_ROW_CAP}`;

/**
 * Read the store with `node:sqlite`, read-only. The driver opens the file with
 * `readOnly: true`, so this reader cannot create a WAL, a journal or a row.
 */
export async function readOpenCodeStore(file, { now = Date.now(), open } = {}) {
  const openDb = open || defaultOpen;
  const db = await openDb(file);
  try {
    const rows = db.prepare(SELECT).all(now - OPENCODE_FRESH_MS) || [];
    return rows.map(mapOpenCodeSession).filter(Boolean);
  } finally {
    try { db.close(); } catch { /* the handle is gone already */ }
  }
}

/** The only opener this adapter uses: SQLite is told the file is read-only. */
export async function openReadOnly(file) {
  const { DatabaseSync } = await import('node:sqlite');
  return new DatabaseSync(file, { readOnly: true });
}
const defaultOpen = openReadOnly;

/**
 * Prime-style address lookup: `providers[name].options.baseURL` from OpenCode's
 * own configuration, one parse per `(mtime, size)`. Keys are never kept.
 */
export function readProviderBaseUrls({ file, stat = fs.statSync, readFile = (target) => fs.readFileSync(target, 'utf8'), cache = {} } = {}) {
  const miss = (error) => ({ map: null, error });
  if (!text(file, 4096) || !path.isAbsolute(file)) return miss('OpenCode configuration is not configured');
  let info;
  try {
    info = stat(file);
  } catch {
    return miss('OpenCode configuration is missing');
  }
  if (!Number.isFinite(info?.mtimeMs) || !Number.isFinite(info?.size)) return miss('OpenCode configuration is unreadable');
  if (info.size > OPENCODE_CONFIG_MAX_BYTES) return miss('OpenCode configuration is too large');
  const key = `${info.mtimeMs}:${info.size}`;
  if (cache.key === key && cache.map) return { map: cache.map, error: null };
  let parsed;
  try {
    parsed = JSON.parse(readFile(file));
  } catch {
    return miss('OpenCode configuration is unreadable');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return miss('OpenCode configuration is malformed');
  const providers = parsed.provider;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return miss('OpenCode configuration is malformed');
  const map = new Map();
  for (const [name, provider] of Object.entries(providers)) {
    const options = provider && typeof provider === 'object' ? provider.options : null;
    // Only the address is kept; `apiKey` and every other option is dropped here.
    const raw = options && typeof options === 'object'
      ? options.baseURL ?? options.baseUrl ?? null
      : null;
    const baseUrl = canonicalDestinationUrl(raw);
    if (baseUrl) map.set(name, baseUrl);
  }
  cache.key = key;
  cache.map = map;
  return { map, error: null };
}

const unavailable = (error) => ({ coverage: 'unavailable', stale: false, error, rows: [] });

/**
 * One refresh of the OpenCode source. A missing or unreadable store is
 * unavailable with zero rows: an OpenCode session that is not there cannot be
 * placed, and rows from an earlier refresh must not survive.
 */
export async function loadOpenCode({
  store = process.env.OCCUPANCY_OPENCODE_STORE || defaultStorePath(),
  configPath = process.env.OCCUPANCY_OPENCODE_CONFIG || defaultConfigPath(),
  state = {},
  stat = fs.statSync,
  statConfig = fs.statSync,
  readConfig = (target) => fs.readFileSync(target, 'utf8'),
  read = readOpenCodeStore,
  now = Date.now,
} = {}) {
  if (!text(store, 4096) || !path.isAbsolute(store)) return unavailable('OpenCode store is not configured');
  let info;
  try {
    info = stat(store);
  } catch {
    return unavailable('OpenCode store is missing');
  }
  if (!info?.isFile?.()) return unavailable('OpenCode store is missing');
  if (Number(info.size) > OPENCODE_STORE_MAX_BYTES) return unavailable('OpenCode store is too large');

  let rows;
  try {
    rows = await read(store, { now: now() });
  } catch {
    // The error is never echoed: a driver message names absolute paths.
    return { coverage: 'partial', stale: false, error: 'OpenCode store could not be read', rows: [] };
  }
  if (!Array.isArray(rows)) return { coverage: 'partial', stale: false, error: 'OpenCode store has no readable sessions', rows: [] };

  // An unreadable configuration is not a failed poll: rows are still reported,
  // and a row whose provider has no address stays unplaced on every card.
  const { map } = readProviderBaseUrls({
    file: configPath,
    stat: statConfig,
    readFile: readConfig,
    cache: (state.config ??= {}),
  });
  for (const row of rows) row.baseUrl = map?.get(row.provider) ?? null;
  return { coverage: 'supported', stale: false, error: null, rows };
}
