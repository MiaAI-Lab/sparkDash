// The live bug: `last_activity_at` is epoch seconds, the adapter dated the row to
// 1970, and the projector dropped it as not fresh — a running Hermes session
// could never appear. This builds the row through the real mapper and asserts the
// projector keeps it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeOccupancyPayload } from '../policy.js';
import { projectOccupancy } from '../projector.js';
import { mapHermesSession } from '../../../scripts/occupancy-helper/hermesAdapter.js';

const NOW = 1_800_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
// The card as this row reaches it: the helper talks to the gateway tunnel.
const spark = { id: 'dgx-spark', name: 'DGX Spark', lanIp: '172.17.0.1', llmPorts: [8001] };
const helper = {
  id: 'atlas', label: 'Atlas', url: 'http://127.0.0.1:8792/occupancy', enabled: true,
  harnesses: ['hermes'], routes: [],
};

function row() {
  return mapHermesSession({
    id: 'local-413489ec58b19f3418cf54a42758392bd2b958eccdec947fd399992fa701e96e',
    cwd: '/home/user/.pi/agent',
    base_url: 'http://172.17.0.1:8001/v1',
    updated_at: NOW / 1000, // epoch seconds, exactly as state.db stores it
  });
}

test('a Hermes row stamped in epoch seconds is fresh and reaches the card', () => {
  const built = row();
  assert.equal(built.updatedAt, iso(NOW));
  assert.equal(new Date(built.updatedAt).getUTCFullYear(), 2027, 'not January 1970');
  const payload = normalizeOccupancyPayload({ schemaVersion: 1, observedAt: NOW,
    adapters: { hermes: { coverage: 'supported', stale: false, rows: 1, error: null } }, rows: [built] });
  const out = projectOccupancy({ helpers: [helper], caches: new Map([[helper.id, payload]]),
    sparks: [spark], now: NOW, maxAgeMs: 12 * 3600_000 });
  const ports = out.bySpark['dgx-spark'];
  assert.ok(ports && ports['8001'], 'the projector must not drop the row as not fresh');
  assert.equal(ports['8001'][0].source, 'hermes');
  assert.equal(ports['8001'][0].lastUsedAt, NOW);
});

test('the same row dated in milliseconds is not double-scaled', () => {
  const asMs = mapHermesSession({ id: 'local-2', cwd: '/x/y', base_url: 'http://172.17.0.1:8001/v1', updated_at: NOW });
  assert.equal(asMs.updatedAt, iso(NOW));
});

test('an out-of-range numeric timestamp returns an empty string instead of throwing', () => {
  const huge = mapHermesSession({ id: 'local-3', cwd: '/x/y', base_url: 'http://172.17.0.1:8001/v1', updated_at: 1e18 });
  assert.equal(huge.updatedAt, '');
});
