import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { loadHermes, mapHermesSession, isoFromTimestamp } from "./hermesAdapter.js";

test("missing Hermes state is unavailable, not an empty success", async () => {
  assert.equal((await loadHermes({})).coverage, "unavailable");
  assert.equal((await loadHermes({ stateDir: path.join(os.tmpdir(), "sparkdash-hermes-missing") })).coverage, "unavailable");
});

test("a corrupt sessions file is unavailable and a real empty file is supported", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-"));
  fs.writeFileSync(path.join(dir, "sessions.json"), "{");
  const corrupt = await loadHermes({ stateDir: dir });
  assert.equal(corrupt.coverage, "unavailable");
  assert.match(corrupt.error, /corrupt/);
  assert.equal(corrupt.rows.length, 0);

  fs.writeFileSync(path.join(dir, "sessions.json"), "[]");
  const empty = await loadHermes({ stateDir: dir });
  assert.equal(empty.coverage, "supported");
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.error, null);
});

test("generating comes from running state, not from how old the timestamp is", () => {
  const idle = mapHermesSession({
    id: "old",
    title: "Old",
    status: "idle",
    updated_at: "2020-01-01T00:00:00Z",
  });
  assert.equal(idle.activity, "unknown");
  assert.equal(idle.activityProvenance, "none");

  const live = mapHermesSession(
    { id: "live", title: "Live", running: true, updated_at: "2020-01-01T00:00:00Z", billing_base_url: "http://10.0.0.8:8000/v1" },
    {}
  );
  assert.equal(live.activity, "generating");
  assert.equal(live.activityProvenance, "native");
  assert.deepEqual(live.origin, { host: "10.0.0.8", port: 8000 });
});

test("a state.db read failure is partial and does not pretend the list is empty-healthy", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-db-"));
  fs.writeFileSync(path.join(dir, "state.db"), "");
  const failed = await loadHermes({ stateDir: dir, readDb: async () => { throw new Error("locked"); } });
  assert.equal(failed.coverage, "partial");
  assert.match(failed.error, /locked/);
  const none = await loadHermes({ stateDir: dir, readDb: () => null });
  assert.equal(none.coverage, "partial");
  assert.match(none.error, /no readable sessions/);
});

test("the private database subprocess also excludes the helper bearer", async (t) => {
  const { readHermesDb } = await import("./hermesAdapter.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-env-"));
  const savedPath = process.env.PATH;
  const savedToken = process.env.OCCUPANCY_TOKEN;
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedToken === undefined) delete process.env.OCCUPANCY_TOKEN;
    else process.env.OCCUPANCY_TOKEN = savedToken;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, "python3"), `#!${process.execPath}\nconsole.log(JSON.stringify({ rows: [{
    id: 'fixture', title: !Object.hasOwn(process.env, 'OCCUPANCY_TOKEN') && Boolean(process.env.HOME) ? 'isolated' : 'exposed'
  }] }));\n`, { mode: 0o700 });
  process.env.PATH = dir;
  process.env.OCCUPANCY_TOKEN = "disposable-fixture-only";
  assert.equal((await readHermesDb(path.join(dir, "unused.db")))[0].title, "isolated");
});

test("an existing empty Hermes directory is unavailable", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-empty-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal((await loadHermes({ stateDir: dir })).coverage, "unavailable");
});

test("a pending Hermes database read yields the event loop", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-async-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "state.db"), "");
  let finish;
  const pending = loadHermes({ stateDir: dir, readDb: () => new Promise(resolve => { finish = resolve; }) });
  await new Promise(resolve => setImmediate(resolve));
  finish([]);
  assert.equal((await pending).coverage, "supported");
});

test("a real Hermes database child yields to timers and is killed on cancellation", { timeout: 3000 }, async (t) => {
  const { readHermesDb } = await import('./hermesAdapter.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sparkdash-hermes-cancel-'));
  const savedPath = process.env.PATH;
  const pidFile = path.join(dir, 'child.pid');
  let pid;
  t.after(() => {
    process.env.PATH = savedPath;
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(dir, 'python3'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`, { mode: 0o700 });
  process.env.PATH = dir;
  const controller = new AbortController();
  const pending = readHermesDb(path.join(dir, 'fixture.db'), { signal: controller.signal });
  const rejected = assert.rejects(pending, /could not be read/);
  for (let i = 0; i < 100 && !fs.existsSync(pidFile); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(fs.existsSync(pidFile), true, 'event loop must run while database child is alive');
  pid = Number(fs.readFileSync(pidFile, 'utf8'));
  process.kill(pid, 0);
  controller.abort();
  await rejected;
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); } catch (error) { assert.equal(error.code, 'ESRCH'); pid = null; break; }
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.equal(pid, null, 'owned database child must exit after cancellation');
});

// Task 4.1: the fixture is Atlas's `~/.hermes/state.db` shape (title NULL, an
// absolute cwd, `last_activity_at` as epoch seconds, `billing_base_url` naming
// the gateway). The reader must accept that shape and must not write to it.
test("a state.db shaped like Atlas's is read read-only and leaves the file byte-identical", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-real-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "state.db");
  const script = `
import sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, model TEXT, "
            "billing_base_url TEXT, last_activity_at REAL, ended_at REAL, archived INTEGER, hidden INTEGER)")
con.execute("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?)", (
  "local-fixture", None, "/home/user/.pi/agent", "qwen3.8-flash-next-tensorfold",
  "http://172.17.0.1:8001/v1", 1795668975.1092155, None, 0, 0))
con.commit(); con.close()
`;
  const built = spawnSync("python3", ["-c", script, db], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const before = createHash("sha256").update(fs.readFileSync(db)).digest("hex");
  const beforeStat = fs.statSync(db);

  const out = await loadHermes({ stateDir: dir, now: () => 1795668975109.2155 + 60_000 });
  assert.equal(out.coverage, "supported");
  assert.equal(out.error, null);
  assert.equal(out.rows.length, 1);
  const [row] = out.rows;
  assert.equal(row.harness, "hermes");
  assert.equal(row.sessionId, "local-fixture");
  assert.equal(row.cwd, "agent", "the row carries the folder name, never the absolute path");
  assert.equal(row.title, "agent", "a session with no title is labelled by its folder, never by its id");
  assert.equal(row.updatedAt, new Date(1795668975.1092155 * 1000).toISOString(),
    "last_activity_at is the timestamp column this database actually has, in epoch seconds");
  assert.match(row.updatedAt, /^2026-/, "a seconds stamp must not date the row to January 1970");
  assert.deepEqual(row.origin, { host: "172.17.0.1", port: 8001 },
    "the gateway address comes from the row's own billing_base_url");

  const after = createHash("sha256").update(fs.readFileSync(db)).digest("hex");
  assert.equal(after, before, "the Hermes store must be opened read-only");
  assert.equal(fs.statSync(db).mtimeMs, beforeStat.mtimeMs);
  assert.equal(fs.readdirSync(dir).sort().join(","), "state.db", "no -wal, -shm or journal file is created");
});

// The live row read 1970-01-21T18:47:48.975Z because `last_activity_at` is epoch
// seconds. This pins the units, and that a milliseconds stamp is the same instant.
test("an epoch-seconds timestamp is seconds, and a millisecond stamp is the same instant", () => {
  const seconds = 1795668975.1092155;
  assert.equal(isoFromTimestamp(seconds), new Date(seconds * 1000).toISOString());
  assert.match(isoFromTimestamp(seconds), /^2026-11-26T/, "not January 1970");
  assert.equal(isoFromTimestamp(seconds * 1000), isoFromTimestamp(seconds));
  assert.equal(isoFromTimestamp(String(seconds)), isoFromTimestamp(seconds));
  assert.equal(isoFromTimestamp("2026-11-26T04:56:15.109Z"), "2026-11-26T04:56:15.109Z");
  assert.equal(isoFromTimestamp(0), "");
  assert.equal(isoFromTimestamp(null), "");
  assert.equal(isoFromTimestamp(""), "");
  // A real Atlas row, mapped exactly as the store hands it over.
  const row = mapHermesSession({ id: "local-fixture", cwd: "/home/user/.pi/agent",
    base_url: "http://172.17.0.1:8001/v1", updated_at: seconds });
  assert.equal(row.updatedAt, new Date(seconds * 1000).toISOString());
  assert.equal(row.cwd, "agent");
  assert.deepEqual(row.origin, { host: "172.17.0.1", port: 8001 });
});

// --- A closed session is not a running session, and a stale one is not either --

const AT = 1795668975109.2155;
const at = (ms) => new Date(ms).toISOString();

function dbFixture(t, row) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-life-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = path.join(dir, "state.db");
  const script = `
import json, sqlite3, sys
con = sqlite3.connect(sys.argv[1])
con.execute("CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, cwd TEXT, model TEXT, "
            "billing_base_url TEXT, last_activity_at REAL, ended_at REAL, archived INTEGER, hidden INTEGER)")
con.execute("INSERT INTO sessions VALUES (:id, :title, :cwd, :model, :base, :activity, :ended, 0, 0)", json.loads(sys.argv[2]))
con.commit(); con.close()
`;
  const built = spawnSync("python3", ["-c", script, db, JSON.stringify(row)], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  return dir;
}

test("a session with ended_at set is not a row at all", async (t) => {
  const dir = dbFixture(t, { id: "local-413489ec58b19f3418cf54a42758392bd2b958eccdec947fd399992fa701e96e",
    title: null, cwd: "/home/user/.pi/agent", model: "m", base: "http://172.17.0.1:8001/v1",
    activity: 1795668975.1092155, ended: 1795668989.0631256 });
  const out = await loadHermes({ stateDir: dir, now: () => AT + 60_000 });
  // The store was readable, so coverage stays supported; there is simply nothing running.
  assert.equal(out.coverage, "supported");
  assert.deepEqual(out.rows, [], "a closed session must never reach the card");
  assert.equal(mapHermesSession({ id: "x", cwd: "/a/b", updated_at: 1, ended_at: 2 }), null);
  assert.equal(mapHermesSession({ id: "x", cwd: "/a/b", updated_at: 1, endReason: "cli_close" }) === null, false,
    "an end reason alone is not the stamp this reader trusts");
});

test("a running session shows its own title", async (t) => {
  const dir = dbFixture(t, { id: "local-live", title: "Fix the Spark card", cwd: "/home/user/codebase/atlas",
    model: "m", base: "http://172.17.0.1:8001/v1", activity: 1795668975.1092155, ended: null });
  const out = await loadHermes({ stateDir: dir, now: () => AT + 60_000 });
  assert.equal(out.rows.length, 1);
  assert.equal(out.rows[0].title, "Fix the Spark card");
  assert.equal(out.rows[0].cwd, "atlas");
});

test("a session older than the 12 h window, or with no timestamp, is not a row", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-hermes-stale-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "sessions.json"), JSON.stringify([
    { id: "fresh", title: "Fresh", updated_at: at(AT - 60_000) },
    { id: "stale", title: "Stale", updated_at: at(AT - 13 * 3600_000) },
    { id: "undated", title: "Undated" },
    { id: "closed", title: "Closed", updated_at: at(AT - 60_000), ended_at: at(AT - 30_000) },
  ]));
  const out = await loadHermes({ stateDir: dir, now: () => AT });
  assert.deepEqual(out.rows.map((row) => row.sessionId), ["fresh"]);
});
