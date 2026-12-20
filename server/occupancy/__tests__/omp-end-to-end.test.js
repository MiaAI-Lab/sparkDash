import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerOmpObserver, createOmpPublisherState } from '../../../agents/omp/index.js';
import { loadOmp } from '../../../scripts/occupancy-helper/ompAdapter.js';
import { normalizeOccupancyPayload } from '../policy.js';
import { projectOccupancy } from '../projector.js';
import { loadHelpers, replaceHelpers } from '../sources.js';

const NOW = () => Date.now();
const SPARK_URL = 'http://192.0.2.10:8000/v1';
const spark = { id: 'dgx-spark', name: 'DGX Spark', lanIp: '192.0.2.10', ssh: { host: 'spark-1.example' }, llmPorts: [8000] };
const endpoints = { 'dgx-spark': [{ port: 8000, modelId: 'example-model', models: ['example-model'] }] };
const helper = { id: 'workstation', label: 'Workstation', url: 'http://127.0.0.1:8790/occupancy', enabled: true, harnesses: ['omp'], routes: [] };

function ompApi() {
  const hooks = new Map();
  return { hooks, on: (name, fn) => hooks.set(name, fn) };
}

function context(sessionId, model) {
  return {
    cwd: '/fixture/whitefish',
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionName: () => sessionId,
      getSessionFile: () => { throw Error('Forbidden history'); },
      getEntries: () => { throw Error('Forbidden content'); },
    },
    model: new Proxy(model, { get(o, k) { if (Object.hasOwn(o, k)) return o[k]; throw Error('Forbidden model field'); } }),
  };
}

const sparkModel = { provider: 'local', id: 'example-model', api: 'openai-completions', baseUrl: SPARK_URL };
const cloudModel = { provider: 'openai', id: 'cloud-model', api: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api' };

async function runOmpSession(root, sessionId, model) {
  const api = ompApi();
  const controller = registerOmpObserver(api, {
    runtimeDir: root,
    shared: createOmpPublisherState(),
    now: NOW,
    schedule: (fn, ms, repeat = false) => { if (!repeat) fn(); return () => {}; },
  });
  const ctx = context(sessionId, model);
  api.hooks.get('session_start')({}, ctx);
  api.hooks.get('before_agent_start')({}, ctx);
  api.hooks.get('message_start')({ message: { role: 'assistant' } }, ctx);
  api.hooks.get('message_update')({ assistantMessageEvent: { type: 'text_delta' } }, ctx);
  await controller.flush();
  return controller;
}

test('omp observer, files, helper, normalizer and projector: only the Spark session reaches the card', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sparkdash-omp-e2e-'));
  await fs.chmod(root, 0o700);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const a = await runOmpSession(root, 'omp-A', sparkModel);
  const b = await runOmpSession(root, 'omp-B', cloudModel);

  const adapter = await loadOmp({ stateDir: path.join(root, 'omp-sparkdash-occupancy'), now: NOW });
  assert.equal(adapter.coverage, 'supported');
  assert.equal(adapter.rows.length, 2);

  const payload = normalizeOccupancyPayload({
    schemaVersion: 1,
    observedAt: NOW(),
    adapters: { omp: { coverage: adapter.coverage, stale: adapter.stale, rows: adapter.rows.length, error: adapter.error } },
    rows: adapter.rows,
  });
  assert.equal(payload.rows.length, 2);
  assert.equal(payload.rows[0].harness, 'omp');

  const out = projectOccupancy({
    helpers: [helper],
    caches: new Map([['workstation', payload]]),
    sparks: [spark],
    now: NOW(),
    maxAgeMs: 12 * 3600_000,
    endpoints,
  });
  const cards = Object.entries(out.bySpark).flatMap(([id, ports]) => Object.entries(ports).map(([port, rows]) => ({ id, port, rows })));
  assert.equal(cards.length, 1);
  assert.equal(cards[0].id, 'dgx-spark');
  assert.equal(cards[0].port, '8000');
  assert.equal(cards[0].rows.length, 1);
  assert.equal(cards[0].rows[0].source, 'omp');
  assert.equal(cards[0].rows[0].badge, 'generating');
  assert.equal(cards[0].rows[0].routingProvenance, 'omp-destination');
  assert.equal(out.unmapped, 1);
  assert.equal(JSON.stringify(out).includes('omp-B'), false);

  await a.stop();
  await b.stop();
});

test('new oh-my-pi routes are rejected and legacy omp routes are stripped on read', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sparkdash-omp-sources-'));
  const helpersFile = path.join(root, 'occupancy-helpers.json');
  const prev = process.env.OCCUPANCY_HELPERS_JSON_PATH;
  process.env.OCCUPANCY_HELPERS_JSON_PATH = helpersFile;
  t.after(async () => {
    if (prev === undefined) delete process.env.OCCUPANCY_HELPERS_JSON_PATH;
    else process.env.OCCUPANCY_HELPERS_JSON_PATH = prev;
    await fs.rm(root, { recursive: true, force: true });
  });

  await fs.writeFile(helpersFile, JSON.stringify({
    helpers: [{
      id: 'workstation',
      label: 'Workstation',
      url: 'http://127.0.0.1:8790/occupancy',
      enabled: true,
      harnesses: ['omp'],
      routes: [{ harness: 'omp', sparkId: 'dgx-spark', port: 8000 }],
    }],
  }));

  const loaded = loadHelpers();
  assert.equal(loaded.length, 1);
  assert.deepEqual(loaded[0].routes, []);

  assert.throws(() => replaceHelpers([{
    id: 'workstation',
    label: 'Workstation',
    url: 'http://127.0.0.1:8790/occupancy',
    enabled: true,
    harnesses: ['omp'],
    routes: [{ harness: 'omp', sparkId: 'dgx-spark', port: 8000 }],
  }], { sparks: [spark] }), /oh-my-pi routes/);
});
