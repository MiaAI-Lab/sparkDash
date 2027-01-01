import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs/promises";
import { request } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import vm from "node:vm";
import express from "express";
import { pluginsEnabled, registerPluginRoutes } from "../plugins/plugins.js";

const PAGE = "<!doctype html><title>page</title>";
const manifest = (name, extra = {}) => JSON.stringify({ name, title: `The ${name}`, icon: "bolt", order: 1, apiVersion: 1, ...extra });
const answering = (text) => `export function register({ router }) { router.get("/", (_req, res) => res.json({ text: "${text}" })); }`;

async function pluginFolder(t, plugins) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "sparkdash-plugins-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(plugins)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), text);
  }
  return dir;
}

/** Starts an app with the plugin routes; get() sends the path exactly as written. */
async function start(t, dir, { register = registerPluginRoutes, ...options } = {}) {
  const errors = t.mock.method(console, "error", () => {});
  const logs = t.mock.method(console, "log", () => {});
  const app = express();
  const plugins = register(app, { dir, getSparks: () => [], enabled: true, timeoutMs: 200, ...options });
  app.get("*splat", (_req, res) => res.send("the dashboard"));
  await plugins.load();
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const get = (url) => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: server.address().port, path: url, agent: false }, async (res) => {
      let body = "";
      for await (const chunk of res) body += chunk;
      resolve({ status: res.statusCode, headers: res.headers, body });
    }).on("error", reject).end();
  });
  const list = async () => JSON.parse((await get("/api/plugins")).body).plugins;
  return { get, list, errors, logs };
}

test("off: nothing is read or run and every plugin address is a 404", async (t) => {
  const dir = await pluginFolder(t, {
    "hello/plugin.json": manifest("hello"),
    "hello/page/index.html": PAGE,
    "hello/index.js": "globalThis.pluginRanWhileOff = true; export function register() {}",
  });
  const readdir = t.mock.method(fs, "readdir");
  assert.equal(pluginsEnabled({ PLUGINS_ENABLED: "true" }), false);
  const { get } = await start(t, dir, { enabled: pluginsEnabled({}) });
  for (const url of ["/api/plugins", "/api/plugins/hello", "/plugin-files/hello/", "/plugin-files/sparkdash.js"]) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.equal(readdir.mock.callCount(), 0);
  assert.equal(globalThis.pluginRanWhileOff, undefined);
});

test("a missing or empty plugin folder gives an empty list", async (t) => {
  const dir = await pluginFolder(t, { "README.md": "not a plugin", ".git/config": "" });
  assert.deepEqual(await (await start(t, dir)).list(), []);
  const missing = await start(t, path.join(dir, "missing"));
  assert.deepEqual(await missing.list(), []);
  assert.equal(missing.errors.mock.callCount(), 0);
});

test("plugins with a page, a server part or both run and are listed by order, then title", async (t) => {
  const dir = await pluginFolder(t, {
    "both/plugin.json": manifest("both", { order: 5 }),
    "both/page/index.html": PAGE,
    "both/page/js/app.js": "1;",
    "both/index.js": answering("both"),
    "page-only/plugin.json": JSON.stringify({ name: "page-only", title: " Zebra ", apiVersion: 1 }),
    "page-only/page/index.html": PAGE,
    "server-only/plugin.json": manifest("server-only", { title: "Ant", order: 0 }),
    "server-only/index.js": "export async function register({ router, log }) { await null; router.get('/', (_req, res) => res.json({ text: 'late' })); log('started', 1); }",
  });
  const { get, list, logs } = await start(t, dir);
  assert.deepEqual(await list(), [
    { name: "server-only", title: "Ant", icon: "bolt", order: 0, page: false, error: null },
    { name: "page-only", title: "Zebra", icon: null, order: 0, page: true, error: null },
    { name: "both", title: "The both", icon: "bolt", order: 5, page: true, error: null },
  ]);
  const page = await get("/plugin-files/both/");
  assert.equal(page.body, PAGE);
  assert.match(page.headers["content-type"], /text\/html/);
  assert.equal((await get("/plugin-files/both/js/app.js")).body, "1;");
  assert.equal((await get("/plugin-files/both")).headers.location, "/plugin-files/both/");
  assert.equal((await get("/api/plugins/both")).body, '{"text":"both"}');
  assert.equal((await get("/api/plugins/server-only")).body, '{"text":"late"}');
  for (const url of ["/api/plugins/both/other", "/api/plugins/page-only", "/api/plugins/none", "/plugin-files/server-only/", "/plugin-files/both/none.js"]) {
    assert.equal((await get(url)).status, 404, url);
  }
  assert.ok(logs.mock.calls.some((call) => call.arguments.join(" ") === "[plugin:server-only] started 1"));
  const helper = await get("/plugin-files/sparkdash.js");
  assert.equal(helper.status, 200);
  assert.match(helper.headers["content-type"], /javascript/);
});

const BROKEN = {
  "a name with other characters": [{ "Bad_Name/plugin.json": manifest("Bad_Name") }, /^name must be 1-40 characters/],
  "a name that is not the folder name": [{ "one/plugin.json": manifest("two") }, /^name must be the same as the folder name$/],
  "no plugin.json": [{ "one/page/index.html": PAGE }, /^plugin\.json is missing$/],
  "broken JSON": [{ "one/plugin.json": "{ name: one }" }, /^plugin\.json is not valid JSON$/],
  "JSON that is not an object": [{ "one/plugin.json": "[]" }, /^plugin\.json must contain one object$/],
  "no apiVersion": [{ "one/plugin.json": '{"name":"one","title":"One"}' }, /^apiVersion must be 1$/],
  "a newer apiVersion": [{ "one/plugin.json": manifest("one", { apiVersion: 2 }) }, /^apiVersion must be 1$/],
  "no name": [{ "one/plugin.json": '{"title":"One","apiVersion":1}' }, /^name must be/],
  "no title": [{ "one/plugin.json": '{"name":"one","apiVersion":1}' }, /^title must be/],
  "a long title": [{ "one/plugin.json": manifest("one", { title: "x".repeat(41) }) }, /^title must be/],
  "a title with a line break": [{ "one/plugin.json": manifest("one", { title: "a\nb" }) }, /^title must be/],
  "an icon that is not a text": [{ "one/plugin.json": manifest("one", { icon: 1 }) }, /^icon must be/],
  "an order that is not a number": [{ "one/plugin.json": manifest("one", { order: "1" }) }, /^order must be/],
  "neither page nor server part": [{ "one/plugin.json": manifest("one") }, /^there is no page\/index\.html and no index\.js$/],
  "an import error": [{ "one/plugin.json": manifest("one"), "one/index.js": "import './missing.js';" }, /^could not be started, see the server log$/],
  "a syntax error": [{ "one/plugin.json": manifest("one"), "one/index.js": "export function {" }, /^could not be started, see the server log$/],
  "no register()": [{ "one/plugin.json": manifest("one"), "one/index.js": "export const x = 1;" }, /^index\.js does not export register\(\)$/],
  "register() that throws": [{ "one/plugin.json": manifest("one"), "one/index.js": "export function register() { throw new Error('secret detail'); }" }, /^could not be started, see the server log$/],
  "register() that rejects": [{ "one/plugin.json": manifest("one"), "one/index.js": "export async function register() { throw null; }" }, /^could not be started, see the server log$/],
  "register() that never finishes": [{ "one/plugin.json": manifest("one"), "one/index.js": "export const register = ({ router }) => { router.get('/', (_req, res) => res.end()); return new Promise(() => {}); };" }, /^index\.js did not start within 0\.2 s$/],
  "an import that never finishes": [{ "one/plugin.json": manifest("one"), "one/index.js": "await new Promise(() => {}); export function register() {}" }, /^index\.js did not start within 0\.2 s$/],
};

for (const [what, [files, message]] of Object.entries(BROKEN)) {
  test(`${what}: this plugin is skipped with an error and the next one runs`, async (t) => {
    const folder = Object.keys(files)[0].split("/")[0];
    const page = what === "neither page nor server part" ? {} : { [`${folder}/page/index.html`]: PAGE };
    const dir = await pluginFolder(t, { ...page, ...files, "good/plugin.json": manifest("good", { order: 9 }), "good/index.js": answering("good") });
    const { get, list, errors } = await start(t, dir);
    const [broken, good] = await list();
    assert.equal(broken.name, folder);
    assert.equal(broken.page, false);
    assert.match(broken.error, message);
    assert.ok(!broken.error.includes(dir));
    assert.equal(good.error, null);
    assert.equal((await get(`/api/plugins/${folder}`)).status, 404);
    assert.equal((await get(`/plugin-files/${folder}/`)).status, 404);
    assert.equal((await get("/api/plugins/good")).body, '{"text":"good"}');
    assert.equal(errors.mock.callCount(), 1);
  });
}

test("a route that fails answers without details, keeps a 4xx status and the plugin keeps running", async (t) => {
  const dir = await pluginFolder(t, {
    "one/plugin.json": manifest("one"),
    "one/index.js": `export function register({ router }) {
      router.get("/throws", () => { throw new Error("secret detail"); });
      router.get("/rejects", async () => { throw new Error("secret detail"); });
      router.get("/status/:status", ({ params }) => { throw Object.assign(new Error("secret detail"), { status: Number(params.status) }); });
      router.get("/fine", (_req, res) => res.json({ ok: true }));
    }`,
  });
  const { get, errors } = await start(t, dir);
  for (const url of ["/api/plugins/one/throws", "/api/plugins/one/rejects"]) {
    const { status, body } = await get(url);
    assert.equal(status, 500);
    assert.equal(body, '{"error":"Plugin one failed"}');
  }
  assert.equal(errors.mock.callCount(), 2);
  for (const [url, expected] of [["%zz", 400], ["404", 404], ["499", 499], ["200", 500], ["404.5", 500], ["503", 500]]) {
    const { status, body } = await get(`/api/plugins/one/status/${url}`);
    assert.equal(status, expected, url);
    assert.equal(body, expected === 500 ? '{"error":"Plugin one failed"}' : '{"error":"Plugin one refused the request"}');
  }
  assert.equal((await get("/api/plugins/one/fine")).body, '{"ok":true}');
});

test("only files inside page/ can be read", async (t) => {
  const dir = await pluginFolder(t, {
    "one/plugin.json": manifest("one"),
    "one/index.js": "export function register() { /* server source */ }",
    "one/page/index.html": PAGE,
    "one/page/.env": "server source",
    "one/page/.hidden/a.txt": "server source",
    "one/page/linked/a.txt": "fine",
    "hidden/plugin.json": manifest("hidden"),
    "hidden/page/.index.html": PAGE,
    "two/plugin.json": manifest("two"),
    "two/page/index.html": PAGE,
    "outside.txt": "server source",
  });
  await fs.symlink("../index.js", path.join(dir, "one/page/link.js"));
  await fs.symlink("../../outside.txt", path.join(dir, "one/page/outside.txt"));
  await fs.symlink("../..", path.join(dir, "one/page/up"));
  await fs.symlink("../../../outside.txt", path.join(dir, "one/page/linked/index.html"));
  await fs.symlink("linked/a.txt", path.join(dir, "one/page/inside.txt"));
  await fs.symlink(".env", path.join(dir, "one/page/visible.txt"));
  await fs.symlink(".hidden", path.join(dir, "one/page/visible"));
  await fs.symlink(".index.html", path.join(dir, "hidden/page/index.html"));
  const { get, list } = await start(t, dir);
  const at = "/plugin-files/one";
  for (const url of [
    "/../index.js", "/../plugin.json", "/%2e%2e/index.js", "/..%2findex.js", "/..%5cindex.js", "/%252e%252e/index.js",
    "/../../outside.txt", "/../two/page/index.html", "/js/../../index.js", "//../index.js", "/index.js", "/plugin.json",
    "/.env", "/%2eenv", "/.hidden/a.txt", "/link.js", "/outside.txt", "/up/outside.txt", "/up/one/index.js", "/linked/",
    "/visible.txt", "/visible/a.txt",
    "/%00", "/%zz", "/index.html%00.js",
  ]) {
    const { status, body } = await get(at + url);
    assert.equal(status, 404, url);
    assert.ok(!body.includes("server source") && !body.includes("apiVersion"), url);
  }
  assert.equal((await get(`${at}/inside.txt`)).body, "fine");
  assert.equal((await list()).find(({ name }) => name === "hidden").error, "index.html leads to a hidden file");
});

test("links that lead out of the plugin are refused at startup", async (t) => {
  const dir = await pluginFolder(t, {
    "elsewhere/plugin.json": manifest("elsewhere"),
    "elsewhere/page/index.html": PAGE,
    "elsewhere/index.js": answering("elsewhere"),
    "manifest/page/index.html": PAGE,
    "server/plugin.json": manifest("server"),
    "page/plugin.json": manifest("page"),
    "page/index.html": PAGE,
  });
  await fs.rename(path.join(dir, "elsewhere"), path.join(dir, ".elsewhere"));
  await fs.symlink(".elsewhere", path.join(dir, "elsewhere"));
  await fs.symlink("../.elsewhere/plugin.json", path.join(dir, "manifest/plugin.json"));
  await fs.symlink("../.elsewhere/index.js", path.join(dir, "server/index.js"));
  await fs.symlink(".", path.join(dir, "page/page"));
  const { get, list } = await start(t, dir);
  const errors = Object.fromEntries((await list()).map((plugin) => [plugin.name, plugin.error]));
  assert.deepEqual(errors, {
    elsewhere: "the plugin folder must not be a symbolic link",
    manifest: "plugin.json leads outside its folder",
    server: "index.js leads outside its folder",
    page: "index.html leads outside its folder",
  });
  assert.equal((await get("/plugin-files/page/plugin.json")).status, 404);
});

test("the page helper and page files are served when sparkDash is installed below a hidden folder", async (t) => {
  const dir = await pluginFolder(t, {
    ".apps/package.json": '{"type":"module"}',
    ".apps/config/plugins/one/plugin.json": manifest("one"),
    ".apps/config/plugins/one/page/index.html": PAGE,
    ".apps/config/plugins/one/page/js/app.js": "1;",
  });
  const root = path.resolve(import.meta.dirname, "../..");
  const app = path.join(dir, ".apps");
  await fs.cp(path.join(root, "server/plugins"), path.join(app, "server/plugins"), { recursive: true });
  await fs.symlink(path.join(root, "node_modules"), path.join(app, "node_modules"), "junction");
  const { registerPluginRoutes: register } = await import(pathToFileURL(path.join(app, "server/plugins/plugins.js")).href);
  const { get } = await start(t, path.join(app, "config/plugins"), { register });
  const helper = await get("/plugin-files/sparkdash.js");
  assert.equal(helper.status, 200);
  assert.match(helper.body, /window\.sparkdash/);
  assert.equal((await get("/plugin-files/one/")).body, PAGE);
  assert.equal((await get("/plugin-files/one/js/app.js")).body, "1;");
});

test("getSparks hands out a copy, so a plugin cannot change the live list", async (t) => {
  const dir = await pluginFolder(t, {
    "one/plugin.json": manifest("one"),
    "one/index.js": `export function register({ router, getSparks }) {
      router.get("/", (_req, res) => {
        const sparks = getSparks();
        sparks[0].ssh.user = "changed";
        sparks.push({ id: "new" });
        res.json(getSparks());
      });
    }`,
  });
  const live = [{ id: "a", ssh: { user: "me", hasPassword: true } }];
  const { get } = await start(t, dir, { getSparks: () => live });
  assert.deepEqual(JSON.parse((await get("/api/plugins/one")).body), live);
  assert.deepEqual(live, [{ id: "a", ssh: { user: "me", hasPassword: true } }]);
});

test("every colour the page helper copies exists in all four themes", async () => {
  const root = path.resolve(import.meta.dirname, "../..");
  const helper = await fs.readFile(path.join(root, "server/plugins/pageHelper.js"), "utf8");
  const css = await fs.readFile(path.join(root, "src/index.css"), "utf8");
  const colors = helper.match(/const COLORS = \[([^\]]+)\]/)[1].match(/[a-z-]+/g);
  assert.ok(colors.length > 10);
  for (const color of colors) assert.equal(css.match(new RegExp(`^  --color-${color}: [#r]`, "gm"))?.length, 4, color);
});

test("the service worker leaves plugin pages and their API to the network", async () => {
  const listeners = {};
  const source = await fs.readFile(path.resolve(import.meta.dirname, "../../public/sw.js"), "utf8");
  vm.runInNewContext(source, {
    URL,
    self: { location: { origin: "http://localhost" }, addEventListener: (type, listener) => { listeners[type] = listener; } },
    caches: {},
    fetch: () => new Promise(() => {}),
  });
  const handled = (url) => {
    const respondWith = test.mock.fn();
    listeners.fetch({ request: { method: "GET", url: `http://localhost${url}` }, respondWith });
    return respondWith.mock.callCount() === 1;
  };
  assert.equal(handled("/plugin-files/hello/"), false);
  assert.equal(handled("/plugin-files/sparkdash.js"), false);
  assert.equal(handled("/api/plugins"), false);
  assert.equal(handled("/plugins/hello"), true);
});
