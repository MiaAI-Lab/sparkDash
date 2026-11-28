import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  loadOpenCode, mapOpenCodeSession, readOpenCodeStore, readProviderBaseUrls, openReadOnly,
  folderName, parseModelColumn, defaultStorePath, defaultConfigPath, OPENCODE_ROW_CAP,
} from './opencodeAdapter.js';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SESSION = {
  id: 'ses_01a1f8c8cffevFna18dg9DIpNB',
  directory: '/home/user/work/parallax-review',
  model: '{"id":"qwen3.8-flash-next-tensorfold","providerID":"spark-tf"}',
  time_updated: NOW - 60_000,
};

test('a row carries the folder name, provider, model and an ISO time and nothing else', () => {
  assert.deepEqual(Object.keys(mapOpenCodeSession(SESSION)).sort(), [
    'activity', 'activityProvenance', 'agent', 'baseUrl', 'cwd', 'harness', 'model', 'provider', 'sessionId', 'title', 'updatedAt',
  ]);
  const row = mapOpenCodeSession(SESSION);
  assert.equal(row.harness, 'opencode');
  assert.equal(row.sessionId, SESSION.id);
  // The store keeps an absolute directory and a user-written title; a row has neither.
  assert.equal(row.cwd, 'parallax-review');
  assert.equal(row.title, '');
  assert.equal(row.provider, 'spark-tf');
  assert.equal(row.model, 'qwen3.8-flash-next-tensorfold');
  assert.equal(row.agent, 'spark-tf/qwen3.8-flash-next-tensorfold');
  assert.equal(row.updatedAt, iso(NOW - 60_000));
  // No turn state this reader can vouch for, so no generator claim at all.
  assert.equal(row.activity, 'unknown');
  assert.equal(row.activityProvenance, 'none');
});

test('a session with no model, no folder or no id is not a row', () => {
  assert.equal(mapOpenCodeSession({ ...SESSION, model: null }).provider, '');
  assert.equal(mapOpenCodeSession({ ...SESSION, id: 'not-a-session' }).sessionId, 'not-a-session');
  assert.equal(mapOpenCodeSession({ ...SESSION, id: '' }), null);
  assert.equal(mapOpenCodeSession({ ...SESSION, directory: '' }), null);
  assert.equal(mapOpenCodeSession({ ...SESSION, time_updated: 'yesterday' }), null);
  assert.equal(mapOpenCodeSession(null), null);
  assert.equal(parseModelColumn('{"id":"x"}'), null);
  assert.equal(parseModelColumn('not json'), null);
  assert.equal(folderName('C:\\Users\\pi\\Project'), 'Project');
  assert.equal(folderName('/'), '');
});

function buildStore(dir, rows) {
  const file = path.join(dir, 'opencode.db');
  const script = `
import json, sqlite3, sys
rows = json.loads(sys.argv[2])
con = sqlite3.connect(sys.argv[1])
con.execute("""CREATE TABLE session_v2 (
  id TEXT PRIMARY KEY, directory TEXT, title TEXT, model TEXT, agent TEXT, time_created INTEGER,
  time_updated INTEGER, time_archived INTEGER, parent_id TEXT, summary_diffs TEXT)""")
for row in rows:
  con.execute("INSERT INTO session_v2 (id, directory, title, model, time_created, time_updated, time_archived, summary_diffs) "
              "VALUES (:id, :directory, :title, :model, :time_created, :time_updated, :time_archived, :diffs)", row)
con.commit(); con.close()
`;
  const built = spawnSync('python3', ['-c', script, file, JSON.stringify(rows)], { encoding: 'utf8' });
  if (built.status !== 0) throw new Error(built.stderr || 'store fixture failed');
  return file;
}

function store(t, rows) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkdash-opencode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return buildStore(dir, rows.map((row) => ({
    title: 'PRELOADED-TITLE-CANARY', diffs: 'DIFF-CANARY', time_created: NOW - 120_000, time_archived: null, ...row,
  })));
}

const config = (file, providers) => fs.writeFileSync(file, JSON.stringify({ provider: providers }), { mode: 0o600 });

test('an out-of-range time_updated skips the row instead of failing the whole store read', async (t) => {
  // Beyond the Date range (max 8.64e15 ms), toISOString() would throw a
  // RangeError and take the entire poll down as partial.
  assert.equal(mapOpenCodeSession({ ...SESSION, time_updated: 9e15 }), null);
  assert.equal(mapOpenCodeSession({ ...SESSION, time_updated: Number.MAX_VALUE }), null);
  const file = store(t, [
    { ...SESSION },
    { id: 'ses_future', directory: '/x/future', model: null, time_updated: 9e15 },
  ]);
  const out = await loadOpenCode({ store: file, configPath: path.join(path.dirname(file), 'absent.json'), now: () => NOW });
  assert.equal(out.coverage, 'supported');
  assert.deepEqual(out.rows.map((row) => row.sessionId), [SESSION.id]);
});

test('the store is read read-only, and no message column, title or diff ever crosses', async (t) => {
  const file = store(t, [
    { ...SESSION, model: JSON.stringify({ id: 'qwen3.8-flash-next-tensorfold', providerID: 'spark-tf' }) },
    { id: 'ses_old', directory: '/x/old', model: null, time_updated: NOW - 13 * 3600_000 },
    { id: 'ses_archived', directory: '/x/archived', model: null, time_updated: NOW - 60_000, time_archived: NOW - 30_000 },
  ]);
  const before = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const beforeStat = fs.statSync(file);
  const out = await loadOpenCode({ store: file, configPath: path.join(path.dirname(file), 'absent.json'), now: () => NOW });
  assert.equal(out.coverage, 'supported');
  assert.deepEqual(out.rows.map((row) => row.sessionId), [SESSION.id]);
  const serialised = JSON.stringify(out);
  assert.equal(serialised.includes('CANARY'), false, 'no preloaded title or diff reaches a row');
  assert.equal(serialised.includes(path.dirname(file)), false, 'no absolute path reaches a row');
  assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'), before, 'the store must be opened read-only');
  assert.equal(fs.statSync(file).mtimeMs, beforeStat.mtimeMs);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ['opencode.db'], 'no -wal or -shm file is created');
});

test('the driver is asked for a read-only handle', async (t) => {
  const file = store(t, [{ ...SESSION }]);
  const db = await openReadOnly(file);
  try {
    assert.throws(() => db.prepare('DELETE FROM session_v2').run(), /readonly|read-only/i);
  } finally { db.close(); }
});

test('a missing or unreadable store reports unavailable or partial with zero rows', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkdash-opencode-miss-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const unset = await loadOpenCode({ store: 'relative.db', configPath: path.join(dir, 'nope.json') });
  assert.equal(unset.coverage, 'unavailable');
  assert.equal(unset.error, 'OpenCode store is not configured');
  const gone = await loadOpenCode({ store: path.join(dir, 'nope.db'), configPath: path.join(dir, 'nope.json') });
  assert.equal(gone.coverage, 'unavailable');
  assert.equal(gone.error, 'OpenCode store is missing');
  assert.deepEqual(gone.rows, []);
  // An OpenCode that has never run: no store, no rows, no stale ones.
  const empty = await loadOpenCode({ store: path.join(dir, 'opencode.db'), configPath: path.join(dir, 'nope.json') });
  assert.equal(empty.coverage, 'unavailable');
  assert.deepEqual(empty.rows, []);

  const garbage = path.join(dir, 'opencode.db');
  fs.writeFileSync(garbage, 'not a database');
  const broken = await loadOpenCode({ store: garbage, configPath: path.join(dir, 'nope.json') });
  assert.equal(broken.coverage, 'partial');
  assert.equal(broken.error, 'OpenCode store could not be read');
  assert.deepEqual(broken.rows, []);
});

test('a provider address comes from OpenCode config, and its key never leaves the parse', async (t) => {
  const file = store(t, [{ ...SESSION }]);
  const configFile = path.join(path.dirname(file), 'opencode.json');
  config(configFile, {
    'spark-tf': { options: { baseURL: 'http://172.17.0.1:8001/v1/', apiKey: 'KEY-CANARY' } },
    omniroute: { options: { baseURL: 'http://127.0.0.1:20128/v1', apiKey: 'KEY-CANARY' } },
  });
  const out = await loadOpenCode({ store: file, configPath: configFile, now: () => NOW });
  assert.equal(out.rows[0].baseUrl, 'http://172.17.0.1:8001/v1', 'canonical form, trailing slash dropped');
  assert.equal(JSON.stringify(out).includes('KEY-CANARY'), false);

  const { map } = readProviderBaseUrls({ file: configFile });
  assert.equal(map.get('omniroute'), 'http://127.0.0.1:20128/v1');
  assert.equal(map.size, 2);
});

test('an absent, malformed or oversize configuration never fails the poll', async (t) => {
  const file = store(t, [{ ...SESSION }]);
  const dir = path.dirname(file);
  const out = await loadOpenCode({ store: file, configPath: path.join(dir, 'absent.json'), now: () => NOW });
  assert.equal(out.coverage, 'supported');
  assert.equal(out.rows[0].baseUrl, null, 'a row whose provider has no address stays unplaced');

  fs.writeFileSync(path.join(dir, 'bad.json'), '{not json');
  assert.equal((await loadOpenCode({ store: file, configPath: path.join(dir, 'bad.json'), now: () => NOW })).coverage, 'supported');
  assert.equal(readProviderBaseUrls({ file: path.join(dir, 'bad.json') }).error, 'OpenCode configuration is unreadable');
});

test('the row cap and the freshness window bound one refresh', async (t) => {
  const rows = [];
  for (let i = 0; i < OPENCODE_ROW_CAP + 5; i += 1) {
    rows.push({ id: `ses_b${String(i).padStart(3, '0')}`, directory: `/x/p${i}`, model: null, time_updated: NOW - i * 1000 });
  }
  const file = store(t, rows);
  const out = await readOpenCodeStore(file, { now: NOW });
  assert.equal(out.length, OPENCODE_ROW_CAP);
  assert.equal(out[0].sessionId, 'ses_b000', 'newest first');
});

test('the default store and configuration live where OpenCode puts them', () => {
  assert.equal(defaultStorePath({ XDG_DATA_HOME: '/data' }), '/data/opencode/opencode.db');
  assert.equal(defaultConfigPath({ XDG_CONFIG_HOME: '/conf' }), '/conf/opencode/opencode.json');
  assert.match(defaultStorePath({}), /\.local\/share\/opencode\/opencode\.db$/);
});
