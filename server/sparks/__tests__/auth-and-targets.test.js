import { test } from "node:test";
import assert from "node:assert/strict";
import { allowOpenRemote, authenticate, configuredToken, requireRemoteAuth } from "../../auth.js";
import { createRateLimiter, validateSparkTarget } from "../../validate.js";

test("loopback bind does not require a remote token", () => {
  assert.equal(requireRemoteAuth("127.0.0.1"), false);
  assert.equal(requireRemoteAuth("0.0.0.0"), true);
});

test("open remote bind is on by default and off when SPARKDASH_ALLOW_OPEN_REMOTE=0", () => {
  const previous = process.env.SPARKDASH_ALLOW_OPEN_REMOTE;
  try {
    delete process.env.SPARKDASH_ALLOW_OPEN_REMOTE;
    assert.equal(allowOpenRemote(), true);
    process.env.SPARKDASH_ALLOW_OPEN_REMOTE = "1";
    assert.equal(allowOpenRemote(), true);
    process.env.SPARKDASH_ALLOW_OPEN_REMOTE = "0";
    assert.equal(allowOpenRemote(), false);
  } finally {
    if (previous == null) delete process.env.SPARKDASH_ALLOW_OPEN_REMOTE;
    else process.env.SPARKDASH_ALLOW_OPEN_REMOTE = previous;
  }
});

test("bearer authentication rejects a wrong token", () => {
  const previous = process.env.SPARKDASH_TOKEN;
  process.env.SPARKDASH_TOKEN = "secret-token";
  try {
    assert.equal(configuredToken(), "secret-token");
    const denied = authenticate({ headers: { authorization: "Bearer no" }, query: {} });
    assert.equal(denied.ok, false);
    const allowed = authenticate({ headers: { authorization: "Bearer secret-token" }, query: {} });
    assert.equal(allowed.ok, true);
  } finally {
    if (previous == null) delete process.env.SPARKDASH_TOKEN;
    else process.env.SPARKDASH_TOKEN = previous;
  }
});

test("local units may omit LAN IP while remote units still require a host", () => {
  assert.equal(validateSparkTarget({ isLocal: true }), null);
  assert.match(validateSparkTarget({ isLocal: false }), /lanIp or ssh.host/);
  assert.equal(validateSparkTarget({ lanIp: "192.168.1.20" }), null);
});

test("SSH port is optional and must be an integer from 1 to 65535", () => {
  assert.equal(validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: 2222 } }), null);
  assert.equal(validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: "2200" } }), null);
  assert.equal(validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: "" } }), null);
  assert.match(
    validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: 0 } }),
    /SSH port/
  );
  assert.match(
    validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: 65536 } }),
    /SSH port/
  );
  assert.match(
    validateSparkTarget({ lanIp: "192.168.1.20", ssh: { port: "22abc" } }),
    /SSH port/
  );
});

test("local units get the same SSH user check as remote ones", () => {
  assert.match(validateSparkTarget({ isLocal: true, ssh: { user: "a;b" } }), /Invalid SSH user/);
});

test("rate limiter expires stale keys instead of growing forever", () => {
  const allow = createRateLimiter(2, 20);
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), true);
  assert.equal(allow("a"), false);
  const started = Date.now();
  while (Date.now() - started < 30) { /* wait out the window */ }
  assert.equal(allow("a"), true);
});

test("llmHost validates for remote and hostless local Sparks", () => {
  for (const base of [{ lanIp: "spark-head" }, { isLocal: true }]) {
    assert.equal(validateSparkTarget({ ...base, llmHost: "192.168.0.64" }), null);
    assert.equal(validateSparkTarget({ ...base, llmHost: " 192.168.0.64 " }), null);
    assert.equal(validateSparkTarget({ ...base, llmHost: " " }), null);
    assert.equal(validateSparkTarget({ ...base, llmHost: null }), null);
    assert.equal(validateSparkTarget({ ...base, llmHost: "" }), null);
    for (const llmHost of ["169.254.169.254", "http://bad", "bad;host", 123]) {
      assert.match(validateSparkTarget({ ...base, llmHost }), /llmHost/);
    }
  }
});

test("validateSparkTarget: a NAS UPS name must be a plain NUT name", () => {
  const base = { lanIp: "10.0.0.20" };
  assert.equal(validateSparkTarget({ ...base, nas: { upsName: "ups" } }), null);
  assert.equal(validateSparkTarget({ ...base, nas: { upsName: "ups@10.0.0.5:3493" } }), null);
  assert.equal(validateSparkTarget({ ...base, nas: { upsName: "" } }), null);
  assert.match(validateSparkTarget({ ...base, nas: { upsName: "ups'; reboot" } }), /Invalid UPS name/);
});

test("validateSparkTarget: NAS options out of range are rejected, not silently replaced", () => {
  const base = { lanIp: "10.0.0.20" };
  assert.equal(validateSparkTarget({ ...base, nas: { drivePollSeconds: null, hddWarnC: 45, hddCriticalC: 52, ssdLifeWarnPct: 5 } }), null);
  assert.match(validateSparkTarget({ ...base, nas: { hddWarnC: 25 } }), /hddWarnC must be a whole number from 30 to 80/);
  assert.match(validateSparkTarget({ ...base, nas: { ssdLifeWarnPct: 0 } }), /ssdLifeWarnPct/);
  assert.match(validateSparkTarget({ ...base, nas: { drivePollSeconds: 5 } }), /drivePollSeconds/);
  assert.match(validateSparkTarget({ ...base, nas: { hddWarnC: 60, hddCriticalC: 55 } }), /below hddCriticalC/);
  assert.match(validateSparkTarget({ ...base, nas: { upsName: "-h" } }), /Invalid UPS name/);
  // Fractions and a lone half of a pair that crosses the default are rejected, as in the dialog.
  assert.match(validateSparkTarget({ ...base, nas: { drivePollSeconds: 15.5 } }), /whole number/);
  assert.match(validateSparkTarget({ ...base, nas: { hddWarnC: 56 } }), /below hddCriticalC/);
  assert.match(validateSparkTarget({ ...base, nas: { ssdCriticalC: 65 } }), /below ssdCriticalC/);
});
