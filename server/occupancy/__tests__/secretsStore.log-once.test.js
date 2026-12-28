/**
 * Regression test for repeated loadSecrets log lines.
 *
 * Before the fix, every occupancy poll called loadHelperTokens() -> loadSecrets()
 * and printed the SSH password and LLM API key load lines again, while the helper
 * token line was already gated on its count. This test runs against a clean
 * upstream checkout and uses a fixture passphrase and fixture values only.
 *
 * Run from the checkout root: node --test server/occupancy/__tests__/secretsStore.log-once.test.js
 */
import { test, after } from "node:test";
import { strict as assert } from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

// config.js reads its paths once at import, so the whole file shares one fixture.
const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "secrets-log-once-"));
const storePath = path.join(dir, "sparks-secrets.json");
process.env.SPARKS_SECRETS_PATH = storePath;
process.env.SECRETS_KEY_PATH = path.join(dir, ".secrets-key");
process.env.SPARKDASH_SECRETS_KEY = "fixture-passphrase-not-a-secret";

const lines = [];
const originalLog = console.log;
console.log = (...args) => lines.push(args.join(" "));

const mod = await import(pathToFileURL(path.resolve("server/secretsStore.js")).href);

after(() => {
  console.log = originalLog;
  delete process.env.SPARKS_SECRETS_PATH;
  delete process.env.SECRETS_KEY_PATH;
  delete process.env.SPARKDASH_SECRETS_KEY;
  fs.rmSync(dir, { recursive: true, force: true });
});

const count = (pattern) => lines.filter((line) => pattern.test(line)).length;

test("repeated loadSecrets calls log each loaded count once", () => {
  mod.saveSecrets(
    new Map([["fixture-unit", "fixture-password"]]),
    new Map([["fixture-unit", { 8888: "fixture-llm-key" }]])
  );
  mod.saveHelperTokens(new Map([["fixture-helper", "fixture-helper-token"]]));
  lines.length = 0;

  mod.loadSecrets();
  mod.loadSecrets();
  mod.loadSecrets();

  assert.equal(
    count(/Loaded 1 SSH password\(s\) from encrypted store/),
    1,
    `password log lines: ${JSON.stringify(lines)}`
  );
  assert.equal(
    count(/Loaded 1 LLM API key\(s\) from encrypted store/),
    1,
    `LLM key log lines: ${JSON.stringify(lines)}`
  );
  assert.equal(
    count(/Loaded 1 helper token\(s\) from encrypted store/),
    1,
    `helper token log lines: ${JSON.stringify(lines)}`
  );
});

test("a changed count logs once again while an unchanged count stays quiet", () => {
  // The previous test left the gate at 1 password and 1 LLM key entry.
  mod.saveSecrets(
    new Map([["fixture-a", "fixture-password-a"]]),
    new Map([["fixture-a", { 8888: "fixture-llm-key" }]])
  );
  lines.length = 0;
  mod.loadSecrets();
  assert.equal(count(/SSH password/), 0, JSON.stringify(lines));
  assert.equal(count(/LLM API key/), 0, JSON.stringify(lines));

  mod.saveSecrets(
    new Map([
      ["fixture-a", "fixture-password-a"],
      ["fixture-b", "fixture-password-b"],
    ]),
    new Map([["fixture-a", { 8888: "fixture-llm-key" }]])
  );
  lines.length = 0;
  mod.loadSecrets();
  mod.loadSecrets();

  assert.equal(count(/Loaded 2 SSH password\(s\)/), 1, JSON.stringify(lines));
  assert.equal(count(/SSH password/), 1, JSON.stringify(lines));
  assert.equal(count(/LLM API key/), 0, JSON.stringify(lines));
});

test("removing the store resets the count gate", () => {
  // The previous test left the gate at 2 password entries; a count of 1 logs once.
  mod.saveSecrets(new Map([["fixture-unit", "fixture-password"]]), new Map());
  lines.length = 0;
  mod.loadSecrets();
  assert.equal(count(/Loaded 1 SSH password\(s\)/), 1, JSON.stringify(lines));

  fs.rmSync(storePath);
  assert.equal(mod.loadSecrets().passwords.size, 0);

  // A missing store resets the gate, so the same count logs again when it returns.
  mod.saveSecrets(new Map([["fixture-unit", "fixture-password"]]), new Map());
  lines.length = 0;
  mod.loadSecrets();
  assert.equal(count(/Loaded 1 SSH password\(s\)/), 1, JSON.stringify(lines));
});
