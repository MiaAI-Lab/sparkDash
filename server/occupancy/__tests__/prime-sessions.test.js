// Prime Agent placement and badge (tasks 2.1, 2.2). Rows arrive exactly as the
// helper produces them, go through the dashboard's own normaliser, then the
// projector. No helper, CLI or network is involved here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOccupancyPayload } from '../policy.js';
import { projectOccupancy, resetAliasWarnings } from '../projector.js';
import { readAliases, normalizeAliases } from '../aliases.js';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const GATEWAY = 'http://172.17.0.1:8001/v1';
const OMNIROUTE = 'http://127.0.0.1:21131/v1';
const SPARK_MODEL = 'dgx-spark/qwen3.8-flash-next-tensorfold';
const spark = { id: 'dgx-spark', name: 'DGX Spark', lanIp: '192.0.2.10', ssh: { host: 'spark.example.test' }, llmPorts: [8000] };
const piTarget = { provider: 'spark-tf', model: 'fn-tensorfold', baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 };
const aliasTable = [
  { baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 },
  { baseUrl: OMNIROUTE, modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 },
];
const helper = (over = {}) => ({
  id: 'atlas', label: 'Atlas', url: 'http://127.0.0.1:8792/occupancy', enabled: true,
  harnesses: ['pi', 'prime'], routes: [], piTarget, aliases: aliasTable, ...over,
});

function primeRow(over = {}) {
  return {
    harness: 'prime',
    sessionId: '01a1f8c8-6005-74fc-bfa4-fbcddb0d3f09',
    title: '',
    cwd: 'atlas-project',
    updatedAt: iso(NOW),
    activity: 'idle',
    activityProvenance: 'native',
    agent: 'spark-tf/qwen3.8-flash-next-tensorfold',
    provider: 'spark-tf',
    model: 'qwen3.8-flash-next-tensorfold',
    baseUrl: GATEWAY,
    ...over,
  };
}
function piRow(over = {}) {
  const selection = { provider: 'spark-tf', model: 'fn-tensorfold', baseUrl: GATEWAY };
  return {
    harness: 'pi', schemaVersion: 1, publisherId: '00000000-0000-4000-8000-000000000001', sequence: 1,
    sessionId: 'session-A:00000000-0000-4000-8000-000000000001', title: 'A', cwd: '/fixture/shared',
    selection, requestDestination: { ...selection }, destinationEvidence: 'provider-matched',
    phase: 'receiving', requestOpen: true, updatedAt: iso(NOW), lastDeltaAt: NOW, lastSeenAt: NOW, ...over,
  };
}
function envelope(rows) {
  const adapters = {};
  for (const id of ['pi', 'prime']) {
    const mine = rows.filter((row) => row.harness === id);
    if (mine.length > 0) adapters[id] = { coverage: 'supported', stale: false, rows: mine.length, error: null };
  }
  return { schemaVersion: 1, observedAt: NOW, adapters, rows };
}
function project(rows, { helpers = [helper()], payload, sparks = [spark], endpoints = {} } = {}) {
  const body = payload || normalizeOccupancyPayload(envelope(rows));
  const caches = new Map(helpers.map((h) => [h.id, body]));
  return projectOccupancy({ helpers, caches, sparks, now: NOW, maxAgeMs: 12 * 3600_000, endpoints });
}
const cards = (out) => Object.entries(out.bySpark)
  .flatMap(([id, ports]) => Object.entries(ports).map(([port, rows]) => ({ id, port, rows })));

test.beforeEach(() => resetAliasWarnings());

test('a direct gateway session is placed whatever its provider label or model id', () => {
  const row = primeRow({ provider: 'some-other-label', model: 'renamed-model', agent: 'some-other-label/renamed-model' });
  const out = project([row]);
  const all = cards(out);
  assert.equal(all.length, 1);
  assert.equal(all[0].id, 'dgx-spark');
  assert.equal(all[0].port, '8000');
  assert.equal(all[0].rows[0].source, 'prime');
  assert.equal(all[0].rows[0].routingProvenance, 'alias-destination');
});

test('a session through OmniRoute reaches the Spark card through its model prefix', () => {
  const row = primeRow({ provider: 'omniroute', model: SPARK_MODEL, baseUrl: OMNIROUTE, agent: `omniroute/${SPARK_MODEL}` });
  const all = cards(project([row]));
  assert.equal(all.length, 1);
  assert.equal(all[0].rows[0].source, 'prime');
});

test('a cloud model through the same OmniRoute never lands on a Spark card', () => {
  const row = primeRow({ provider: 'omniroute', model: 'claude/claude-opus-5-5-high',
    baseUrl: OMNIROUTE, agent: 'omniroute/claude/claude-opus-5-5-high' });
  const out = project([row]);
  assert.deepEqual(cards(out), []);
  assert.equal(out.unmapped, 1);
});

test('a provider with no base URL is unplaced and costs the Pi rows nothing', () => {
  const prime = primeRow({ provider: 'unlisted', model: 'unlisted-model', baseUrl: null });
  const pi = piRow();
  const out = project([prime, pi]);
  const all = cards(out);
  assert.equal(all.length, 1);
  assert.deepEqual(all[0].rows.map((row) => row.source), ['pi']);
});

test('without an alias table Pi falls back to its own endpoint rule, so the gateway places nothing', () => {
  const out = project([piRow()], { helpers: [helper({ aliases: null })] });
  // 172.17.0.1:8001 is the gateway tunnel, not the endpoint this card monitors.
  assert.deepEqual(cards(out), []);
  assert.equal(out.unmapped, 1);
});

test('without an alias table Pi still places on the card whose own endpoint serves its model', () => {
  const own = { ...spark, llmHost: '172.17.0.1', llmPorts: [8000, 8001] };
  const row = piRow({ selection: { provider: 'spark-tf', model: 'qwen3.8-flash-next-tensorfold', baseUrl: GATEWAY },
    requestDestination: { provider: 'spark-tf', model: 'qwen3.8-flash-next-tensorfold', baseUrl: GATEWAY } });
  const out = project([row], {
    helpers: [helper({ aliases: null })],
    sparks: [own],
    endpoints: { 'dgx-spark': [{ port: 8001, modelId: 'qwen3.8-flash-next-tensorfold', models: ['qwen3.8-flash-next-tensorfold'] }] },
  });
  const all = cards(out);
  assert.equal(all.length, 1);
  assert.equal(all[0].rows[0].routingProvenance, 'pi-destination');
});

test('an invalid alias table logs one error naming the entry and leaves every harness unplaced', () => {
  const messages = [];
  const original = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    const broken = [{ baseUrl: 'not-a-url', sparkId: 'dgx-spark', port: 8000 }, ...aliasTable];
    const out = project([primeRow(), piRow()], { helpers: [helper({ aliases: broken })] });
    assert.deepEqual(cards(out), []);
    assert.equal(out.unmapped, 2);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /destination alias entry 0/);
    assert.match(messages[0], /not an absolute URL/);
  } finally {
    console.error = original;
  }
});

test('an entry without the provider path places nothing and validation says why', () => {
  const pathless = [{ baseUrl: 'http://127.0.0.1:21131', sparkId: 'dgx-spark', port: 8000 }];
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const table = readAliases(pathless, [spark]);
    assert.equal(table.errors.length, 0);
    assert.equal(table.warnings.length, 1);
    assert.match(table.warnings[0], /path differs from every known provider base URL/);
    const row = primeRow({ provider: 'omniroute', model: SPARK_MODEL, baseUrl: OMNIROUTE });
    assert.deepEqual(cards(project([row], { helpers: [helper({ aliases: pathless })] })), []);
    assert.ok(warnings.some((message) => /path differs from every known provider base URL/.test(message)));
  } finally {
    console.warn = original;
  }
});

test('Prime enabled without a matching alias keeps its rows unplaced with one warning per hour', () => {
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const row = primeRow({ baseUrl: 'http://127.0.0.1:9999/v1' });
    const body = normalizeOccupancyPayload(envelope([row]));
    // The row survives normalisation and reporting; only placement fails.
    assert.equal(body.rows.length, 1);
    assert.deepEqual(cards(project([row])), []);
    assert.equal(warnings.length, 1);
    // The same misconfiguration a moment later is not logged again.
    project([row]);
    assert.equal(warnings.length, 1);
  } finally {
    console.warn = original;
  }
});

test('a streaming Prime session is generating and a live session that is not streaming is idle', () => {
  const streaming = primeRow({ sessionId: '01a1f8c8-6005-74fc-bfa4-fbcddb0d3f0a', activity: 'generating' });
  const idle = primeRow({ sessionId: '01a1f8c8-6005-74fc-bfa4-fbcddb0d3f0b', activity: 'idle' });
  const all = cards(project([streaming, idle]));
  assert.equal(all.length, 1);
  const bySession = Object.fromEntries(all[0].rows.map((row) => [row.id.split(':').pop(), row.badge]));
  assert.equal(bySession['01a1f8c8-6005-74fc-bfa4-fbcddb0d3f0a'], 'generating');
  assert.equal(bySession['01a1f8c8-6005-74fc-bfa4-fbcddb0d3f0b'], 'idle');
  // A generator claim from any other provenance is never trusted.
  const forged = primeRow({ sessionId: '01a1f8c8-6005-74fc-bfa4-fbcddb0d3f0c', activity: 'generating',
    activityProvenance: 'none' });
  assert.equal(normalizeOccupancyPayload(envelope([forged])).rows.length, 0);
});

test('aliases are validated on write with the entry named, and normalised to one form', () => {
  assert.equal(normalizeAliases(null, { sparks: [spark] }), null);
  const ok = normalizeAliases([
    { baseUrl: 'http://127.0.0.1:21131/v1', modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 },
    { baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 },
  ], { sparks: [spark] });
  assert.deepEqual(ok, [
    { baseUrl: OMNIROUTE, modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 },
    { baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 },
  ]);
  for (const bad of [
    [{ baseUrl: 'nope', sparkId: 'dgx-spark', port: 8000 }],
    [{ baseUrl: GATEWAY, sparkId: 'no-such-card', port: 8000 }],
    [{ baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 9999 }],
    [{ baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000, extra: 1 }],
    [{ baseUrl: GATEWAY, sparkId: 'dgx-spark' }],
    [{ baseUrl: 'http://user:pass@172.17.0.1:8001/v1', sparkId: 'dgx-spark', port: 8000 }],
  ]) {
    assert.throws(() => normalizeAliases(bad, { sparks: [spark] }), /Invalid destination alias: destination alias entry 0/);
  }
});

// --- Task 4.1: a Hermes session bound to the gateway lands on the card -------

function hermesRow(over = {}) {
  return {
    harness: 'hermes', sessionId: 'local-hermes-fixture', title: 'Hermes fixture', cwd: 'agent',
    updatedAt: iso(NOW), activity: 'unknown', activityProvenance: 'none',
    origin: { host: '172.17.0.1', port: 8001 }, originProvenance: 'native', ...over,
  };
}
function hermesProject(rows, helperOver = {}) {
  const payload = {
    schemaVersion: 1, observedAt: NOW,
    adapters: { hermes: { coverage: 'supported', stale: false, rows: rows.length, error: null } },
    rows,
  };
  const h = helper({ harnesses: ['hermes'], ...helperOver });
  return projectOccupancy({ helpers: [h], caches: new Map([[h.id, payload]]), sparks: [spark],
    now: NOW, maxAgeMs: 12 * 3600_000, endpoints: {} });
}

test('a Hermes session on the gateway is placed by its declared destination', () => {
  const out = hermesProject([hermesRow()]);
  const all = cards(out);
  assert.equal(all.length, 1);
  assert.equal(all[0].id, 'dgx-spark');
  assert.equal(all[0].port, '8000');
  assert.equal(all[0].rows[0].source, 'hermes');
  assert.equal(all[0].rows[0].routingProvenance, 'alias-destination');
});

test('a Hermes session on a cloud endpoint is not placed on any Spark card', () => {
  const out = hermesProject([hermesRow({ origin: { host: 'api.openai.com', port: 443 } })]);
  assert.deepEqual(cards(out), []);
  assert.equal(out.unmapped, 1);
});
