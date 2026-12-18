import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerOmpObserver, createOmpPublisherState } from '../index.js';
import { createOmpFileWriter } from '../writer.js';

const SPARK = { provider: 'local', id: 'example-model', api: 'openai-completions', baseUrl: 'http://192.0.2.10:8000/v1' };
const CLOUD = { provider: 'openai', id: 'cloud-model', api: 'openai-responses', baseUrl: 'https://chatgpt.com/backend-api' };

function fixture(shared = createOmpPublisherState(), writer) {
  const hooks = new Map(), writes = [], timers = new Set();
  let now = 1_800_000_000_000;
  const schedule = (fn, ms, repeat = false) => {
    const task = { fn, due: now + ms, ms, repeat }; timers.add(task);
    return () => timers.delete(task);
  };
  const ctx = {
    cwd: '/fixture/shared',
    sessionManager: {
      getSessionId: () => 'fixture-session',
      getSessionName: () => 'Fixture',
      getSessionFile: () => { throw Error('Forbidden history'); },
      getEntries: () => { throw Error('Forbidden content'); },
    },
    model: new Proxy(SPARK, { get(o, k) { if (Object.hasOwn(o, k)) return o[k]; throw Error('Forbidden model field'); } }),
  };
  const controller = registerOmpObserver({ on: (name, fn) => hooks.set(name, fn) }, {
    shared, now: () => now, schedule,
    writer: writer || { write: value => { writes.push(value); } },
  });
  const emit = (name, event, overrideCtx = ctx) => hooks.get(name)(event ?? (name === 'message_end' ? { message: { role: 'assistant' } } : {}), overrideCtx);
  const tick = ms => {
    const target = now + ms;
    for (;;) {
      const task = [...timers].filter(t => t.due <= target).sort((a, b) => a.due - b.due)[0];
      if (!task) break;
      now = task.due;
      if (task.repeat) task.due += task.ms; else timers.delete(task);
      task.fn();
    }
    now = target;
  };
  const beginProvider = (model = SPARK) => {
    emit('session_start');
    emit('before_provider_request', new Proxy({}, { get() { throw Error('Forbidden payload'); } }));
    emit('provider_stream_event', new Proxy({ provider: model.provider, model: model.id, api: model.api }, {
      get(o, k) { if (Object.hasOwn(o, k)) return o[k]; throw Error('Forbidden stream data'); },
    }));
  };
  return { hooks, writes, timers, ctx, controller, emit, tick, beginProvider, shared };
}

test('registration is inert and registers only the approved hooks', () => {
  const f = fixture();
  assert.equal(f.hooks.size, 19);
  assert.equal(f.writes.length, 0);
  assert.equal(f.timers.size, 0);
  assert.equal(f.controller.snapshot(), null);
});

test('only the project folder name is published, never the absolute path', async () => {
  const f = fixture();
  f.ctx.cwd = '/home/alice/private-projects/app';
  f.beginProvider(); f.tick(250);
  assert.equal(f.controller.snapshot().cwd, 'app');
  assert.equal(JSON.stringify(f.writes).includes('/home/alice'), false);
  f.ctx.cwd = '/home/alice/private-projects/renamed';
  f.emit('session_info_changed'); f.tick(250);
  assert.equal(f.controller.snapshot().cwd, 'renamed');
  assert.equal(JSON.stringify(f.writes).includes('/home/alice'), false);
  for (const [cwd, want] of [['C:\\Users\\alice\\proj\\', 'proj'], ['/', ''], ['', '']]) {
    f.ctx.cwd = cwd; f.emit('session_info_changed');
    assert.equal(f.controller.snapshot().cwd, want, JSON.stringify(cwd));
  }
  await f.controller.stop();
});

test('standard omp lifecycle hooks drive phase, requestOpen, destination, and deltas without provider hooks', async () => {
  const f = fixture();
  f.emit('session_start');
  assert.equal(f.controller.snapshot().phase, 'idle');
  assert.equal(f.controller.snapshot().requestOpen, false);
  assert.equal(f.controller.snapshot().destinationEvidence, 'none');

  f.emit('before_agent_start');
  assert.equal(f.controller.snapshot().phase, 'requesting');
  assert.equal(f.controller.snapshot().requestOpen, true);
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  assert.equal(f.controller.snapshot().requestDestination.baseUrl, 'http://192.0.2.10:8000/v1');

  f.emit('agent_start');
  f.emit('turn_start');
  f.emit('message_start', { message: { role: 'user' } });
  assert.equal(f.controller.snapshot().phase, 'requesting');

  f.emit('message_start', { message: { role: 'assistant' } });
  assert.equal(f.controller.snapshot().phase, 'receiving');
  assert.equal(f.controller.snapshot().lastDeltaAt, null);

  f.tick(15);
  f.emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
  assert.equal(f.controller.snapshot().lastDeltaAt, 1_800_000_000_015);
  assert.equal(f.controller.snapshot().phase, 'receiving');

  f.emit('message_end', { message: { role: 'assistant' } });
  assert.equal(f.controller.snapshot().requestOpen, false);
  assert.equal(f.controller.snapshot().lastDeltaAt, null);
  assert.equal(f.controller.snapshot().phase, 'unknown');

  f.emit('tool_execution_start', { toolCallId: 't1' });
  assert.equal(f.controller.snapshot().phase, 'tools');
  f.emit('tool_execution_end', { toolCallId: 't1' });
  assert.equal(f.controller.snapshot().phase, 'unknown');

  f.emit('agent_end', { willContinue: true });
  assert.equal(f.controller.snapshot().phase, 'unknown');

  f.emit('turn_start');
  f.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta' } });
  assert.equal(f.controller.snapshot().phase, 'receiving');
  assert.equal(f.controller.snapshot().requestOpen, true);

  f.emit('agent_end', { willContinue: false });
  assert.equal(f.controller.snapshot().phase, 'idle');
  assert.equal(f.controller.snapshot().requestOpen, false);
  assert.equal(f.controller.snapshot().lastDeltaAt, null);
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  await f.controller.stop();
});

test('child subagents (agentKind === "sub") never clobber the parent session row', async () => {
  const f = fixture();
  f.emit('session_start');
  f.emit('before_agent_start');
  f.emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
  const parentSnap = f.controller.snapshot();
  assert.equal(parentSnap.sessionId, 'fixture-session');
  assert.equal(parentSnap.phase, 'receiving');

  const subCtx = {
    agentKind: 'sub',
    cwd: '/secret/subagent-dir',
    sessionManager: {
      getSessionId: () => 'subagent-session',
      getSessionName: () => 'Subagent',
    },
    model: CLOUD,
  };
  f.emit('session_start', {}, subCtx);
  f.emit('session_switch', {}, subCtx);
  f.emit('model_select', { model: CLOUD }, subCtx);
  f.emit('tool_execution_start', { toolCallId: 'sub-tool' }, subCtx);
  f.emit('agent_end', { willContinue: false }, subCtx);
  await f.emit('session_shutdown', {}, subCtx);

  const after = f.controller.snapshot();
  assert.equal(after.sessionId, 'fixture-session');
  assert.equal(after.cwd, 'shared');
  assert.equal(after.phase, 'receiving');
  assert.equal(after.selection.model, 'example-model');
  await f.controller.stop();
});

test('session_switch and session_branch update session identity and revoke prior destination', async () => {
  const f = fixture();
  f.emit('session_start');
  f.emit('before_agent_start');
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');

  const switchedCtx = {
    cwd: '/work/next-project',
    sessionManager: { getSessionId: () => 'switched-session', getSessionName: () => 'Switched' },
    model: CLOUD,
  };
  f.emit('session_switch', { reason: 'resume' }, switchedCtx);
  assert.equal(f.controller.snapshot().sessionId, 'switched-session');
  assert.equal(f.controller.snapshot().title, 'Switched');
  assert.equal(f.controller.snapshot().cwd, 'next-project');
  assert.equal(f.controller.snapshot().phase, 'idle');
  assert.equal(f.controller.snapshot().requestOpen, false);
  assert.equal(f.controller.snapshot().destinationEvidence, 'none');
  assert.equal(f.controller.snapshot().selection.model, 'cloud-model');

  const branchedCtx = {
    cwd: '/work/branched-project',
    sessionManager: { getSessionId: () => 'branched-session', getSessionName: () => 'Branched' },
    model: SPARK,
  };
  f.emit('session_branch', { reason: 'fork' }, branchedCtx);
  assert.equal(f.controller.snapshot().sessionId, 'branched-session');
  assert.equal(f.controller.snapshot().cwd, 'branched-project');
  assert.equal(f.controller.snapshot().selection.model, 'example-model');
  await f.controller.stop();
});

test('optional provider hooks verify destination and block overlapping provider requests', async () => {
  const f = fixture();
  f.beginProvider();
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  f.emit('before_provider_request', {});
  f.emit('provider_stream_event', { provider: SPARK.provider, model: SPARK.id, api: SPARK.api });
  assert.equal(f.controller.snapshot().requestDestination, null);
  f.emit('agent_settled');
  f.emit('before_provider_request', {});
  f.emit('provider_stream_event', { provider: SPARK.provider, model: SPARK.id, api: SPARK.api });
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  await f.controller.stop();
});

test('hybrid turn_start followed by before_provider_request transitions cleanly without false blocking', async () => {
  const f = fixture();
  f.emit('session_start');
  f.emit('turn_start');
  f.emit('before_provider_request', {});
  f.emit('provider_stream_event', { provider: SPARK.provider, model: SPARK.id, api: SPARK.api });
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  assert.equal(f.controller.snapshot().phase, 'receiving');
  await f.controller.stop();
});

test('omp 19.7.1 sequence without provider_stream_event verifies destination on message_start when matched', async () => {
  const f = fixture();
  f.emit('session_start');
  f.emit('before_agent_start');
  f.emit('agent_start');
  f.emit('turn_start');
  f.emit('before_provider_request', {});
  assert.equal(f.controller.snapshot().phase, 'requesting');
  assert.equal(f.controller.snapshot().destinationEvidence, 'none');

  f.emit('after_provider_response', { status: 200 });
  f.emit('message_start', {
    message: {
      role: 'assistant',
      provider: SPARK.provider,
      model: SPARK.id,
      api: SPARK.api,
      content: [{ type: 'text', text: 'FORBIDDEN-CONTENT' }],
    },
  });
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  assert.equal(f.controller.snapshot().requestDestination.baseUrl, SPARK.baseUrl);
  assert.equal(f.controller.snapshot().phase, 'receiving');
  assert.equal(JSON.stringify(f.controller.snapshot()).includes('FORBIDDEN-CONTENT'), false);

  f.tick(20);
  f.emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
  assert.equal(f.controller.snapshot().lastDeltaAt, 1_800_000_000_020);

  f.emit('message_end', { message: { role: 'assistant' } });
  assert.equal(f.controller.snapshot().requestOpen, false);
  assert.equal(f.controller.snapshot().lastDeltaAt, null);

  f.emit('agent_end', { willContinue: false });
  assert.equal(f.controller.snapshot().phase, 'idle');
  assert.equal(f.controller.snapshot().destinationEvidence, 'provider-matched');
  await f.controller.stop();
});

test('omp 19.7.1 sequence blocks and revokes destination on message_start when dispatched tuple mismatches', async () => {
  const f = fixture();
  f.emit('session_start');
  f.emit('before_agent_start');
  f.emit('agent_start');
  f.emit('turn_start');
  f.emit('before_provider_request', {});
  f.emit('after_provider_response', { status: 200 });
  f.emit('message_start', {
    message: {
      role: 'assistant',
      provider: CLOUD.provider,
      model: CLOUD.id,
      api: CLOUD.api,
    },
  });
  assert.equal(f.controller.snapshot().destinationEvidence, 'none');
  assert.equal(f.controller.snapshot().requestDestination, null);
  assert.equal(f.controller.snapshot().phase, 'unknown');

  f.tick(20);
  f.emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
  assert.equal(f.controller.snapshot().lastDeltaAt, null);

  f.emit('message_end', { message: { role: 'assistant' } });
  f.emit('agent_end', { willContinue: false });
  assert.equal(f.controller.snapshot().phase, 'idle');
  assert.equal(f.controller.snapshot().destinationEvidence, 'none');
  await f.controller.stop();
});

test('a model switch revokes the destination, and a heartbeat never renews recency', async () => {
  const f = fixture(); f.beginProvider();
  f.emit('message_update', { assistantMessageEvent: { type: 'text_delta' } });
  const before = f.controller.snapshot();
  f.tick(5000);
  assert.equal(f.controller.snapshot().updatedAt, before.updatedAt);
  assert.equal(f.controller.snapshot().lastDeltaAt, before.lastDeltaAt);
  assert.ok(f.controller.snapshot().sequence > before.sequence);
  f.emit('model_select');
  assert.equal(f.controller.snapshot().requestDestination, null);
  await f.controller.stop();
});

test('coalescing writes once per window and a reload keeps publisher identity', async () => {
  const one = fixture(); one.beginProvider();
  for (let i = 0; i < 1000; i++) one.emit('message_update', { assistantMessageEvent: { type: 'thinking_delta' } });
  assert.equal(one.writes.length, 0);
  one.tick(250); await one.controller.flush();
  assert.equal(one.writes.length, 1);
  const before = one.writes.at(-1);
  const two = fixture(one.shared); two.emit('session_start'); two.tick(250); await two.controller.flush();
  assert.equal(one.timers.size, 0);
  assert.equal(two.controller.snapshot().publisherId, before.publisherId);
  assert.ok(two.controller.snapshot().sequence > before.sequence);
  assert.equal(two.controller.snapshot().requestDestination, null);
  await two.controller.stop();
});

test('a hung write cannot block shutdown, and faults never escape a hook', async () => {
  let release;
  const never = new Promise(resolve => { release = resolve; });
  let first = true;
  const f = fixture(undefined, { write: async () => { if (first) { first = false; await never; } } });
  f.beginProvider(); f.tick(250); await Promise.resolve();
  const stopped = f.controller.stop(); f.tick(2000); await stopped;
  assert.equal(f.controller.snapshot(), null);
  assert.equal(f.timers.size, 0);
  release(); await f.controller.flush();
  Object.defineProperty(f.ctx, 'model', { get() { throw Error('Private failure text'); } });
  assert.doesNotThrow(() => f.emit('before_provider_request'));
});

test('the private writer publishes atomically and removes only its own record', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sparkdash-omp-writer-'));
  await fs.chmod(root, 0o700);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const id = '00000000-0000-4000-8000-000000000001';
  const writer = createOmpFileWriter({ runtimeDir: root, publisherId: id });
  const dir = path.join(root, 'omp-sparkdash-occupancy');
  await assert.rejects(fs.stat(dir), { code: 'ENOENT' });
  await writer.write({ schemaVersion: 1, publisherId: id, sequence: 1 });
  const file = path.join(dir, `${id}.json`);
  assert.equal((await fs.stat(dir)).mode & 0o777, 0o700);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.writeFile(path.join(dir, 'other.json'), 'fixture', { mode: 0o600 });
  await writer.write(null);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal(await fs.readFile(path.join(dir, 'other.json'), 'utf8'), 'fixture');
  assert.throws(() => createOmpFileWriter({ runtimeDir: root, publisherId: '../escape' }), /oh-my-pi occupancy metadata unavailable/);
});

test('the default writer composes with the real scheduler and removes the file on shutdown', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sparkdash-omp-native-'));
  await fs.chmod(root, 0o700);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const hooks = new Map();
  const controller = registerOmpObserver({ on: (kind, fn) => hooks.set(kind, fn) }, { runtimeDir: root });
  const { ctx } = fixture();
  hooks.get('session_start')({}, ctx);
  await controller.flush();
  const dir = path.join(root, 'omp-sparkdash-occupancy');
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  const data = JSON.parse(await fs.readFile(path.join(dir, files[0]), 'utf8'));
  assert.equal(data.sessionId, 'fixture-session');
  assert.equal(data.cwd, 'shared', 'the file holds the folder name, not /fixture/shared');
  assert.equal(data.destinationEvidence, 'none');
  assert.equal((await fs.stat(path.join(dir, files[0]))).mode & 0o777, 0o600);
  await hooks.get('session_shutdown')({}, ctx);
  assert.deepEqual(await fs.readdir(dir), []);
});
