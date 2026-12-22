import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { snapshotDockerRank } from '../DockerRecoveryProbe.js';

const id = 'a'.repeat(64);
const launch = 'b'.repeat(64);
const competing = 'c'.repeat(64);
const boot = 1_784_000_000;
const startedAt = boot * 1000 + 1000;
const finishedAt = startedAt + 30_000;
const runToken = 'a'.repeat(24);
const target = { backend: 'tensorfold', model: 'example/model', container: 'model-rank', port: 8000, head: false, runToken };
const vllm = { ...target, backend: 'vllm', head: true };

function container(state = {}, execIds = null) {
  return { id, name: '/model-rank', runToken, networkMode: 'host', ports: null, execIds, state: {
    Status: 'running', Running: true, Paused: false, Restarting: false, Dead: false,
    Pid: 11, ExitCode: 0, OOMKilled: false, Error: '', StartedAt: new Date(startedAt).toISOString(),
    FinishedAt: '0001-01-01T00:00:00Z', ...state,
  } };
}

function exited(ExitCode, OOMKilled = false) {
  return container({ Status: 'exited', Running: false, Pid: 0, ExitCode, OOMKilled, FinishedAt: new Date(finishedAt).toISOString() });
}

function event(Action, time, Attributes = {}) {
  return { Action, Actor: { ID: id, Attributes }, TimeNano: time * 1e6 };
}

const start = event('start', startedAt);
const die = code => event('die', finishedAt, { exitCode: String(code) });

function proc(...roles) {
  return [`clock ${boot} 100`, 'init 11 100 7 sleep', ...roles, 'end'].join('\n');
}

const api = 'api 21 300 7';
const engine = 'engine 31 400 21';

function probe(config, previous, { inspect = container(), processes = '', events = [start], vacant = true, procRoot } = {}) {
  let observation = 0;
  return snapshotDockerRank('test-spark', config, previous, async (unit, command) => {
    assert.equal(unit, 'test-spark');
    const ok = (text) => `${text}\n__SPARKDASH_DOCKER_OK__`;
    if (command.startsWith('{ docker inspect ')) {
      return ok(JSON.stringify(Array.isArray(inspect) ? inspect[observation++] : inspect));
    }
    if (command.startsWith('{ docker events ')) return ok(events.map(row => JSON.stringify(row)).join('\n'));
    const encoded = /^\{ bash -c "\$\(printf %s '([^']+)'/.exec(command)?.[1];
    if (encoded) {
      const script = Buffer.from(encoded, 'base64').toString();
      if (script.includes('docker top')) return ok(processes);
      if (script.includes('/proc/net/tcp')) {
        if (!procRoot) return vacant ? ok('vacant') : '';
        const args = command.split(' -- ')[1].split(' 2>/dev/null')[0].split(' ')
          .map(arg => arg.replace('/proc/', `${procRoot}/`));
        const check = spawnSync('bash', ['-c', script.replaceAll('/proc/', '$FIXTURE_PROC/'), '--', ...args], {
          env: { ...process.env, FIXTURE_PROC: procRoot }, encoding: 'utf8',
        });
        if (check.error) throw check.error;
        return check.status === 0 ? ok(check.stdout) : '';
      }
    }
    throw new Error('unexpected test command');
  });
}

test('TensorFold certifies only the tracked Docker incarnation with an unexpected exit', async () => {
  const previous = await probe(target);
  assert.equal(previous.state, 'healthy');
  assert.equal(previous.startedAt, startedAt);
  const crash = await probe(target, previous, { inspect: exited(1), events: [start, die(1)] });
  assert.equal(crash.state, 'crashed');
  assert.equal(crash.identity, previous.identity);
  assert.equal(await probe({ ...target, head: true }, previous, { inspect: exited(1), events: [start, die(1)], vacant: false }), null);
  assert.equal(await probe(target, undefined, { inspect: exited(1), events: [start, die(1)] }), null);
  const replacement = { ...exited(1), id: competing };
  assert.equal(await probe(target, previous, { inspect: replacement, events: [start, die(1)] }), null);
  for (const code of [0, 137, 143]) {
    assert.equal(await probe(target, previous, { inspect: exited(code), events: [start, die(code)] }), null);
  }
  assert.equal((await probe(target, previous, { inspect: exited(137, true), events: [start, die(137)] })).state, 'crashed');
  assert.equal(await probe(target, previous, { inspect: exited(1), events: [die(1)] }), null);
  assert.equal(await probe(target, previous, { inspect: exited(1), events: [start, event('kill', finishedAt - 1), die(1)] }), null);
});

test('vLLM verifies a frontend/engine pair and certifies engine loss only with the same live frontend', async () => {
  const previous = await probe(vllm, undefined, { processes: proc(api, engine) });
  assert.equal(previous.state, 'healthy');
  assert.equal(previous.startedAt, boot * 1000 + 3000);
  assert.equal((await probe(vllm, previous, { processes: proc(api) })).identity, previous.identity);
  for (const processes of [proc(), proc('api 21 301 7'), proc(api, 'other-api'), proc(api, 'engine 31 400 12'), proc(api, engine).replace('\nend', '')]) {
    assert.equal(await probe(vllm, previous, { processes }), null);
  }
  assert.equal(await probe(vllm, previous, { processes: proc(api), events: [start, event('kill', finishedAt)] }), null);
});

test('vLLM certifies only the tracked serving exec exit in its unchanged idle container', async () => {
  const tracked = container({}, [launch]);
  const wrapper = 'parent 20 200 7';
  const wrappedApi = 'api 21 300 20';
  const previous = await probe(vllm, undefined, { inspect: tracked, processes: proc(wrapper, wrappedApi, engine) });
  assert.equal(previous.execId, launch);
  const creation = event('exec_create', startedAt + 1, { execID: launch });
  const spawn = event('exec_start', startedAt + 2, { execID: launch });
  assert.equal((await probe(vllm, previous, {
    inspect: tracked, processes: proc(wrapper, wrappedApi), events: [start, creation, spawn],
  })).state, 'crashed');
  assert.equal(await probe(vllm, previous, {
    inspect: tracked, processes: proc('parent 20 201 7', wrappedApi), events: [start, creation, spawn],
  }), null);
  const exit = (execID, code) => event('exec_die', finishedAt, { execID, exitCode: code });
  assert.equal((await probe(vllm, previous, { processes: proc(), events: [start, creation, spawn, exit(launch, '1')] })).state, 'crashed');
  assert.equal((await probe(vllm, previous, { processes: proc(), events: [
    start, event('exec_create', startedAt, { execID: competing }), event('exec_start', startedAt, { execID: competing }),
    event('exec_die', startedAt, { execID: competing, exitCode: '0' }), creation, spawn, exit(launch, '1'),
  ] })).state, 'crashed');
  assert.equal(await probe(vllm, previous, { processes: proc(), events: [start, creation, spawn, exit(launch, '1')], vacant: false }), null);
  for (const rows of [
    [start, creation, spawn, exit(launch, '137')],
    [start, creation, spawn, exit(competing, '1')],
    [start, creation, spawn, event('exec_start', finishedAt - 1, { execID: competing }), exit(launch, '1')],
    [start, creation, spawn, exit(launch, '1'), event('stop', finishedAt + 1)],
  ]) {
    assert.equal(await probe(vllm, previous, { processes: proc(), events: rows }), null);
  }
});

test('exited vLLM exec checks its init network namespace, not its published host listener', async t => {
  const procRoot = mkdtempSync(join(tmpdir(), 'sparkdash-proc-'));
  t.after(() => rmSync(procRoot, { recursive: true, force: true }));
  const host = join(procRoot, 'net');
  const isolated = join(procRoot, '11', 'net');
  mkdirSync(host, { recursive: true });
  mkdirSync(isolated, { recursive: true });
  const header = '  sl  local_address rem_address st\n';
  const listener = '  0: 00000000:1F40 00000000:0000 0A 00000000:00000000\n';
  const listener6 = '  0: 00000000000000000000000000000000:1F40 00000000000000000000000000000000:0000 0A 00000000:00000000\n';
  writeFileSync(join(host, 'tcp'), header + listener);
  writeFileSync(join(isolated, 'tcp'), header);
  const published = { networkMode: 'bridge', ports: { '8000/tcp': [{ HostPort: '8000' }] } };
  const previous = await probe(vllm, undefined, {
    inspect: { ...container({}, [launch]), ...published }, processes: proc(api, engine),
  });
  const events = [
    start,
    event('exec_create', startedAt + 1, { execID: launch }),
    event('exec_start', startedAt + 2, { execID: launch }),
    event('exec_die', finishedAt, { execID: launch, exitCode: '1' }),
  ];
  const options = { inspect: { ...container(), ...published }, processes: proc(), events, procRoot };
  assert.equal((await probe(vllm, previous, options)).identity, previous.identity);

  writeFileSync(join(isolated, 'tcp6'), header + listener6);
  assert.equal(await probe(vllm, previous, options), null);
  writeFileSync(join(isolated, 'tcp6'), header);
  writeFileSync(join(isolated, 'tcp'), header + listener);
  assert.equal(await probe(vllm, previous, options), null);
  rmSync(join(isolated, 'tcp'));
  assert.equal(await probe(vllm, previous, options), null);

  const head = { ...target, head: true };
  const tensorfold = await probe(head, undefined, { inspect: { ...container(), ...published } });
  const stopped = { inspect: { ...exited(1), ...published }, events: [start, die(1)], procRoot };
  assert.equal(await probe(head, tensorfold, stopped), null);
  writeFileSync(join(host, 'tcp'), header);
  assert.equal((await probe(head, tensorfold, stopped)).identity, tensorfold.identity);
});

test('only the exact per-start label can arm a rank or certify its exit', async () => {
  const previous = await probe(target);
  for (const token of ['', 'b'.repeat(24)]) {
    assert.equal(await probe(target, undefined, { inspect: { ...container(), runToken: token } }), null);
    assert.equal(await probe(target, previous, {
      inspect: { ...exited(1), runToken: token }, events: [start, die(1)],
    }), null);
  }
});

test('non-host heads must publish the expected TCP port to the same host port', async () => {
  for (const config of [{ ...target, head: true }, vllm]) {
    const inspect = { ...container(), networkMode: 'bridge' };
    const processes = proc(api, engine);
    for (const ports of [
      { '8000/tcp': null },
      { '8000/tcp': [{ HostPort: '8001' }] },
      { '8001/tcp': [{ HostPort: '8000' }] },
    ]) {
      assert.equal(await probe(config, undefined, { inspect: { ...inspect, ports }, processes }), null);
    }
    assert.equal((await probe(config, undefined, {
      inspect: { ...inspect, ports: { '8000/tcp': [{ HostPort: '8000' }] } }, processes,
    })).state, 'healthy');
  }
});

test('rank replacement or label mismatch during evidence collection invalidates the observation', async () => {
  const stopped = exited(1);
  const previous = await probe(target);
  assert.equal(await probe(target, previous, {
    inspect: [stopped, { ...stopped, id: competing }], events: [start, die(1)],
  }), null);
  assert.equal(await probe(vllm, undefined, {
    inspect: [container(), { ...container(), runToken: '' }], processes: proc(api, engine),
  }), null);
  const serving = await probe(vllm, undefined, { processes: proc(api, engine) });
  assert.equal(await probe(vllm, serving, {
    inspect: [container(), container(), { ...container(), id: competing }], processes: proc(api),
  }), null);
});

test('unsafe names and malformed or truncated evidence never qualify', async () => {
  assert.equal(await snapshotDockerRank('test-spark', { ...target, container: 'x; exit' }, undefined, () => assert.fail('must not execute')), null);
  assert.equal(await snapshotDockerRank('test-spark', { ...target, runToken: 'A'.repeat(24) }, undefined, () => assert.fail('must not execute')), null);
  assert.equal(await snapshotDockerRank('test-spark', target, undefined, () => 'z'.repeat(65_537)), null);
});
