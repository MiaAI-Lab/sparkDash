import test from "node:test";
import assert from "node:assert/strict";
import {
  INSTALL_PROGRAM,
  SPARKBREEZE_TARBALL_SHA256,
  buildClockCapsProgram,
  buildServiceProgram,
  packSecretEnvelope,
  registerSparkBreezeRoutes,
} from "../sparkbreeze/manage.js";

function setup({ run = async () => "RESULT=ok\nMODE=live\nMOK_FP=AA:BB\n", probe = async () => null } = {}) {
  const routes = { get: new Map(), post: new Map(), put: new Map(), delete: new Map() };
  const events = [];
  const changed = [];
  const spark = { id: "s1", name: "Spark 1", kind: "spark", platform: "linux", sparkbreezeMonitoring: true };
  const app = {
    get: (p, fn) => routes.get.set(p, fn),
    post: (p, fn) => routes.post.set(p, fn),
    put: (p, fn) => routes.put.set(p, fn),
    delete: (p, fn) => routes.delete.set(p, fn),
  };
  registerSparkBreezeRoutes(app, {
    registry: { getSpark: (id) => (id === "s1" ? spark : null) },
    recordEvent: (e) => events.push(e),
    onChanged: async (id) => {
      changed.push(id);
    },
    allowChange: () => true,
    rejectLimited: (res, msg) => res.status(429).json({ error: msg }),
    run,
    probe,
  });

  const invoke = async (method, routePath, body = {}, headers = {}) => {
    const fn = routes[method].get(routePath);
    const res = {
      statusCode: 200,
      body: null,
      status(c) {
        this.statusCode = c;
        return this;
      },
      json(v) {
        this.body = v;
        return this;
      },
    };
    await fn({ body, params: { id: "s1" }, headers, socket: { remoteAddress: "127.0.0.1" } }, res);
    return res;
  };
  return { invoke, spark, events, changed };
}

test("install route validates confirmation, platform, monitoring, and passes secrets via stdin only", async () => {
  let captured = null;
  const { invoke, spark, events, changed } = setup({
    run: async (_spark, program, opts) => {
      captured = { program, opts };
      return "RESULT=ok\nMODE=mok-staged\nMOK_FP=11:22:33\n";
    },
  });

  assert.equal((await invoke("post", "/api/sparks/:id/sparkbreeze/install", {})).statusCode, 400);

  spark.kind = "host";
  assert.equal((await invoke("post", "/api/sparks/:id/sparkbreeze/install", { confirm: true })).statusCode, 400);
  spark.kind = "spark";

  spark.sparkbreezeMonitoring = false;
  assert.equal((await invoke("post", "/api/sparks/:id/sparkbreeze/install", { confirm: true })).statusCode, 400);
  spark.sparkbreezeMonitoring = true;

  // Rejects short MOK password (<8 chars)
  assert.equal(
    (await invoke("post", "/api/sparks/:id/sparkbreeze/install", { confirm: true, mokPassword: "short" })).statusCode,
    400
  );

  // Rejects passwords over relayed plain HTTP
  assert.equal(
    (
      await invoke(
        "post",
        "/api/sparks/:id/sparkbreeze/install",
        { confirm: true, sudoPassword: "secret" },
        { "x-forwarded-for": "10.0.0.5" }
      )
    ).statusCode,
    400
  );

  const ok = await invoke("post", "/api/sparks/:id/sparkbreeze/install", {
    confirm: true,
    sudoPassword: "my-sudo-pw",
    mokPassword: "mok-pass-123",
  });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual(ok.body, { success: true, mode: "mok-staged", mokFingerprint: "11:22:33" });
  assert.equal(captured.opts.input, packSecretEnvelope("my-sudo-pw", "mok-pass-123"));
  assert.ok(!captured.program.includes("my-sudo-pw"));
  assert.ok(!captured.program.includes("mok-pass-123"));
  assert.ok(INSTALL_PROGRAM.includes(SPARKBREEZE_TARBALL_SHA256));
  assert.match(INSTALL_PROGRAM, /sha256sum -c/);
  assert.equal(events.length, 1);
  assert.deepEqual(changed, ["s1"]);
});

test("install route surfaces mok-password-required with MOK fingerprint as HTTP 409", async () => {
  const { invoke } = setup({
    run: async () => "RESULT=error\nCODE=mok-password-required\nMOK_FP=DE:AD:BE:EF\nMSG=MOK enrollment needed\n",
  });
  const res = await invoke("post", "/api/sparks/:id/sparkbreeze/install", { confirm: true });
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, "mok-password-required");
  assert.equal(res.body.mokFingerprint, "DE:AD:BE:EF");
});

test("service control and GB10 efficiency clock caps routes run validated programs", async () => {
  const programs = [];
  const { invoke, events } = setup({
    run: async (_spark, program) => {
      programs.push(program);
      return "RESULT=ok\nSTATE=stopped\n";
    },
  });

  assert.equal((await invoke("post", "/api/sparks/:id/sparkbreeze/service", { action: "invalid" })).statusCode, 400);

  const stopRes = await invoke("post", "/api/sparks/:id/sparkbreeze/service", { action: "stop" });
  assert.equal(stopRes.statusCode, 200);
  assert.match(programs[0], /systemctl stop spark-fan\.service/);

  const applyRes = await invoke("put", "/api/sparks/:id/sparkbreeze/clock-caps", { persist: true });
  assert.equal(applyRes.statusCode, 200);
  assert.match(programs[1], /nvidia-smi -lgc 300,2300/);
  assert.match(programs[1], /3300000/);
  assert.match(programs[1], /spark-clock-caps\.service/);

  const resetRes = await invoke("delete", "/api/sparks/:id/sparkbreeze/clock-caps");
  assert.equal(resetRes.statusCode, 200);
  assert.match(programs[2], /nvidia-smi -rgc/);
  assert.equal(events.length, 3);

  assert.throws(() => buildServiceProgram("rm -rf /"), /action must be/);
  assert.match(buildClockCapsProgram("apply", { persist: false }), /PERSIST=0/);
});
