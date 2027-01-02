import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { isolatedConfigEnv } from "./isolatedEnv.js";

const ROOT = path.resolve(import.meta.dirname, "../..");
const TOKEN = "synthetic-plugins-route-token";
const PASSWORD = "synthetic-unit-password";
const API_KEY = "sk-synthetic-unit-key";
const UNIT = { id: "unit", name: "Unit", lanIp: "127.0.0.1", llmMonitoring: false, llmPorts: [9], ssh: { port: 9, user: "nobody", auth: "pass", password: PASSWORD } };

/** The real server on a tokened non-loopback bind, with the hello example beside two bad plugins and one that returns getSparks(). */
async function startServer(t, pluginsEnabled) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "plugins-route-"));
  const env = isolatedConfigEnv(dir);
  await writeFile(env.SPARKS_JSON_PATH, JSON.stringify({ sparks: [UNIT] }));
  await cp(path.join(ROOT, "examples/plugins/hello"), path.join(env.PLUGINS_DIR, "hello"), { recursive: true });
  for (const [name, source] of [
    ["broken", "throw new Error('broken at import');"],
    ["late", "export function register() { setTimeout(() => { throw new Error('late throw'); }, 1); setTimeout(() => Promise.reject(new Error('late reject')), 1); }"],
    ["units", "export function register({ router, getSparks }) { router.get('/', (_req, res) => res.json(getSparks())); }"],
  ]) {
    await mkdir(path.join(env.PLUGINS_DIR, name));
    await writeFile(path.join(env.PLUGINS_DIR, name, "plugin.json"), JSON.stringify({ name, title: name, apiVersion: 1 }));
    await writeFile(path.join(env.PLUGINS_DIR, name, "index.js"), source);
  }
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: ROOT,
    env: { ...process.env, ...env, PORT: String(port), BIND_HOST: "0.0.0.0", SPARKDASH_TOKEN: TOKEN, PLUGINS_ENABLED: pluginsEnabled },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill("SIGTERM");
    await exited;
    await rm(dir, { recursive: true, force: true });
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  for (let attempt = 0; attempt < 250 && !output.includes("server listening"); attempt++) {
    if (child.exitCode !== null) break;
    await delay(20);
  }
  assert.ok(output.includes("server listening"), output);
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  return {
    child,
    output: () => output,
    open: (url, init) => fetch(`http://127.0.0.1:${port}${url}`, init),
    login: (url, init) => fetch(`http://127.0.0.1:${port}${url}`, { ...init, headers }),
  };
}

test("plugins on: routes need the login, page files do not, and bad plugins do not stop the server", async (t) => {
  const { child, output, open, login } = await startServer(t, "1");
  for (const url of ["/api/plugins", "/api/plugins/hello/greeting", "/API/plugins/hello/greeting", "/api/plugins/none"]) {
    assert.equal((await open(url)).status, 401, url);
  }
  assert.equal((await open("/api/plugins/hello/greeting", { method: "POST" })).status, 401);
  assert.equal((await open("/plugin-files/hello/", { method: "POST" })).status, 401);

  const { plugins } = await (await login("/api/plugins")).json();
  assert.deepEqual(plugins.map(({ name, page, error }) => [name, page, error]), [
    ["broken", false, "could not be started, see the server log"],
    ["late", false, null],
    ["units", false, null],
    ["hello", true, null],
  ]);
  assert.deepEqual(await (await login("/api/plugins/hello/greeting")).json(), { text: "Hello from the plugin", machines: ["Unit"] });

  assert.equal((await login("/api/sparks/unit/llm-ports/9/api-key", { method: "PUT", body: JSON.stringify({ apiKey: API_KEY }) })).status, 200);
  const units = await (await login("/api/plugins/units")).text();
  assert.ok(!units.includes(PASSWORD) && !units.includes(API_KEY), units);
  assert.match(units, /"hasPassword":true/);
  assert.match(units, /"llmApiKeyPorts":\[9\]/);

  const page = await open("/plugin-files/hello/");
  assert.equal(page.status, 200);
  assert.match(await page.text(), /\/plugin-files\/sparkdash\.js/);
  assert.equal((await open("/plugin-files/hello/index.js")).status, 404);

  assert.equal((await (await login("/api/settings")).json()).pluginsEnabled, true);
  const saved = await login("/api/settings", { method: "PUT", body: JSON.stringify({ pluginsEnabled: false }) });
  assert.equal((await saved.json()).pluginsEnabled, true, "Settings cannot switch plugins");

  assert.match(output(), /broken at import/);
  assert.match(output(), /late throw/);
  assert.match(output(), /late reject/);
  assert.equal(child.exitCode, null);
});

test("plugins off: the routes are 404 and Settings say so", async (t) => {
  const { output, open, login } = await startServer(t, "0");
  for (const url of ["/api/plugins", "/api/plugins/hello/greeting", "/plugin-files/hello/", "/plugin-files/sparkdash.js"]) {
    assert.equal((await login(url)).status, 404, url);
  }
  assert.equal((await open("/api/plugins")).status, 401);
  assert.equal((await (await login("/api/settings")).json()).pluginsEnabled, false);
  assert.ok(!output().includes("[plugins]") && !output().includes("broken at import"));
});
