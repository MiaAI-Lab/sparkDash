// OpenCode placement and normalisation. Rows arrive exactly as the helper
// produces them, go through the dashboard's own normaliser, then the projector.
// No helper, CLI, store or network is involved here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOccupancyPayload } from '../policy.js';
import { projectOccupancy, resetAliasWarnings } from '../projector.js';
import { readAliases } from '../aliases.js';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const GATEWAY = 'http://172.17.0.1:8001/v1';
const OMNIROUTE = 'http://127.0.0.1:20128/v1';
const SPARK_MODEL = 'dgx-spark/latest';
const spark = { id: 'dgx-spark', name: 'DGX Spark', lanIp: '192.0.2.10', ssh: { host: 'spark.example.test' }, llmPorts: [8000] };
const aliasTable = [
  { baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 },
  { baseUrl: OMNIROUTE, modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 },
];
const helper = (over = {}) => ({
  id: 'atlas', label: 'Atlas', url: 'http://127.0.0.1:8792/occupancy', enabled: true,
  harnesses: ['opencode'], routes: [], aliases: aliasTable, ...over,
});

function openCodeRow(over = {}) {
  return {
    harness: 'opencode',
    sessionId: 'ses_01a1f8c8cffevFna18dg9DIpNB',
    title: '',
    cwd: 'parallax-review',
    updatedAt: iso(NOW),
    activity: 'unknown',
    activityProvenance: 'none',
    agent: 'omniroute/dgx-spark/latest',
    provider: 'omniroute',
    model: SPARK_MODEL,
    baseUrl: OMNIROUTE,
    ...over,
  };
}
function project(rows, { helpers = [helper()] } = {}) {
  const body = normalizeOccupancyPayload({
    schemaVersion: 1, observedAt: NOW,
    adapters: { opencode: { coverage: 'supported', stale: false, rows: rows.length, error: null } },
    rows,
  });
  const caches = new Map(helpers.map((h) => [h.id, body]));
  return projectOccupancy({ helpers, caches, sparks: [spark], now: NOW, maxAgeMs: 12 * 3600_000, endpoints: {} });
}
const cards = (out) => Object.entries(out.bySpark)
  .flatMap(([id, ports]) => Object.entries(ports).map(([port, rows]) => ({ id, port, rows })));

test.beforeEach(() => resetAliasWarnings());

test('a session through OmniRoute lands on the card through the model prefix', () => {
  const all = cards(project([openCodeRow()]));
  assert.equal(all.length, 1);
  assert.equal(all[0].id, 'dgx-spark');
  assert.equal(all[0].port, '8000');
  const row = all[0].rows[0];
  assert.equal(row.source, 'opencode');
  assert.equal(row.routingProvenance, 'alias-destination');
  // A session with no title is named by its folder, and never by a full path.
  assert.equal(row.handle, 'parallax-review');
  assert.equal(JSON.stringify(row).includes('/home/user'), false);
});

test('a session on the gateway provider lands on the card too', () => {
  const row = openCodeRow({ provider: 'spark-tf', model: 'qwen3.8-flash-next-tensorfold', baseUrl: GATEWAY,
    agent: 'spark-tf/qwen3.8-flash-next-tensorfold' });
  const all = cards(project([row]));
  assert.equal(all.length, 1);
  assert.equal(all[0].port, '8000');
});

test('a cloud model through the same OmniRoute address never lands on a Spark card', () => {
  const row = openCodeRow({ model: 'claude/claude-opus-5-5-high', agent: 'omniroute/claude/claude-opus-5-5-high' });
  const out = project([row]);
  assert.deepEqual(cards(out), []);
  assert.equal(out.unmapped, 1);
});

test('a row with no provider address is unplaced, and its unknown id is dropped', () => {
  assert.deepEqual(cards(project([openCodeRow({ baseUrl: null })])), []);
  const payload = normalizeOccupancyPayload({ schemaVersion: 1, observedAt: NOW,
    adapters: { opencode: { coverage: 'supported', stale: false, rows: 1, error: null } },
    rows: [openCodeRow({ sessionId: 'session-A' })] });
  assert.deepEqual(payload.rows, [], 'a row id that is not an OpenCode session id is refused');
});

test('an unvalidated alias table places nothing and says why once', () => {
  const messages = [];
  const original = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    const broken = [{ baseUrl: 'not-a-url', sparkId: 'dgx-spark', port: 8000 }, ...aliasTable];
    const out = project([openCodeRow()], { helpers: [helper({ aliases: broken })] });
    assert.deepEqual(cards(out), []);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /destination alias entry 0/);
  } finally {
    console.error = original;
  }
});

test('an entry without the provider path places nothing and validation says why', () => {
  const pathless = [{ baseUrl: 'http://127.0.0.1:20128', sparkId: 'dgx-spark', port: 8000 }];
  const table = readAliases(pathless, [spark]);
  assert.equal(table.warnings.length, 1);
  assert.match(table.warnings[0], /path differs from every known provider base URL/);
});
