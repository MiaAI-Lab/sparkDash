/**
 * SparkRegistry LLM API key sync guard (follow-up to #25/#26).
 *
 * An out-of-band sparks.json edit can rename llmPorts without touching the
 * encrypted secrets store; PATCH /api/sparks/:id was the other bypass. Result:
 * the registry kept an orphaned key on the old port (probe then hit the host
 * without auth → 401s). Covered here:
 *   - load-time reconcile: unambiguous single-port rename MOVES the key
 *   - load-time reconcile: every other mismatch shape is warn-only and NEVER
 *     deletes stored key material at load
 *   - syncLlmApiKeysToPorts: rename move + prune semantics (the rails the
 *     PATCH llmPorts path and PUT /api/sparks/:id/llm-ports drive)
 *
 * Run: npm test
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Env must be set before the first import of config.js (paths are captured as
// consts at module evaluation); each node --test file runs in its own process.
const TMPDIR = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-registry-keys-"));
process.env.SPARKS_JSON_PATH = path.join(TMPDIR, "sparks.json");
process.env.SPARKS_SECRETS_PATH = path.join(TMPDIR, "sparks-secrets.json");
process.env.SECRETS_KEY_PATH = path.join(TMPDIR, ".secrets-key");
process.env.LLM_PORT = "8888";

const { SparkRegistry } = await import("../SparkRegistry.js");
const { saveSecrets } = await import("../../secretsStore.js");
const { LLM_PORT } = await import("../../config.js");

/** Synthetic test key only — never real key material. */
const TEST_KEY = "sk-test-0000";

const SPARK_ID = "t";

/**
 * Seed sparks.json + the encrypted secrets store, then construct the registry
 * through its real load path so the load-time reconcile provably runs.
 * @param {number[]} llmPorts configured ports
 * @param {Record<string, string>} llmApiKeys port -> key in the secrets store
 * @param {{ reset?: boolean }} [opts] reset wipes seeded state first
 */
function loadRegistry(llmPorts, llmApiKeys = {}, { reset = false } = {}) {
  if (reset) {
    fs.rmSync(process.env.SPARKS_JSON_PATH, { force: true });
    fs.rmSync(process.env.SPARKS_SECRETS_PATH, { force: true });
  }
  fs.writeFileSync(
    process.env.SPARKS_JSON_PATH,
    JSON.stringify({
      sparks: [{ id: SPARK_ID, name: "T", lanIp: "127.0.0.1", llmPorts }],
    })
  );
  saveSecrets(
    new Map(),
    new Map([[SPARK_ID, Object.fromEntries(Object.entries(llmApiKeys))]])
  );
  return new SparkRegistry();
}

/** Capture `[SparkRegistry]` warns for the duration of fn(). */
function captureRegistryWarns(fn) {
  const lines = [];
  const orig = console.warn;
  console.warn = (...args) => {
    if (typeof args[0] === "string" && args[0].includes("[SparkRegistry]")) {
      lines.push(args[0]);
    }
  };
  try {
    fn();
  } finally {
    console.warn = orig;
  }
  return lines;
}

// ─── Load-time reconcile ─────────────────────────────────

test("load reconcile: unambiguous single-port rename moves the key", () => {
  const r = loadRegistry([8899], { "8888": TEST_KEY });
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [8899]);
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), false);
  assert.equal(r.getSpark(SPARK_ID).llmApiKeys["8899"], TEST_KEY);
});

test("load reconcile: single-port rename warns with migration message", () => {
  const warns = captureRegistryWarns(() => loadRegistry([8899], { "8888": TEST_KEY }));
  assert.equal(warns.length, 1);
  assert.equal(
    warns[0],
    "[SparkRegistry] migrated LLM API key for spark t: port 8888 -> port 8899 after out-of-band config change"
  );
});

test("load reconcile: ambiguous shape never prunes — key on 8888 survives", () => {
  const r = loadRegistry([8015, 8899], { "8888": TEST_KEY });
  // No destructive load path: the orphaned key must still exist, unmoved.
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), true);
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [8888]);
  assert.equal(r.getSpark(SPARK_ID).llmApiKeys["8888"], TEST_KEY);
});

test("load reconcile: ambiguous shape warns listing port numbers only", () => {
  const warns = captureRegistryWarns(() => loadRegistry([8015, 8899], { "8888": TEST_KEY }));
  assert.equal(warns.length, 1);
  assert.equal(
    warns[0],
    "[SparkRegistry] spark t LLM key/port mismatch: keyed=<8888> missing=<8015, 8899>"
  );
  assert.doesNotMatch(warns[0], /sk-test-0000/);
});

test("load reconcile: aligned shape stays silent and unchanged", () => {
  const warns = captureRegistryWarns(() => loadRegistry([8899], { "8899": TEST_KEY }));
  assert.deepEqual(warns, []);
  const r = loadRegistry([8899], { "8899": TEST_KEY });
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [8899]);
});

// ─── syncLlmApiKeysToPorts (PATCH llmPorts / PUT llm-ports rails) ──

function registryWithKey() {
  const r = loadRegistry([8899], { "8899": TEST_KEY }, { reset: true });
  r.addSpark({ id: "sp", name: "SP", lanIp: "127.0.0.1", llmPorts: [8888] });
  r.setLlmApiKey("sp", 8888, TEST_KEY);
  return r;
}

test("syncLlmApiKeysToPorts: single rename moves the key with value intact", () => {
  const r = registryWithKey();
  r.syncLlmApiKeysToPorts("sp", [8888], [8899]);
  assert.deepEqual(r.llmApiKeyPorts("sp"), [8899]);
  assert.equal(r.getSpark("sp").llmApiKeys["8899"], TEST_KEY);
  assert.equal(r.hasLlmApiKey("sp", 8888), false);
});

test("syncLlmApiKeysToPorts: no-shape change is a no-op", () => {
  const r = registryWithKey();
  r.syncLlmApiKeysToPorts("sp", [8888], [8888]);
  assert.equal(r.hasLlmApiKey("sp", 8888), true);
  assert.equal(r.getSpark("sp").llmApiKeys["8888"], TEST_KEY);
});

test("syncLlmApiKeysToPorts: removed port without rename is pruned", () => {
  const r = registryWithKey();
  r.setLlmApiKey("sp", 9001, TEST_KEY);
  r.syncLlmApiKeysToPorts("sp", [8888, 9001], [8888]);
  assert.deepEqual(r.llmApiKeyPorts("sp"), [8888]);
});

// ─── patchSpark (PATCH /api/sparks/:id path) ─────────────────────

test("patchSpark: llmPorts [] normalizes to the default port and moves the key", () => {
  const r = loadRegistry([8899], { "8899": TEST_KEY }, { reset: true });
  const { spark, llmPortsSynced } = r.patchSpark(SPARK_ID, { llmPorts: [] });
  assert.equal(llmPortsSynced, true);
  assert.deepEqual(spark.llmPorts, [LLM_PORT]);
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [LLM_PORT]);
  assert.equal(r.getSpark(SPARK_ID).llmApiKeys[String(LLM_PORT)], TEST_KEY);
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8899), false);
});

test("patchSpark: legacy scalar llmPorts is applied and the key follows", () => {
  const r = loadRegistry([8888], { "8888": TEST_KEY }, { reset: true });
  const { spark } = r.patchSpark(SPARK_ID, { llmPorts: "8899" });
  assert.deepEqual(spark.llmPorts, [8899]);
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [8899]);
  assert.equal(r.getSpark(SPARK_ID).llmApiKeys["8899"], TEST_KEY);
});

test("patchSpark: a body without llmPorts never touches keys", () => {
  const r = loadRegistry([8888], { "8888": TEST_KEY }, { reset: true });
  const { llmPortsSynced } = r.patchSpark(SPARK_ID, { name: "renamed" });
  assert.equal(llmPortsSynced, false);
  assert.deepEqual(r.llmApiKeyPorts(SPARK_ID), [8888]);
  assert.equal(r.getSpark(SPARK_ID).name, "renamed");
});

test("patchSpark: pointing a unit at another host drops its stored secrets", () => {
  const r = loadRegistry([8888], { "8888": TEST_KEY }, { reset: true });
  r.setPassword(SPARK_ID, "pw-test");
  r.patchSpark(SPARK_ID, { lanIp: "127.0.0.1", ssh: { user: "root" } }); // Edit resends unchanged fields
  assert.equal(r.hasPassword(SPARK_ID), true);
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), true);
  r.patchSpark(SPARK_ID, { lanIp: "10.0.0.9" });
  assert.equal(r.hasPassword(SPARK_ID), false);
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), false);
  r.patchSpark(SPARK_ID, { lanIp: "10.0.0.10", ssh: { password: "pw-new" } });
  assert.equal(r.getSpark(SPARK_ID).ssh.password, "pw-new");
});

test("patchSpark: a new SSH host drops the LLM API keys (bench tunnel endpoint)", () => {
  const r = loadRegistry([8888], { "8888": TEST_KEY }, { reset: true });
  r.patchSpark(SPARK_ID, { ssh: { user: "other" } }); // same host, same LLM
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), true);
  r.patchSpark(SPARK_ID, { ssh: { host: "10.0.0.9" } });
  assert.equal(r.getSpark(SPARK_ID).lanIp, "127.0.0.1");
  assert.equal(r.hasLlmApiKey(SPARK_ID, 8888), false);
});

test("the secrets file is written owner-only, also over an older world-readable one", () => {
  const file = process.env.SPARKS_SECRETS_PATH;
  // An install from before this change left the file 0644.
  fs.writeFileSync(file, "{}\n", { mode: 0o644 });
  fs.chmodSync(file, 0o644);

  saveSecrets(new Map([[SPARK_ID, "synthetic-test-password"]]));

  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("loading leaves a symlinked secrets file and its target alone", async () => {
  const { loadSecrets } = await import("../../secretsStore.js");
  const file = process.env.SPARKS_SECRETS_PATH;
  saveSecrets(new Map([[SPARK_ID, "synthetic-test-password"]]));
  const target = `${file}.real`;
  fs.renameSync(file, target);
  fs.chmodSync(target, 0o644);
  fs.symlinkSync(target, file);
  try {
    const { passwords } = loadSecrets();
    assert.equal(passwords.get(SPARK_ID), "synthetic-test-password");
    // The symlink is not a regular file, so the target's mode is not rewritten.
    assert.equal(fs.statSync(target).mode & 0o777, 0o644);
  } finally {
    fs.unlinkSync(file);
    fs.renameSync(target, file);
  }
});

test("loading tightens a secrets file left world-readable by an older version", async () => {
  const { loadSecrets } = await import("../../secretsStore.js");
  const file = process.env.SPARKS_SECRETS_PATH;
  saveSecrets(new Map([[SPARK_ID, "synthetic-test-password"]]));
  // What an install from before the mode change still has on disk. A stable
  // fleet may never save again, so the save-time mode alone would not reach it.
  fs.chmodSync(file, 0o644);

  const { passwords } = loadSecrets();

  assert.equal(passwords.get(SPARK_ID), "synthetic-test-password");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("publicSparks, which GET /api/sparks and plugins receive, holds no password or API key", () => {
  const r = loadRegistry([8888], { "8888": TEST_KEY }, { reset: true });
  r.setPassword(SPARK_ID, "pw-test");
  const text = JSON.stringify(r.publicSparks);
  assert.ok(!text.includes(TEST_KEY) && !text.includes("pw-test"), text);
  assert.match(text, /"hasPassword":true/);
});
