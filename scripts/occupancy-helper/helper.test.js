import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createOccupancyHelper } from "./index.js";

function acpProcess() {
  const handlers = [];
  return {
    killed: false,
    stdout: { on(event, fn) { if (event === "data") handlers.push(fn); } },
    stderr: { on() {} },
    stdin: {
      write(chunk) {
        for (const line of String(chunk).split("\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          let result = {};
          if (msg.method === "initialize") {
            result = { agentCapabilities: { sessionCapabilities: { list: {} } } };
          }
          if (msg.method === "session/list") result = { sessions: [{ sessionId: "s", title: "Visible" }] };
          for (const fn of handlers) {
            fn(Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result })}\n`));
          }
        }
        return true;
      },
    },
    once() {},
    kill() { this.killed = true; },
  };
}

function get(port, urlPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get({ hostname: "127.0.0.1", port, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        resolve({ status: res.statusCode, body: text ? JSON.parse(text) : {} });
      });
    });
    req.on("error", reject);
  });
}

test("loopback may run without a token and reads do not spawn another bridge", async () => {
  let spawns = 0;
  const helper = createOccupancyHelper({
    host: "127.0.0.1",
    port: 0,
    token: "",
    adapters: "openclaw",
    refreshMs: 60_000,
    openProcess: (_id, argv) => {
      spawns += 1;
      assert.deepEqual(argv, ["openclaw", "acp"]);
      return acpProcess();
    },
  });
  const server = await helper.start();
  const port = server.address().port;
  await helper.refresh();
  const [one, two] = await Promise.all([get(port, "/occupancy"), get(port, "/health")]);
  assert.equal(one.status, 200);
  assert.equal(one.body.rows[0].sessionId, "s");
  assert.equal(two.status, 200);
  assert.equal(two.body.adapters.openclaw.rows, 1);
  assert.equal(two.body.rows, undefined);
  assert.equal(spawns, 1);
  const missing = await get(port, "/rpc");
  assert.equal(missing.status, 404);
  await helper.close();
});

test("a wrong bearer is denied and the body is not served", async () => {
  const helper = createOccupancyHelper({
    host: "127.0.0.1",
    port: 0,
    token: "expected",
    adapters: "openclaw",
    refreshMs: 60_000,
    commands: { openclaw: "openclaw acp" },
    openProcess: () => acpProcess(),
  });
  const server = await helper.start();
  const port = server.address().port;
  const denied = await get(port, "/occupancy", { authorization: "Bearer wrong" });
  assert.equal(denied.status, 401);
  assert.equal(JSON.stringify(denied.body).includes("Visible"), false);
  const allowed = await get(port, "/occupancy", { authorization: "Bearer expected" });
  assert.equal(allowed.status, 200);
  await helper.close();
});

test("all-interface and unauthenticated reachable binds are refused before any spawn", () => {
  assert.throws(
    () => createOccupancyHelper({ host: "0.0.0.0", token: "t", adapters: "openclaw", openProcess: () => { throw new Error("spawned"); } }).start(),
    /all interfaces/
  );
  assert.throws(
    () => createOccupancyHelper({ host: "::", token: "t", adapters: "openclaw", openProcess: () => { throw new Error("spawned"); } }).start(),
    /all interfaces/
  );
  assert.throws(
    () => createOccupancyHelper({ host: "10.1.1.1", token: "", adapters: "openclaw", openProcess: () => { throw new Error("spawned"); } }).start(),
    /OCCUPANCY_TOKEN/
  );
});

test("a stalled DSH slot cannot block later ACP refreshes and close aborts its request", { timeout: 1500 }, async () => {
  let signal;
  let lists = 0;
  const helper = createOccupancyHelper({ adapters: "openclaw,dsh", readProfiles: false,
    fetchFn: async (_url, opts) => { signal = opts.signal; return new Promise(() => {}); },
    openProcess: () => {
      const proc = acpProcess();
      const write = proc.stdin.write;
      proc.stdin.write = chunk => { if (String(chunk).includes('session/list')) lists++; return write(chunk); };
      return proc;
    },
  });
  try {
    void helper.refresh();
    await new Promise(resolve => setTimeout(resolve, 20));
    void helper.refresh();
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(lists >= 2, "healthy ACP must refresh beside hung DSH");
    await helper.close();
    assert.equal(signal.aborted, true);
  } finally { await helper.close(); }
});

test("DSH timeout preserves stale rows and a later successful refresh replaces them", async () => {
  let mode = 'good';
  const helper = createOccupancyHelper({ adapters: 'dsh', dshTimeoutMs: 25, readProfiles: false,
    fetchFn: async (url) => {
      if (mode === 'stall') return new Promise(() => {});
      return new Response(JSON.stringify({ result: { ok: true, value: url.endsWith('session/list') ? { items: mode === 'empty' ? [] : [{ sessionId: 'one' }] } : {} } }));
    },
  });
  try {
    await helper.refresh();
    assert.equal(helper.payload().rows.length, 1);
    mode = 'stall';
    await helper.refresh();
    assert.equal(helper.payload().adapters.dsh.stale, true);
    assert.equal(helper.payload().rows.length, 1);
    mode = 'empty';
    await helper.refresh();
    assert.equal(helper.payload().adapters.dsh.stale, false);
    assert.equal(helper.payload().rows.length, 0);
  } finally { await helper.close(); }
});

// OpenCode is a store reader: the slot is registered, and a refresh never spawns
// an ACP process for it.
test("opencode registers as a native slot and reads no ACP bridge", async () => {
  let spawned = 0;
  const helper = createOccupancyHelper({ adapters: "opencode", token: "", refreshMs: 60_000,
    openCodeStore: "/nonexistent/opencode.db", openCodeConfig: "/nonexistent/opencode.json",
    openCodePollMs: 0, openProcess: () => { spawned += 1; throw new Error("spawned"); } });
  assert.deepEqual(helper.adapters, ["opencode"]);
  await helper.refresh();
  const payload = helper.payload();
  assert.equal(payload.adapters.opencode.coverage, "unavailable");
  assert.equal(payload.adapters.opencode.error, "OpenCode store is missing");
  assert.deepEqual(payload.rows, []);
  assert.equal(spawned, 0, "a store reader must never spawn a process");
  const unknown = createOccupancyHelper({ adapters: "opencode,nope", token: "", refreshMs: 60_000 });
  assert.deepEqual(unknown.adapters, ["opencode"]);
  await unknown.close();
  await helper.close();
});

test("the opencode slot keeps its own 10 s cadence inside a faster helper refresh", async () => {
  let reads = 0;
  const helper = createOccupancyHelper({ adapters: "opencode", token: "", refreshMs: 60_000,
    openCodeStore: "/nonexistent/opencode.db", openCodeConfig: "/nonexistent/opencode.json",
    openCodePollMs: 10_000, openCodeStat: () => ({ isFile: () => true, size: 1 }),
    openCodeRead: async () => { reads += 1; return []; } });
  try {
    await helper.refresh();
    await helper.refresh();
    await helper.refresh();
    assert.equal(reads, 1, "three fast refreshes must not read the store three times");
  } finally { await helper.close(); }
});

const PRIME_SOCKET = "/tmp/prime-agent-1001/daemon.sock";
const PRIME_SESSION = {
  sessionId: "01a1f8c8-6005-74fc-bfa4-fbcddb0d3f09", workerState: "running", isStreaming: false,
  lastActivityAt: new Date().toISOString(), cwd: "/home/user/codebase/atlas-project",
  model: { provider: "spark-tf", id: "qwen3.8-flash-next-tensorfold" },
};

test("pi alone and pi,prime both start, and prime is registered in the parser", async () => {
  const alone = createOccupancyHelper({ adapters: "pi", token: "", refreshMs: 60_000 });
  assert.deepEqual(alone.adapters, ["pi"]);
  assert.deepEqual(Object.keys(alone.payload().adapters), ["pi"]);
  await alone.close();

  const both = createOccupancyHelper({ adapters: "pi,prime", token: "", refreshMs: 60_000,
    primePollMs: 0, primeSocket: PRIME_SOCKET,
    primeStat: () => ({ isSocket: () => true }),
    primeRun: async () => ({ kind: "ok", stdout: JSON.stringify({ sessions: [] }) }),
    primeStatModels: () => ({ mtimeMs: 1, size: 10 }),
    primeReadModels: () => JSON.stringify({ providers: {} }),
  });
  assert.deepEqual(both.adapters, ["pi", "prime"]);
  assert.deepEqual(Object.keys(both.payload().adapters).sort(), ["pi", "prime"]);
  await both.close();

  // An unknown adapter name is still dropped rather than started.
  const unknown = createOccupancyHelper({ adapters: "pi,prime,nope", token: "", refreshMs: 60_000 });
  assert.deepEqual(unknown.adapters, ["pi", "prime"]);
  await unknown.close();
});

test("a failing prime source never costs the Pi rows in the same helper run", async () => {
  let kind = "timeout";
  const helper = createOccupancyHelper({ adapters: "pi,prime", token: "", refreshMs: 60_000, primePollMs: 0,
    primeSocket: PRIME_SOCKET,
    primeStat: () => ({ isSocket: () => true }),
    primeRun: async () => ({ kind }),
    primeStatModels: () => ({ mtimeMs: 1, size: 10 }),
    primeReadModels: () => JSON.stringify({ providers: {} }),
    piStateDir: process.env.OCCUPANCY_PI_STATE_DIR,
  });
  try {
    for (let attempt = 1; attempt <= 3; attempt += 1) await helper.refresh();
    const payload = helper.payload();
    assert.equal(payload.adapters.prime.coverage, "unavailable");
    assert.equal(payload.adapters.prime.rows, 0);
    assert.equal(payload.adapters.prime.error, "Prime CLI timed out");
    assert.equal(payload.rows.some((row) => row.harness === "prime"), false);
    assert.ok(["supported", "unavailable", "partial"].includes(payload.adapters.pi.coverage));
    kind = "exit";
    await helper.refresh();
    assert.equal(helper.payload().adapters.prime.error, "Prime CLI exited non-zero");
  } finally { await helper.close(); }
});

test("the prime slot keeps its own 5 s cadence inside a faster helper refresh", async () => {
  let runs = 0;
  const helper = createOccupancyHelper({ adapters: "prime", token: "", refreshMs: 60_000, primePollMs: 5000,
    primeSocket: PRIME_SOCKET,
    primeStat: () => ({ isSocket: () => true }),
    primeRun: async () => { runs += 1; return { kind: "ok", stdout: JSON.stringify({ sessions: [] }) }; },
    primeStatModels: () => ({ mtimeMs: 1, size: 10 }),
    primeReadModels: () => JSON.stringify({ providers: {} }),
  });
  try {
    await helper.refresh();
    await helper.refresh();
    await helper.refresh();
    assert.equal(runs, 1, "three fast refreshes must not spawn three Prime processes");
  } finally { await helper.close(); }
});

test("a stopped Prime daemon publishes zero rows and no stale ones", async () => {
  let running = true;
  const helper = createOccupancyHelper({ adapters: "prime", token: "", refreshMs: 60_000, primePollMs: 0,
    primeSocket: PRIME_SOCKET,
    primeStat: () => ({ isSocket: () => running }),
    primeRun: async () => ({ kind: "ok", stdout: JSON.stringify({ sessions: [PRIME_SESSION] }) }),
    primeStatModels: () => ({ mtimeMs: 1, size: 10 }),
    primeReadModels: () => JSON.stringify({ providers: { "spark-tf": { baseUrl: "http://172.17.0.1:8001/v1" } } }),
  });
  try {
    await helper.refresh();
    assert.equal(helper.payload().adapters.prime.rows, 1);
    assert.equal(helper.payload().rows.length, 1);

    running = false;
    await helper.refresh();
    const payload = helper.payload();
    assert.equal(payload.adapters.prime.rows, 0);
    assert.equal(payload.adapters.prime.stale, false);
    assert.equal(payload.adapters.prime.error, "Prime daemon is not running");
    assert.equal(payload.rows.length, 0, "last session's row must not survive a stopped daemon");

    // A later fast refresh must not resurrect it either.
    await helper.refresh();
    assert.equal(helper.payload().rows.length, 0);
  } finally { await helper.close(); }
});
