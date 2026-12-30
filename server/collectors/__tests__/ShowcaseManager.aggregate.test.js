import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { ShowcaseManager, noteStreamedTokens, sessionDecodeTps } from "../ShowcaseManager.js";

const stream = (from, to, extra = {}) => ({
  status: "completed", tokenCount: 101, decodeTps: 100, liveTokPerSec: 100, _tFirst: from, _tLast: to, ...extra,
});

test("a finished run with queued streams is measured over the shared decode window", () => {
  // Two engine slots, four streams at 100 tok/s each: 200 tok/s, not 400.
  const streams = [stream(0, 1000), stream(0, 1000), stream(1000, 2000), stream(1000, 2000)];
  assert.equal(sessionDecodeTps({ status: "completed", streams }), 200);
});

test("a running session reports the rolling rate, not finished streams", () => {
  const streams = [stream(0, 1000), stream(0, 1000), stream(1000, 1500, { status: "streaming" })];
  assert.equal(sessionDecodeTps({ status: "running", streams, _liveDecodeTps: 102.5 }), 102.5);
});

test("an unmeasured rate is null", () => {
  const waiting = [stream(null, null, { status: "streaming", tokenCount: 0 })];
  assert.equal(sessionDecodeTps({ status: "running", streams: waiting }), null);
  assert.equal(sessionDecodeTps({ status: "error", streams: [stream(null, null, { status: "error" })] }), null);
});

test("runs archived without an aggregate fall back to tokens over wall time", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "showcase-"));
  try {
    const file = path.join(dir, "history.json");
    const base = { sparkId: "s1", status: "completed", startedAt: 1_000, completedAt: 101_000, totalTokens: 16_384, streams: [] };
    writeFileSync(file, JSON.stringify({
      s1: [{ ...base, sessionId: "old" }, { ...base, sessionId: "new", aggregateDecodeTps: 180 }],
    }));
    const manager = new ShowcaseManager(file);
    assert.equal(manager.getSession("s1", "old").aggregateDecodeTps, 163.84);
    assert.equal(manager.getSession("s1", "new").aggregateDecodeTps, 180);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("live token count follows deltas and the whole text, not each delta rounded up", () => {
  const manager = new ShowcaseManager(path.join(tmpdir(), "showcase-does-not-exist.json"));
  const stream = { content: "", reasoning: "", tokenCount: 0, _t0: 0 };
  for (let i = 1; i <= 10; i++) {
    stream.content += "words"; // one token per delta; rounded up per delta this would be 20
    manager._updateLiveMetrics(stream, { tokenCount: i * 2, tFirst: 1, tLast: 1 + i });
  }
  assert.equal(stream.tokenCount, 13); // 50 chars / 4
  const batched = { content: "x".repeat(400), reasoning: "", tokenCount: 0, _t0: 0 };
  manager._updateLiveMetrics(batched, { tokenCount: 100, tFirst: 1, tLast: 2 });
  assert.equal(batched.tokenCount, 100);
});

test("finished streams correct the estimate of tokens streamed after them", () => {
  const done = { status: "streaming", tokenCount: 150 };
  const open = { status: "streaming", tokenCount: 30 };
  const session = { streams: [done, open] };
  assert.equal(noteStreamedTokens(session, done), 150);
  assert.equal(noteStreamedTokens(session, open), 30);
  Object.assign(done, { status: "completed", tokenCount: 100 }); // usage says 100, not 150
  open.tokenCount = 60;
  assert.equal(noteStreamedTokens(session, open), 50); // 30 + 30 × 100/150
});
