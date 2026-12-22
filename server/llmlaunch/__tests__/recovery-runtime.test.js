import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { isolatedConfigEnv } from "../../__tests__/isolatedEnv.js";

const HOST = "127.0.0.1";
const ROOT = path.resolve(import.meta.dirname, "../../..");

async function listen(server) {
  server.listen(0, HOST);
  await once(server, "listening");
  return server.address().port;
}

async function until(description, fn, ms = 5_000) {
  const deadline = performance.now() + ms;
  do {
    const result = await fn();
    if (result) return result;
    await delay(25);
  } while (performance.now() < deadline);
  assert.fail(`Timed out waiting for ${description}`);
}

// The dashboard still registers its actual 15 s interval. Drive only that
// callback through IPC, with a stepped monotonic clock; keep wall time, job
// watchers, HTTP and SSH timeouts real. No dashboard-side test flag is needed.
const CLOCK_PRELOAD = String.raw`
let clock = 1_000;
let tick;
Object.defineProperty(performance, "now", { value: () => clock });
const setInterval = globalThis.setInterval;
globalThis.setInterval = (fn, ms, ...args) => {
  if (ms === 15_000 && new Error().stack.includes("/server/llmlaunch/")) {
    if (tick) throw new Error("multiple recovery intervals");
    tick = () => fn(...args);
    return setInterval(() => {}, ms);
  }
  return setInterval(fn, ms, ...args);
};
process.on("message", async ({ advance }) => {
  try {
    if (!tick) throw new Error("dashboard did not register a 15 s recovery interval");
    clock += advance;
    await tick();
    process.send({ clock });
  } catch (error) {
    process.send({ error: error.message });
  }
});
`;

// Only the synthetic SSH hosts exist. Run the real registered launcher shell
// on an isolated per-unit HOME. Supply Docker/host-proc responses at the remote
// command boundary, not inside LauncherManager or the recovery state machine.
const FIXTURE_SSH = String.raw`
const { readFileSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const path = require("node:path");
const args = process.argv.slice(2);
const [target, command] = args.slice(args.indexOf("--") + 1);
const unit = /^(deepseek-head|deepseek-wing|vllm-head)@127\.0\.0\.1$/.exec(target)?.[1];
if (!unit || !command) process.exit(255);
const home = path.join(process.env.HOME, unit);
const encoded = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d/.exec(command)?.[1];
const program = encoded ? Buffer.from(encoded, "base64").toString() : command;
if ((program.includes("__SDEXIT__") && program.includes('cd "$HOME"/\'model\'')) ||
    program.includes("# SparkDash recovery start state")) {
  const job = spawnSync("/bin/bash", ["-c", command], { stdio: "inherit", env: { ...process.env, HOME: home } });
  process.exit(job.status ?? 1);
}
const rank = JSON.parse(readFileSync(path.join(home, "docker.json"), "utf8"));
if (program.includes("docker inspect") && program.includes(rank.name.slice(1))) {
  console.log(JSON.stringify(rank.inspect));
} else if (program.includes("docker events") && (program.includes(rank.inspect.id) || program.includes(rank.name.slice(1)))) {
  if (rank.observationGate) {
    fetch(rank.observationGate).then((reply) => {
      if (!reply.ok) return process.exit(1);
      for (const event of rank.events) console.log(JSON.stringify(event));
      console.log("__SPARKDASH_DOCKER_OK__");
    }).catch(() => process.exit(1));
    return;
  }
  for (const event of rank.events) console.log(JSON.stringify(event));
} else if (program.includes("docker top") && command.includes(rank.inspect.id) && rank.processes) {
  console.log(rank.processes);
} else if (program.includes("/proc/net/tcp") && rank.vacant) {
  console.log("vacant");
} else {
  // Collectors unrelated to launcher recovery have no synthetic telemetry.
  process.exit(255);
}
console.log("__SPARKDASH_DOCKER_OK__");
`;

function modelFixture(tmp, { units, backend, model }) {
  const actions = [];
  const runLabels = [];
  const completions = [];
  let mode = "stopped";
  let generation = 0;
  let started = 0;
  let faultTime = 0;
  let gateReply = false;
  let nextStart = "healthy";
  let noOpStart = false;
  let overrideRankLabel;
  let runToken = "";
  let stopGate;
  let rejectedStart;
  let replaceWorkerAtStop = false;
  let observation;

  function publish() {
    for (const [index, unit] of units.entries()) {
      const name = `/${unit}-container`;
      const id = `${backend === "vllm" ? "b" : "a"}${index}${generation}`.padEnd(64, "0");
      const crashed = mode === "rank-exit" || (mode === "wing-exit" && index > 0);
      const running = !crashed && mode !== "stopped";
      const pid = 22001;
      const native = backend === "vllm";
      const apiExited = mode === "api-exit";
      const execID = `c${generation}`.padEnd(64, "0");
      const inspect = {
        id, name, execIds: native && running && !apiExited ? [execID] : null,
        runToken: index > 0 && overrideRankLabel !== undefined ? overrideRankLabel : runToken,
        networkMode: "host", ports: null,
        state: {
          Status: running ? "running" : "exited", Running: running, Paused: false,
          Restarting: false, Dead: false, Pid: running ? pid : 0,
          ExitCode: crashed ? 1 : 0, OOMKilled: false, Error: "",
          StartedAt: new Date(started).toISOString(),
          FinishedAt: crashed ? new Date(faultTime).toISOString() : "0001-01-01T00:00:00Z",
        },
      };
      // Use an interior nanosecond value so JSON-number rounding cannot
      // place an event one millisecond before its Docker timestamp.
      const event = (Action, ms, Attributes = {}) => ({ Action, Actor: { ID: id, Attributes }, TimeNano: ms * 1_000_000 + 500_000 });
      const events = started ? [event("start", started)] : [];
      if (native && started) {
        events.push(event("exec_create", started + 1, { execID }), event("exec_start", started + 2, { execID }));
        if (apiExited) events.push(event("exec_die", faultTime, { execID, exitCode: "1" }));
      }
      if (crashed) events.push(event("die", faultTime, { exitCode: "1" }));
      let processes;
      if (backend === "vllm" && running) {
        const boot = Math.floor(started / 1_000) - 120;
        const ticks = Math.ceil((started - boot * 1_000) / 10);
        processes = [
          `clock ${boot} 100`, `init ${pid} ${ticks} ${pid - 1} sleep`,
          ...(apiExited ? [] : [`api ${pid + 1} ${ticks + 1} ${pid - 1}`]),
          ...(apiExited || mode.startsWith("engine-exit") ? [] : [`engine ${pid + 2} ${ticks + 2} ${pid + 1}`]), "end",
        ].join("\n");
      }
      const file = path.join(tmp, unit, "docker.json");
      writeFileSync(`${file}.next`, JSON.stringify({
        name, inspect, events, processes, vacant: !running || apiExited,
        observationGate: observation && `http://${HOST}:${server.address().port}/fixture/observation`,
      }));
      renameSync(`${file}.next`, file);
    }
  }

  function launch(token = "") {
    runToken = token;
    generation += 1;
    started = Date.now() - 20;
    mode = nextStart;
    nextStart = "healthy";
    publish();
  }

  const server = createServer(async (req, res) => {
    if (req.method === "POST" && (req.url === "/fixture/start" || req.url === "/fixture/stop")) {
      const action = req.url.split("/").at(-1);
      const label = req.headers["x-fixture-recovery-run"];
      actions.push(action);
      runLabels.push(label);
      if (action === "start") {
        const reject = rejectedStart;
        rejectedStart = undefined;
        if (!noOpStart) launch(label);
        noOpStart = false;
        if (reject) {
          await reject;
          return res.writeHead(500).end();
        }
      } else {
        // Model the registered Stop's ownership check at the destructive
        // boundary, after the dashboard's final Docker observation.
        if (replaceWorkerAtStop) {
          replaceWorkerAtStop = false;
          overrideRankLabel = `${runToken[0] === "f" ? "e" : "f"}${runToken.slice(1)}`;
          publish();
        }
        if (label && (label !== runToken || (units.length > 1 && label !== (overrideRankLabel ?? runToken)))) {
          return res.writeHead(409).end();
        }
        mode = "stopped";
        publish();
        await stopGate;
      }
      res.writeHead(204).end();
    } else if (req.url === "/fixture/observation") {
      const gate = observation;
      gate?.entered();
      await gate?.promise;
      res.writeHead(204).end();
    } else if (req.url === "/health") {
      const ready = mode === "healthy" || mode === "engine-exit-healthy";
      res.writeHead(ready ? 200 : 503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: ready ? "ok" : "error", model }));
    } else if (req.url === "/v1/models") {
      res.writeHead(["api-exit", "rank-exit", "stopped"].includes(mode) ? 503 : 200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: backend }] }));
    } else if (req.method === "POST" && req.url === "/v1/chat/completions") {
      let body = "";
      for await (const chunk of req) body += chunk;
      if (mode !== "healthy") return res.writeHead(503).end();
      const request = JSON.parse(body);
      const chunk = (delta) => `data: ${JSON.stringify({ model, choices: [{ index: 0, delta }] })}\n\n`;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(chunk({ role: "assistant" }));
      if (!gateReply) return res.end(chunk({ content: "ready" }) + "data: [DONE]\n\n");
      completions.push({
        request,
        requestedAt: Date.now(),
        content: () => res.write(chunk({ content: "ready" })),
        done: () => res.end("data: [DONE]\n\n"),
      });
    } else {
      res.writeHead(404).end();
    }
  });
  return {
    server, units, backend, model, actions, runLabels, completions, publish, launch,
    replaceWorkerOnStop() { replaceWorkerAtStop = true; },
    rejectNextStart() {
      const { promise, resolve } = Promise.withResolvers();
      rejectedStart = promise;
      return resolve;
    },
    startWithEngineDown() { nextStart = "engine-exit"; },
    skipNextStart() { noOpStart = true; },
    setWorkerLabel(label) { overrideRankLabel = label; },
    holdReply() { gateReply = true; },
    releaseReplies() { gateReply = false; },
    holdObservation() {
      const { promise, resolve } = Promise.withResolvers();
      const entered = Promise.withResolvers();
      observation = { promise, entered: entered.resolve };
      publish();
      return {
        entered: entered.promise,
        release() { observation = undefined; publish(); resolve(); },
      };
    },
    holdStop() {
      const { promise, resolve } = Promise.withResolvers();
      stopGate = promise;
      return () => { stopGate = undefined; resolve(); };
    },
    fail(value) {
      mode = value;
      faultTime = Date.now() - 2;
      publish();
    },
  };
}

const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;

async function installScripts(tmp, fixture) {
  const dir = path.join(tmp, fixture.units[0], "model");
  await mkdir(dir);
  for (const action of ["start", "stop"]) {
    const controlUrl = `http://${HOST}:${fixture.port}/fixture/${action}`;
    const program = `fetch(${JSON.stringify(controlUrl)}, { method: "POST", headers: { "x-fixture-recovery-run": process.env.SPARKDASH_RECOVERY_RUN ?? "" } }).then((response) => { if (!response.ok) throw new Error(\`fixture control: \${response.status}\`); });`;
    await writeFile(path.join(dir, `${action}.sh`), `#!/bin/bash\nexec ${quote(process.execPath)} -e ${quote(program)}\n`, { mode: 0o755 });
  }
}

test("stock launcher recovers a crashed DeepSeek rank group and an in-container vLLM engine without declaring premature success", { timeout: 90_000, skip: process.platform === "win32" }, async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sparkdash-recovery-"));
  const fixtures = [
    modelFixture(tmp, { units: ["deepseek-head", "deepseek-wing"], backend: "tensorfold", model: "deepseek-ai/DeepSeek-V4-Flash" }),
    modelFixture(tmp, { units: ["vllm-head"], backend: "vllm", model: "Qwen/Qwen3-32B" }),
  ];
  let child;
  let exited;
  let output = "";
  t.after(async () => {
    if (child?.exitCode == null && child?.signalCode == null) child?.kill("SIGTERM");
    for (const { server } of fixtures) {
      server.close();
      server.closeAllConnections();
    }
    const force = setTimeout(() => child?.kill("SIGKILL"), 3_000);
    try {
      await exited;
    } finally {
      clearTimeout(force);
      await rm(tmp, { recursive: true, force: true });
    }
  });
  const config = isolatedConfigEnv(tmp);
  const preload = path.join(tmp, "clock.cjs");
  await Promise.all([
    writeFile(config.SPARKS_JSON_PATH, "[]\n"),
    writeFile(preload, CLOCK_PRELOAD),
    writeFile(path.join(tmp, "ssh"), `#!${process.execPath}\n${FIXTURE_SSH}`, { mode: 0o755 }),
    writeFile(path.join(tmp, "tailscale"), "#!/bin/sh\nexit 127\n", { mode: 0o755 }),
    ...fixtures.flatMap(({ units }) => units.map((unit) => mkdir(path.join(tmp, unit)))),
  ]);
  await Promise.all(fixtures.map(async (fixture) => {
    fixture.port = await listen(fixture.server);
    fixture.publish();
    await installScripts(tmp, fixture);
  }));
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  child = spawn(process.execPath, ["--require", preload, "server/index.js"], {
    cwd: ROOT,
    env: {
      ...config,
      EVENTS_JSON_PATH: path.join(tmp, "events.json"),
      HOME: tmp,
      PATH: `${tmp}:/usr/bin:/bin:/usr/sbin:/sbin`,
      DOTENV_CONFIG_PATH: path.join(tmp, ".env"),
      BIND_HOST: HOST,
      PORT: String(port),
      SSH_MULTIPLEX: "0",
      SPARKDASH_AUTO_RECOVERY: "1",
      HOST_PROC_PATH: path.join(tmp, "proc"),
      HOST_SYS_PATH: path.join(tmp, "sys"),
      HOST_ROOT_PATH: path.join(tmp, "host"),
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  exited = once(child, "exit");
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  try {
    await until("dashboard listen", () => child.exitCode != null || output.includes("server listening"), 8_000);
    assert.match(output, /server listening/);
  } catch (error) {
    throw new Error(`Isolated dashboard did not start:\n${output}`, { cause: error });
  }

  const base = `http://${HOST}:${port}`;
  async function api(route, { method = "GET", data, status = 200 } = {}) {
    const response = await fetch(`${base}${route}`, {
      method, signal: AbortSignal.timeout(3_000),
      ...(data === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(data) }),
    });
    const text = await response.text();
    assert.equal(response.status, status, `${method} ${route}: ${text}`);
    return JSON.parse(text);
  }
  function pulse(advance) {
    const received = once(child, "message").then(([reply]) => {
      assert.equal(reply.error, undefined);
      return reply.clock;
    });
    child.send({ advance });
    return received;
  }
  async function events(fixture) {
    const { events: entries } = await api(`/api/events?sparkId=${fixture.units[0]}&limit=100`);
    return entries.filter(({ type }) => type.startsWith("llm.recovery.")).reverse();
  }

  const dispatchers = await Promise.all(fixtures.map(async (fixture) => {
    const [head, worker] = fixture.units;
    const register = (id) => api("/api/sparks", { method: "POST", data: {
      id, name: id, platform: "linux", lanIp: HOST, llmPorts: [fixture.port], llmMonitoring: id !== worker,
      role: id === worker ? "worker" : worker ? "head" : "standalone",
      ...(id === worker ? { workerHeadId: head } : {}),
      ssh: { host: HOST, user: id, auth: "key", port: id === worker ? 2222 : 22 },
    } });
    for (const id of fixture.units) await register(id);
    const route = `/api/sparks/${head}/llm-launchers`;
    const recovery = {
      backend: fixture.backend, model: fixture.model, container: `${head}-container`,
      workers: worker ? [{ sparkId: worker, container: `${worker}-container` }] : [],
    };
    const { launcher } = await api(route, { method: "POST", status: 201, data: {
      name: fixture.model, dir: "~/model", port: fixture.port, recovery,
    } });
    assert.deepEqual(launcher.recovery, recovery);
    const actionRoute = (action) => `${route}/${launcher.id}/${action}`;
    let workerStart;
    if (worker) {
      const workerRoute = `/api/sparks/${worker}/llm-launchers`;
      const { launcher: workerLauncher } = await api(workerRoute, {
        method: "POST", status: 201, data: { name: fixture.model, dir: "~/model", port: fixture.port },
      });
      workerStart = () => api(`${workerRoute}/${workerLauncher.id}/start`, { method: "POST", status: 409 });
    }
    const requestStop = (status = 202) => api(actionRoute("stop"), { method: "POST", status });
    const dispatch = async (action) => {
      const { job } = await api(actionRoute(action), { method: "POST", status: 202 });
      const finished = await until(`${head} manual ${action} script finish`, async () => {
        const { job: result } = await api(`${route}/jobs/${job.id}`);
        return result.status !== "running" && result;
      });
      assert.equal(finished.status, "completed", `${head} ${action}: ${JSON.stringify(finished)}`);
      assert.equal(finished.exitCode, 0);
    };
    return { dispatch, requestStop, workerStart, register, launcherId: launcher.id, route };
  }));

  const [deepseek, vllm] = fixtures;
  const [{ dispatch: dispatchDeepSeek, workerStart }, { dispatch: dispatchVllm }] = dispatchers;
  async function ticks(count) {
    for (let i = 0; i < count; i++) await pulse(15_000);
  }
  async function refused(fixture, actions, reason) {
    await ticks(5);
    assert.deepEqual(fixture.actions, actions, reason);
    assert.deepEqual(await events(fixture), []);
  }

  vllm.launch();
  await ticks(1);
  vllm.fail("engine-exit");
  await refused(vllm, [], "registering an already-running service does not authorize recovery");

  for (const label of ["", "f".repeat(24)]) {
    // The existing container is deliberately fresh enough for the old
    // timestamp-based adoption rule, but the registered Start is a no-op.
    vllm.launch(label);
    vllm.skipNextStart();
    await dispatchVllm("start");
    await ticks(1);
    vllm.fail("engine-exit");
    await refused(vllm, vllm.actions.slice(), "no-op Start must not adopt a missing or foreign run label");
  }

  deepseek.setWorkerLabel("f".repeat(24));
  await dispatchDeepSeek("start");
  await ticks(1);
  deepseek.fail("rank-exit");
  await refused(deepseek, ["start"], "a matching head label cannot authorize an unowned worker");
  deepseek.setWorkerLabel(undefined);

  vllm.startWithEngineDown();
  await dispatchVllm("start");
  await refused(vllm, ["start", "start", "start"], "even a completed Start does not arm recovery without a healthy witness");

  await Promise.all(dispatchers.map(({ dispatch }) => dispatch("start")));
  assert.deepEqual(deepseek.actions, ["start", "start"]);
  assert.deepEqual(vllm.actions, ["start", "start", "start", "start"]);
  await ticks(1);

  vllm.fail("engine-exit-healthy");
  await refused(vllm, ["start", "start", "start", "start"], "healthy HTTP contradicts Docker engine-loss evidence");

  await dispatchVllm("stop");
  // Keep the previous Docker incarnation visible with its engine gone; the
  // operator's registered Stop must revoke the earlier start authorization.
  vllm.fail("engine-exit");
  await refused(vllm, ["start", "start", "start", "start", "stop"], "manual Stop disarms recovery");
  await dispatchVllm("start");
  await ticks(1);

  deepseek.fail("wing-exit");
  await refused(deepseek, ["start", "start"], "one exited worker is not a full-rank outage");

  const expectedActions = new Map();
  for (const fixture of fixtures) {
    const manualActions = [...fixture.actions];
    const actions = [...manualActions, "stop", "start"];
    expectedActions.set(fixture, actions);
    fixture.holdReply();
    fixture.fail(fixture === vllm ? "engine-exit" : "rank-exit");
    if (fixture === vllm) {
      const listing = await fetch(`http://${HOST}:${fixture.port}/v1/models`);
      assert.equal(listing.status, 200);
      assert.equal((await listing.json()).data[0].id, fixture.model);
    }
    await ticks(4);
    assert.deepEqual(fixture.actions, manualActions, `${fixture.backend} must wait for outage confirmation`);
    assert.deepEqual(await events(fixture), []);

    async function verifyStream() {
      const stream = await until(`${fixture.backend} post-restart SSE request`, () => fixture.completions[0]);
      const during = await events(fixture);
      assert.deepEqual(during.map(({ type }) => type), ["llm.recovery.started"]);
      assert.ok(during[0].ts <= stream.requestedAt, "Activity must record recovery start before the verification request");
      assert.deepEqual(fixture.actions, actions);
      const [original, stop, restart] = fixture.runLabels.slice(-3);
      assert.match(original, /^[a-f0-9]{24}$/);
      assert.equal(stop, original, "automatic Stop must carry the original Start's label");
      assert.match(restart, /^[a-f0-9]{24}$/);
      assert.notEqual(restart, original, "automatic Start must use a fresh label");
      assert.equal(stream.request.model, fixture.model);
      assert.equal(stream.request.stream, true);
      stream.content();
      await delay(50);
      assert.deepEqual((await events(fixture)).map(({ type }) => type), ["llm.recovery.started"], "visible content without [DONE] is not success");
      const doneAt = Date.now();
      stream.done();
      return doneAt;
    }
    const [, doneAt] = await Promise.all([pulse(15_000), verifyStream()]);
    const after = await events(fixture);
    assert.deepEqual(after.map(({ type }) => type), ["llm.recovery.started", "llm.recovery.completed"]);
    assert.ok(after[1].ts >= doneAt, "Activity must log success only after the fixture emits [DONE]");
    assert.equal(after[1].severity, "success");
    assert.ok(after[1].id > after[0].id);
  }
  await ticks(5);
  for (const fixture of fixtures) {
    assert.deepEqual(fixture.actions, expectedActions.get(fixture), `only one automatic ${fixture.backend} cycle`);
    assert.equal(fixture.completions.length, 1);
    assert.equal((await events(fixture)).length, 2);
  }

  await dispatchDeepSeek("start");
  await ticks(1);
  deepseek.fail("rank-exit");
  await ticks(4);
  const streamActions = [...deepseek.actions, "stop", "start", "stop"];
  const streamAttempt = pulse(15_000);
  const cancelledStream = await until("DeepSeek cancellation stream", () => deepseek.completions[1]);
  try {
    for (const id of deepseek.units) {
      const { error } = await api(`/api/sparks/${id}`, { method: "DELETE", status: 409 });
      assert.equal(error, "Model recovery in progress");
    }
    await workerStart();
    await api(`/api/sparks/${deepseek.units[0]}/llm/showcase`, {
      method: "POST", data: { port: deepseek.port, modelId: deepseek.model, prompts: ["Ready?"] }, status: 409,
    });
    await api(`/api/sparks/${vllm.units[0]}/tool-eval/runs`, { method: "POST", status: 409 });
    cancelledStream.content();
    await dispatchers[0].requestStop();
    await until("manual Stop before stream ends", () => deepseek.actions.length >= streamActions.length);
    assert.deepEqual(deepseek.actions, streamActions);
    assert.equal(deepseek.runLabels.at(-1), "", "Stop during verification must be tokenless");
  } finally {
    cancelledStream.done();
    await streamAttempt;
  }
  assert.deepEqual((await events(deepseek)).map(({ type }) => type), [
    "llm.recovery.started", "llm.recovery.completed", "llm.recovery.started", "llm.recovery.cancelled",
  ]);

  vllm.releaseReplies();
  for (const phase of ["automatic Stop", "observation"]) {
    await dispatchVllm("start");
    await ticks(1);
    vllm.fail("api-exit");
    await ticks(4);
    const actions = [...vllm.actions, "stop"];
    const before = (await events(vllm)).map(({ type }) => type);
    const observation = phase === "observation" ? vllm.holdObservation() : null;
    const releaseStop = observation ? null : vllm.holdStop();
    const attempt = pulse(15_000);
    try {
      if (observation) await Promise.race([
        observation.entered,
        attempt.then(() => assert.fail("recovery finished without observing native exec loss")),
      ]);
      else await until("in-flight automatic Stop", () => vllm.actions.length >= actions.length);
      if (observation) {
        await dispatchers[1].requestStop();
        await until("manual Stop while evidence is held", () => vllm.actions.length >= actions.length);
        assert.equal(vllm.runLabels.at(-1), "", "manual Stop must be tokenless");
      } else {
        const { error, active: job } = await dispatchers[1].requestStop(409);
        assert.match(error, /Automatic restart cancelled/);
        assert.equal(job.status, "running");
        assert.equal(job.automatic, true);
        const { job: active } = await api(`${dispatchers[1].route}/jobs/${job.id}`);
        assert.equal(active.id, job.id);
      }
      assert.deepEqual(vllm.actions, actions);
    } finally {
      observation?.release();
      releaseStop?.();
      await attempt;
    }
    await until(`manual Stop during ${phase}`, () => vllm.actions.length >= actions.length);
    await ticks(5);
    assert.deepEqual(vllm.actions, actions, `manual Stop during ${phase} must suppress the restart`);
    const after = (await events(vllm)).map(({ type }) => type);
    assert.deepEqual(after, observation ? before : [...before, "llm.recovery.started", "llm.recovery.cancelled"]);
  }

  await dispatchDeepSeek("start");
  await ticks(1);
  deepseek.fail("rank-exit");
  await ticks(4);
  const boundaryActions = [...deepseek.actions, "stop"];
  const original = deepseek.runLabels.at(-1);
  deepseek.replaceWorkerOnStop();
  await pulse(15_000);
  await ticks(5);
  assert.deepEqual(deepseek.actions, boundaryActions, "a replaced rank must prevent automatic Start");
  assert.equal(deepseek.runLabels.at(-1), original);
  const boundaryFailure = (await events(deepseek)).at(-1);
  assert.equal(boundaryFailure.type, "llm.recovery.failed");
  assert.match(boundaryFailure.message, /Stop failed/);

  const wing = deepseek.units[1];
  await api(`/api/sparks/${wing}`, { method: "DELETE" });
  await dispatchers[0].register(wing);
  await dispatchDeepSeek("start");
  await ticks(1);
  await api(`/api/sparks/${wing}`, { method: "DELETE" });
  await dispatchers[0].register(wing);
  const beforeDeleteOutage = deepseek.actions.slice();
  deepseek.fail("rank-exit");
  await ticks(5);
  assert.deepEqual(deepseek.actions, beforeDeleteOutage, "re-registering a deleted rank must not restore recovery authorization");

  await dispatchVllm("start");
  await ticks(1);
  vllm.fail("api-exit");
  await ticks(4);
  vllm.holdReply();
  const rejectStart = vllm.rejectNextStart();
  const streamCount = vllm.completions.length;
  const failingAttempt = pulse(15_000);
  let failedStream;
  try {
    failedStream = await until("verification request before launcher exits", () => vllm.completions[streamCount]);
    failedStream.content();
    rejectStart();
    const exitFile = path.join(tmp, vllm.units[0], ".cache", "sparkdash", "llm", `${dispatchers[1].launcherId}.exit`);
    await until("failed Start's authoritative exit code", async () => {
      try {
        return (await readFile(exitFile, "utf8")).trim() === "1";
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return false;
      }
    });
  } finally {
    rejectStart();
    failedStream?.done();
    await failingAttempt;
  }
  const startFailure = (await events(vllm)).at(-1);
  assert.equal(startFailure.type, "llm.recovery.failed", "a valid reply cannot override a failed launcher");

  await dispatchVllm("start");
  await ticks(1);
  vllm.fail("api-exit");
  await ticks(4);
  const shutdownStreamCount = vllm.completions.length;
  // Shutdown deliberately interrupts the tick before its IPC acknowledgement.
  child.send({ advance: 15_000 });
  await until("verification in progress at shutdown", () => vllm.completions[shutdownStreamCount]);
  const beforeShutdown = (await events(vllm)).at(-1);
  assert.equal(beforeShutdown.type, "llm.recovery.started");
  child.kill("SIGTERM");
  await exited;
  const persisted = JSON.parse(await readFile(path.join(tmp, "events.json"), "utf8"));
  assert.deepEqual(persisted.events.find(({ id }) => id === startFailure.id), startFailure);
  const terminal = persisted.events.filter((event) => event.sparkId === vllm.units[0] &&
    event.id > beforeShutdown.id && event.type.startsWith("llm.recovery."));
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].type, "llm.recovery.failed");
  assert.match(terminal[0].message, /shut down during recovery/);
});
