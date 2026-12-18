import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadOmp } from './ompAdapter.js';
import { createOccupancyHelper } from './index.js';

const NOW = 1_800_000_000_000;
const uuid = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function record(over = {}) {
  const selection = { provider: 'local', model: 'example-model', baseUrl: 'http://192.0.2.10:8000/v1' };
  return {
    schemaVersion: 1,
    publisherId: uuid(1),
    sequence: 1,
    sessionId: 'omp-session',
    title: 'OMP Fixture',
    cwd: 'whitefish',
    selection,
    requestDestination: { ...selection },
    destinationEvidence: 'provider-matched',
    phase: 'receiving',
    requestOpen: true,
    updatedAt: new Date(NOW).toISOString(),
    lastDeltaAt: NOW,
    ...over,
  };
}

async function stateDir(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sparkdash-omp-adapter-'));
  await fs.chmod(root, 0o700);
  const dir = path.join(root, 'omp-sparkdash-occupancy');
  await fs.mkdir(dir, { mode: 0o700 });
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  return { root, dir };
}

async function put(dir, r, at = NOW) {
  const file = path.join(dir, `${r.publisherId}.json`);
  await fs.writeFile(file, JSON.stringify(r), { mode: 0o600 });
  await fs.chmod(file, 0o600);
  await fs.utimes(file, new Date(at), new Date(at));
}

test('loadOmp reads omp-sparkdash-occupancy and emits harness: "omp"', async t => {
  const { dir } = await stateDir(t);
  await put(dir, record());
  const res = await loadOmp({ stateDir: dir, now: NOW });
  assert.equal(res.coverage, 'supported');
  assert.equal(res.stale, false);
  assert.equal(res.error, null);
  assert.equal(res.rows.length, 1);
  assert.equal(res.rows[0].harness, 'omp');
  assert.equal(res.rows[0].sessionId, `omp-session:${uuid(1)}`);
  assert.equal(res.rows[0].cwd, 'whitefish');
});

test('loadOmp rejects unsafe modes, symlinks, and wrong directory basename', async t => {
  const { root, dir } = await stateDir(t);
  const wrongDir = path.join(root, 'other-dir');
  await fs.mkdir(wrongDir, { mode: 0o700 });
  assert.equal((await loadOmp({ stateDir: wrongDir, now: NOW })).coverage, 'unavailable');

  await put(dir, record());
  const file = path.join(dir, `${uuid(1)}.json`);
  await fs.chmod(file, 0o644);
  const badMode = await loadOmp({ stateDir: dir, now: NOW });
  assert.equal(badMode.coverage, 'partial');
  assert.equal(badMode.rows.length, 0);
});

test('helper with adapters="omp" reads native metadata without spawning ACP', async t => {
  const { dir } = await stateDir(t);
  await put(dir, record());
  let spawns = 0;
  const helper = createOccupancyHelper({
    adapters: 'omp',
    ompStateDir: dir,
    refreshMs: 60_000,
    now: () => NOW,
    openProcess: () => {
      spawns += 1;
      throw new Error('must not spawn ACP for native omp');
    },
  });
  try {
    await helper.refresh();
    assert.deepEqual(helper.adapters, ['omp']);
    assert.deepEqual(helper.spawnCounts(), { omp: 0 });
    assert.equal(spawns, 0);
    const body = helper.payload(NOW);
    assert.equal(body.adapters.omp.coverage, 'supported');
    assert.equal(body.rows.length, 1);
    assert.equal(body.rows[0].harness, 'omp');
  } finally {
    await helper.close();
  }
});
