import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPrime, mapPrimeSession, folderName, runPrimeCli, defaultPrimeBin, PRIME_POLL_MS, PRIME_TIMEOUT_MS } from './primeAdapter.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = path.join(HERE, '__fixtures__', 'prime', 'list-0.10.5.json');
const MODELS = path.join(HERE, '__fixtures__', 'prime', 'models.json');
const SOCKET = '/tmp/prime-agent-1001/daemon.sock';
const BIN = '/home/user/.local/bin/prime-agent';

const listing = () => JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const socket = { isSocket: () => true };
const calls = { stat: [], run: [] };

function harness({ sessions, runKind = 'ok', stat = socket, models = {} } = {}) {
  const docs = sessions || listing().sessions;
  calls.stat = [];
  calls.run = [];
  const state = {};
  return {
    state,
    read: (over = {}) => loadPrime({
      bin: BIN,
      socket: SOCKET,
      stat: (file) => { calls.stat.push(file); if (stat === null) throw Object.assign(new Error('missing'), { code: 'ENOENT' }); return stat; },
      statModels: models.stat || (() => ({ mtimeMs: 1, size: 966 })),
      readModels: models.read || (() => fs.readFileSync(MODELS, 'utf8')),
      modelsPath: models.path || '/tmp/prime-agent-1001/config/models.json',
      run: async (bin, args, opts) => {
        calls.run.push({ bin, args, opts });
        if (runKind !== 'ok') return { kind: runKind };
        return { kind: 'ok', stdout: JSON.stringify({ sessions: docs }) };
      },
      state,
      ...over,
    }),
  };
}

test('a daemon-hosted Spark session becomes one row keyed by sessionId with folder, model and ISO time', async () => {
  const h = harness();
  const out = await h.read();
  assert.equal(out.coverage, 'supported');
  assert.equal(out.rows.length, 5);
  const spark = out.rows.find((r) => r.agent === 'spark-tf/qwen3.8-flash-next-tensorfold');
  assert.ok(spark);
  assert.equal(spark.harness, 'prime');
  assert.equal(spark.sessionId, '01a1f8c8-6005-74fc-bfa4-fbcddb0d3f09');
  assert.equal(spark.cwd, 'atlas-project');
  assert.equal(spark.provider, 'spark-tf');
  assert.equal(spark.model, 'qwen3.8-flash-next-tensorfold');
  assert.equal(spark.updatedAt, '2026-11-20T12:41:56.935Z');
  assert.equal(new Date(spark.updatedAt).toISOString(), spark.updatedAt);
});

test('Prime streaming is generating and a live session that is not streaming is idle', async () => {
  const docs = listing().sessions;
  const streaming = { ...docs[0], isStreaming: true, isSessionActive: true };
  const idle = { ...docs[1], isStreaming: false, isSessionActive: false };
  const out = await harness({ sessions: [streaming, idle] }).read();
  const byId = Object.fromEntries(out.rows.map((r) => [r.sessionId, r]));
  assert.equal(byId[streaming.sessionId].activity, 'generating');
  assert.equal(byId[idle.sessionId].activity, 'idle');
  // A turn in flight is not what makes a row: both are rows, only one is generating.
  for (const row of out.rows) assert.equal(row.activityProvenance, 'native');
});

test('a session the daemon does not host is never a row, even with a turn in flight', async () => {
  const saved = { ...listing().sessions[0], isStreaming: true, isSessionActive: true };
  delete saved.workerState;
  const out = await harness({ sessions: [listing().sessions[1], saved] }).read();
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows.some((r) => r.sessionId === saved.sessionId), false);
});

test('first message, session name, transcript path, usage and absolute paths never cross', async () => {
  const session = {
    ...listing().sessions[0],
    firstMessage: 'FIXTURE-CONTENT-CANARY prompt text',
    sessionName: 'FIXTURE-CONTENT-CANARY session name',
    sessionFile: '/FIXTURE-CONTENT-CANARY/sessions/raw.jsonl',
    usage: { input: 1, output: 2, costTotal: 3 },
    cwd: '/home/user/codebase/FIXTURE-CONTENT-CANARY-project/',
    toolUseCount: 9,
  };
  const out = await harness({ sessions: [session] }).read();
  assert.equal(out.rows.length, 1);
  const row = out.rows[0];
  assert.equal(row.cwd, 'FIXTURE-CONTENT-CANARY-project');
  assert.equal(row.title, '');
  const serialized = JSON.stringify(out);
  for (const canary of ['FIXTURE-CONTENT-CANARY prompt', 'FIXTURE-CONTENT-CANARY session name',
    'sessions/raw.jsonl', '/home/user/codebase', 'costTotal', 'toolUseCount', '/FIXTURE-CONTENT-CANARY/']) {
    assert.equal(serialized.includes(canary), false, `row leaked ${canary}`);
  }
  assert.deepEqual(Object.keys(row).sort(), ['activity', 'activityProvenance', 'agent', 'baseUrl', 'cwd',
    'harness', 'model', 'provider', 'sessionId', 'title', 'updatedAt']);
});

test('the folder field is the last path segment on every separator', () => {
  assert.equal(folderName('/home/user/codebase/sparkdash-prime-agent'), 'sparkdash-prime-agent');
  assert.equal(folderName('/home/user/codebase/Folder/'), 'Folder');
  assert.equal(folderName('C:\\Users\\pi\\Project'), 'Project');
  assert.equal(folderName('/'), '');
  assert.equal(folderName(null), '');
  assert.equal(folderName(`/${'a'.repeat(500)}`).length, 200);
});

test('a missing or unconfigured daemon socket reports unavailable and never runs the CLI', async () => {
  const gone = harness({ stat: null });
  const out = await gone.read();
  assert.equal(out.coverage, 'unavailable');
  assert.equal(out.error, 'Prime daemon is not running');
  assert.deepEqual(out.rows, []);
  assert.equal(calls.run.length, 0);
  assert.deepEqual(calls.stat, [SOCKET]);

  const unset = harness();
  const noSocket = await unset.read({ socket: '' });
  assert.equal(noSocket.coverage, 'unavailable');
  assert.equal(noSocket.error, 'Prime daemon socket is not configured');
  assert.equal(calls.run.length, 0);
});

test('one execFile per poll: the configured binary, the plain listing and the daemon socket', async () => {
  await harness().read();
  assert.equal(calls.run.length, 1);
  const [call] = calls.run;
  assert.equal(call.bin, BIN);
  assert.deepEqual(call.args, ['list', '--json', '--daemon-socket', SOCKET]);
  // Saved sessions are excluded by the plain listing, never filtered afterwards.
  assert.equal(call.args.includes('--all'), false);
});

test('an unknown session shape is skipped and the rest of the poll still lands', async () => {
  const docs = [
    { ...listing().sessions[0], sessionId: 'not-a-uuid' },
    { ...listing().sessions[1], isStreaming: 'yes' },
    { ...listing().sessions[2], model: null },
    { ...listing().sessions[3], lastActivityAt: 'yesterday-ish' },
    { ...listing().sessions[4] },
  ];
  const out = await harness({ sessions: docs }).read();
  assert.equal(out.coverage, 'supported');
  assert.deepEqual(out.rows.map((r) => r.sessionId), [listing().sessions[4].sessionId]);
});

test('a listing without the expected top level is a closed-schema failure, not a partial read', async () => {
  const h = harness();
  const out = await h.read({
    run: async () => ({ kind: 'ok', stdout: JSON.stringify({ agents: [] }) }),
  });
  assert.equal(out.coverage, 'unavailable');
  assert.equal(out.error, 'Prime listing is malformed');
  assert.deepEqual(out.rows, []);
});

test('the adapter polls slower than Pi and bounds every run', () => {
  assert.equal(PRIME_POLL_MS, 5_000);
  assert.equal(PRIME_TIMEOUT_MS, 3_000);
});

test('mapping is pure: the same listing yields identical rows twice', async () => {
  const a = await harness().read();
  const b = await harness().read();
  assert.deepEqual(a.rows, b.rows);
  assert.equal(mapPrimeSession(null), null);
});

test('a run of failures keeps the last good rows for two polls, then reports unavailable', async () => {
  let failing = false;
  const state = {};
  const read = () => loadPrime({
    bin: BIN,
    socket: SOCKET,
    stat: () => socket,
    run: async () => (failing ? { kind: 'exit' } : { kind: 'ok', stdout: JSON.stringify({ sessions: listing().sessions }) }),
    state,
  });
  const good = await read();
  assert.equal(good.coverage, 'supported');
  assert.equal(good.rows.length, 5);

  failing = true;
  const first = await read();
  assert.equal(first.coverage, 'partial');
  assert.equal(first.stale, true);
  assert.equal(first.error, 'Prime CLI exited non-zero');
  assert.equal(first.rows.length, 5, 'one hiccup must not blank the card');
  const second = await read();
  assert.equal(second.coverage, 'partial');
  assert.equal(second.rows.length, 5);
  const third = await read();
  assert.equal(third.coverage, 'unavailable');
  assert.equal(third.stale, false);
  assert.deepEqual(third.rows, []);
  assert.equal(state.failures, 3);

  failing = false;
  const recovered = await read();
  assert.equal(recovered.coverage, 'supported');
  assert.equal(recovered.rows.length, 5);
  assert.equal(state.failures, 0);
});

// --- Task 1.3: the base URL comes from Prime's own models.json ---------------

const modelsDoc = () => fs.readFileSync(MODELS, 'utf8');

test('each row takes its provider address from Prime models.json', async () => {
  const sessions = [
    { ...listing().sessions[0], model: { ...listing().sessions[0].model, provider: 'spark-tf', id: 'qwen3.8-flash-next-tensorfold' } },
    { ...listing().sessions[1], model: { ...listing().sessions[1].model, provider: 'openai-codex', id: 'gpt-5.6-luna' } },
  ];
  const out = await harness({ sessions }).read();
  const byProvider = Object.fromEntries(out.rows.map((r) => [r.provider, r.baseUrl]));
  assert.equal(byProvider['spark-tf'], 'http://172.17.0.1:8001/v1');
  assert.equal(byProvider['openai-codex'], 'https://chatgpt.com/backend-api');
});

test('an address is canonicalised: host lowercased, trailing slash dropped, userinfo stripped, query refused', async () => {
  const doc = JSON.parse(modelsDoc());
  doc.providers['spark-tf'].baseUrl = 'HTTP://user:secret@172.17.0.1:8001/v1/';
  doc.providers['openai-codex'].baseUrl = 'https://chatgpt.com/backend-api?key=secret';
  const sessions = [
    { ...listing().sessions[0], model: { ...listing().sessions[0].model, provider: 'spark-tf' } },
    { ...listing().sessions[1], model: { ...listing().sessions[1].model, provider: 'openai-codex' } },
  ];
  const out = await harness({ sessions, models: { read: () => JSON.stringify(doc) } }).read();
  const byProvider = Object.fromEntries(out.rows.map((r) => [r.provider, r.baseUrl]));
  assert.equal(byProvider['spark-tf'], 'http://172.17.0.1:8001/v1');
  assert.equal(byProvider['openai-codex'], null);
  assert.equal(JSON.stringify(out).includes('secret'), false);
});

test('a provider with no address in Prime models.json leaves its row unplaced on every card', async () => {
  const doc = JSON.parse(modelsDoc());
  delete doc.providers['spark-tf'].baseUrl;
  const out = await harness({ models: { read: () => JSON.stringify(doc) } }).read();
  assert.equal(out.coverage, 'supported');
  assert.equal(out.rows.length, 5);
  const spark = out.rows.find((r) => r.provider === 'spark-tf');
  assert.equal(spark.baseUrl, null);
  // The other provider in the recorded listing is `omniroute`, which the minimal fixture omits.
  for (const row of out.rows.filter((r) => r.provider === 'omniroute')) assert.equal(row.baseUrl, null);
  const withAddress = await harness({ sessions: [{ ...listing().sessions[0], model: { ...listing().sessions[0].model, provider: 'openai-codex' } }] }).read();
  assert.equal(withAddress.rows[0].baseUrl, 'https://chatgpt.com/backend-api');
});

test('an unreadable, malformed or oversize model configuration never fails the poll', async () => {
  for (const models of [
    { stat: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); } },
    { read: () => 'not json' },
    { read: () => JSON.stringify({ providers: [] }) },
    { stat: () => ({ mtimeMs: 1, size: 64 * 1024 * 1024 + 1 }) },
    { read: () => { throw new Error('EACCES'); } },
  ]) {
    const out = await harness({ models }).read();
    assert.equal(out.coverage, 'supported', 'rows are still reported');
    assert.equal(out.rows.length, 5);
    for (const row of out.rows) assert.equal(row.baseUrl, null);
  }
});

test('models.json is parsed once per (mtime, size) and re-read when it changes', async () => {
  let reads = 0;
  let stamp = { mtimeMs: 1, size: 966 };
  const h = harness({
    models: {
      stat: () => stamp,
      read: () => { reads += 1; return modelsDoc(); },
    },
  });
  await h.read();
  await h.read();
  await h.read();
  assert.equal(reads, 1);
  stamp = { mtimeMs: 2, size: 966 };
  await h.read();
  assert.equal(reads, 2);
  stamp = { mtimeMs: 2, size: 967 };
  await h.read();
  assert.equal(reads, 3);
});

// --- Task 1.4: a failing Prime source fails closed, with real child processes --

const marker = () => path.join(os.tmpdir(), `prime-probe-${process.pid}-${Math.random().toString(16).slice(2)}`);

test('a hanging CLI is stopped with SIGTERM and reported as a timeout', async () => {
  const file = marker();
  const script = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(file)}, 'term'); process.exit(0); });
    setTimeout(() => {}, 60000);`;
  const started = Date.now();
  const result = await runPrimeCli(process.execPath, ['-e', script], { timeoutMs: 200, killGraceMs: 2000 });
  const elapsed = Date.now() - started;
  assert.equal(result.kind, 'timeout');
  assert.equal(fs.existsSync(file), true, 'the child was never asked to stop');
  fs.rmSync(file, { force: true });
  assert.equal(elapsed < 2000, true, `stopping took ${elapsed} ms`);
});

test('a child that ignores SIGTERM is killed after the grace period, not before', async () => {
  const script = `process.on('SIGTERM', () => { /* ignore */ }); setTimeout(() => {}, 60000);`;
  const started = Date.now();
  const result = await runPrimeCli(process.execPath, ['-e', script], { timeoutMs: 200, killGraceMs: 300 });
  const elapsed = Date.now() - started;
  assert.equal(result.kind, 'timeout');
  assert.equal(elapsed >= 450, true, `SIGKILL came too early: ${elapsed} ms`);
  assert.equal(elapsed < 5000, true, `SIGKILL never landed: ${elapsed} ms`);
});

test('an abort signal kills an in-flight CLI and reports it as aborted, not as a failure kind', async () => {
  const file = marker();
  const script = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(file)}, 'term'); process.exit(0); });
    setTimeout(() => {}, 60000);`;
  const controller = new AbortController();
  const pending = runPrimeCli(process.execPath, ['-e', script], { timeoutMs: 60000, killGraceMs: 2000, signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 200));
  controller.abort();
  const result = await pending;
  assert.equal(result.kind, 'aborted');
  assert.equal(fs.existsSync(file), true, 'the child was never asked to stop');
  fs.rmSync(file, { force: true });
});

test('an already-aborted signal never spawns the CLI at all', async () => {
  const file = marker();
  const script = `require('node:fs').writeFileSync(${JSON.stringify(file)}, 'ran');`;
  const controller = new AbortController();
  controller.abort();
  const result = await runPrimeCli(process.execPath, ['-e', script], { timeoutMs: 5000, signal: controller.signal });
  assert.equal(result.kind, 'aborted');
  assert.equal(fs.existsSync(file), false, 'the child ran despite the abort');
});

test('loadPrime forwards the abort signal to the CLI run and honours an aborted poll', async () => {
  const controller = new AbortController();
  const h = harness();
  await h.read({ signal: controller.signal });
  assert.equal(calls.run.length, 1);
  assert.equal(calls.run[0].opts.signal, controller.signal, 'the signal never reached the CLI run');

  const aborted = new AbortController();
  aborted.abort();
  const h2 = harness();
  const out = await h2.read({ signal: aborted.signal });
  assert.equal(calls.run.length, 0, 'an aborted poll must not exec the CLI');
  assert.equal(out.coverage, 'unavailable');
  assert.equal(out.error, null);
  assert.equal(out.rows.length, 0);

  // A poll the helper closed mid-flight is discarded, not counted as a failure.
  const h3 = harness({ runKind: 'aborted' });
  const closed = await h3.read();
  assert.equal(closed.coverage, 'unavailable');
  assert.equal(closed.error, null);
  assert.equal(h3.state.failures, undefined, 'an aborted poll must not degrade the failure count');
});

test('a non-zero exit, a missing binary and an oversize output are separate kinds', async () => {
  assert.equal((await runPrimeCli(process.execPath, ['-e', 'process.exit(3)'], { timeoutMs: 5000 })).kind, 'exit');
  assert.equal((await runPrimeCli('/nonexistent/prime-agent', ['list'], { timeoutMs: 5000 })).kind, 'missing');
  const big = `process.stdout.write('x'.repeat(200000));`;
  assert.equal((await runPrimeCli(process.execPath, ['-e', big], { timeoutMs: 5000, maxBytes: 1024 })).kind, 'truncated');
});

test('no shell is involved: a binary path with shell metacharacters is a missing binary', async () => {
  const victim = marker();
  const result = await runPrimeCli(`/bin/echo; touch ${victim}`, ['list'], { timeoutMs: 2000 });
  assert.equal(result.kind, 'missing');
  assert.equal(fs.existsSync(victim), false);
});

test('an error stream is never carried back, and a malformed listing never echoes its output', async () => {
  const script = `process.stderr.write('FIXTURE-CONTENT-CANARY stderr'); process.exit(9);`;
  const raw = await runPrimeCli(process.execPath, ['-e', script], { timeoutMs: 5000 });
  assert.equal(raw.kind, 'exit');
  assert.deepEqual(Object.keys(raw), ['kind']);

  const canary = JSON.stringify({ sessions: 'FIXTURE-CONTENT-CANARY first messages live here' });
  const out = await harness().read({ run: async () => ({ kind: 'ok', stdout: canary }) });
  assert.equal(out.coverage, 'unavailable');
  assert.equal(out.error, 'Prime listing is malformed');
  assert.equal(JSON.stringify(out).includes('FIXTURE-CONTENT-CANARY'), false);
  assert.equal(JSON.stringify(out).includes('firstMessage'), false);
});

test('every failure mode is a result object: the adapter never throws into the refresh loop', async () => {
  const modes = [
    { socket: '' },
    { stat: () => { throw new Error('boom'); } },
    { stat: () => ({ isSocket: () => false }) },
    { run: async () => ({ kind: 'timeout' }) },
    { run: async () => ({ kind: 'missing' }) },
    { run: async () => ({ kind: 'truncated' }) },
    { run: async () => ({ kind: 'exit' }) },
    { run: async () => ({ kind: 'ok', stdout: '' }) },
    { run: async () => ({ kind: 'ok', stdout: '{"sessions":null}' }) },
    { models: { read: () => { throw new Error('models blew up'); } } },
  ];
  for (const mode of modes) {
    const out = await harness().read(mode).catch((err) => ({ threw: String(err) }));
    assert.equal(out.threw, undefined, `mode threw: ${JSON.stringify(Object.keys(mode))}`);
    assert.ok(['unavailable', 'partial', 'supported'].includes(out.coverage));
    if (out.coverage !== 'supported') assert.equal(typeof out.error, 'string');
    // No internal error text ever becomes the reported kind.
    assert.equal(String(out.error).includes('boom'), false);
    assert.equal(String(out.error).includes('blew up'), false);
  }
});

// The binary default must fit any host, not the one this was written on.
test('the default Prime binary is resolved from the caller, never from a host path', () => {
  assert.equal(defaultPrimeBin({ HOME: '/home/user' }), '/home/user/.local/bin/prime-agent');
  assert.equal(defaultPrimeBin({ HOME: '' }), path.join(os.homedir(), '.local', 'bin', 'prime-agent'));
  assert.equal(defaultPrimeBin({ HOME: 'relative/home' }), 'prime-agent');
});
