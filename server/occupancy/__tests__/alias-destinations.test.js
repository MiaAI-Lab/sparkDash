// Declared destination aliases: the operator's statement that an address a
// session sends to belongs to one card's LLM port. Rows arrive as the helper
// produces them, go through the dashboard's own normaliser, then the projector.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOccupancyPayload } from '../policy.js';
import { projectOccupancy, resetAliasWarnings } from '../projector.js';
import { readAliases, normalizeAliases, ALIAS_MAX_ENTRIES } from '../aliases.js';
import { canonicalDestinationUrl, isCleanDestinationUrl } from '../destinationUrl.js';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const GATEWAY = 'http://172.17.0.1:8001/v1';
const OMNIROUTE = 'http://127.0.0.1:20128/v1';
const spark = { id: 'dgx-spark', name: 'DGX Spark', lanIp: '192.0.2.10', ssh: { host: 'spark.example.test' }, llmPorts: [8000] };
const aliasTable = [
  { baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 },
  { baseUrl: OMNIROUTE, modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 },
];
const helper = (over = {}) => ({
  id: 'atlas', label: 'Atlas', url: 'http://127.0.0.1:8792/occupancy', enabled: true,
  harnesses: ['hermes'], routes: [], aliases: aliasTable, ...over,
});

/** A Hermes row: the harness upstream already ships, placed by its origin. */
function hermesRow(over = {}) {
  return {
    harness: 'hermes', sessionId: 'local-fixture', title: 'Fixture', cwd: 'agent', updatedAt: iso(NOW),
    activity: 'unknown', activityProvenance: 'none',
    origin: { host: '172.17.0.1', port: 8001 }, originProvenance: 'native', ...over,
  };
}
function project(rows, { helpers = [helper()] } = {}) {
  const body = normalizeOccupancyPayload({
    schemaVersion: 1, observedAt: NOW,
    adapters: { hermes: { coverage: 'supported', stale: false, rows: rows.length, error: null } },
    rows,
  });
  const caches = new Map(helpers.map((h) => [h.id, body]));
  return projectOccupancy({ helpers, caches, sparks: [spark], now: NOW, maxAgeMs: 12 * 3600_000, endpoints: {} });
}
const cards = (out) => Object.entries(out.bySpark)
  .flatMap(([id, ports]) => Object.entries(ports).map(([port, rows]) => ({ id, port, rows })));

test.beforeEach(() => resetAliasWarnings());

test('a declared address places a row on that card port', () => {
  const all = cards(project([hermesRow()]));
  assert.equal(all.length, 1);
  assert.equal(all[0].id, 'dgx-spark');
  assert.equal(all[0].port, '8000');
  assert.equal(all[0].rows[0].routingProvenance, 'alias-destination');
});

test('an address nobody declared places nothing', () => {
  const out = project([hermesRow({ origin: { host: 'api.openai.com', port: 443 } })]);
  assert.deepEqual(cards(out), []);
  assert.equal(out.unmapped, 1);
});

test('a model prefix on an entry is a condition, not decoration', () => {
  const omniroute = { baseUrl: OMNIROUTE, modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 };
  const table = [omniroute];
  const row = hermesRow({ origin: { host: '127.0.0.1', port: 20128 } });
  // Hermes publishes an origin, not a model: a prefix entry cannot vouch for it.
  assert.deepEqual(cards(project([row], { helpers: [helper({ aliases: table })] })), []);
  assert.equal(readAliases(table, [spark]).entries[0].modelPrefix, 'dgx-spark/');
});

test('a model-prefix entry must carry the port it belongs to', () => {
  const pathless = [{ baseUrl: 'http://127.0.0.1:20128', modelPrefix: 'dgx-spark/', sparkId: 'dgx-spark', port: 8000 }];
  const warnings = [];
  const original = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    const table = readAliases(pathless, [spark]);
    assert.equal(table.errors.length, 0);
    assert.match(table.warnings[0], /path differs from every known provider base URL/);
    assert.deepEqual(cards(project([hermesRow({ origin: { host: '127.0.0.1', port: 20128 } })],
      { helpers: [helper({ aliases: pathless })] })), []);
  } finally {
    console.warn = original;
  }
});

test('an entry is refused when its port is not a monitored port of that card', () => {
  const table = readAliases([{ baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 9999 }], [spark]);
  assert.equal(table.errors.length, 1);
  assert.match(table.errors[0], /not a monitored LLM port/);
});

test('an invalid table is ignored as a whole and leaves rows unplaced', () => {
  const messages = [];
  const original = console.error;
  console.error = (message) => messages.push(String(message));
  try {
    const broken = [{ baseUrl: 'not-a-url', sparkId: 'dgx-spark', port: 8000 }, ...aliasTable];
    const out = project([hermesRow()], { helpers: [helper({ aliases: broken })] });
    assert.deepEqual(cards(out), []);
    assert.equal(messages.length, 1);
    assert.match(messages[0], /destination alias entry 0/);
  } finally {
    console.error = original;
  }
});

test('the table is bounded and validated on write with the entry named', () => {
  const many = [];
  for (let i = 0; i < ALIAS_MAX_ENTRIES + 1; i += 1) many.push({ baseUrl: GATEWAY, sparkId: 'dgx-spark', port: 8000 });
  assert.match(readAliases(many, [spark]).errors[0], /more than/);
  assert.throws(() => normalizeAliases([{ baseUrl: 'not-a-url', sparkId: 'dgx-spark', port: 8000 }], { sparks: [spark] }),
    /Invalid destination alias/);
  assert.deepEqual(normalizeAliases(aliasTable, { sparks: [spark] }), aliasTable);
});

test('one canonical address form, and a declared entry may carry no credentials', () => {
  assert.equal(canonicalDestinationUrl('http://172.17.0.1:8001/v1/'), GATEWAY);
  assert.equal(canonicalDestinationUrl('HTTP://EXAMPLE.test/v1'), 'http://example.test/v1');
  assert.equal(canonicalDestinationUrl('http://user:pass@example.test/v1'), 'http://example.test/v1');
  assert.equal(canonicalDestinationUrl('http://example.test/v1?x=1'), null);
  assert.equal(canonicalDestinationUrl('file:///tmp/x'), null);
  assert.equal(isCleanDestinationUrl('http://user:pass@example.test/v1'), false);
  assert.equal(isCleanDestinationUrl(GATEWAY), true);
});
