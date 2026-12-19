/**
 * llama.cpp live decode view: per-stream decode rate from per-slot
 * n_decoded deltas, decode/prefill activity flags, first-seen slots without a baseline spike,
 * and engineVersion / contextLength from /props.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { LlmProbe } from "../LlmProbe.js";

const POLL_MS = 3000;

function jsonRes(data, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data, text: async () => JSON.stringify(data) };
}
function textRes(txt, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => txt, json: async () => ({}) };
}

const idle = (id = 0) => ({ id, is_processing: false, id_task: 1, n_prompt_tokens_processed: 0, next_token: [{ n_decoded: 0 }] });
const busy = (decoded, prompted = 0, id = 0) => ({
  id,
  is_processing: true,
  id_task: 2,
  n_prompt_tokens_processed: prompted,
  next_token: [{ n_decoded: decoded }],
});

/** A scripted llama-server: set `srv.slots`, `srv.props`, `srv.pred`, `srv.prompt` between polls. */
function harness(t) {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const probe = new LlmProbe({ lanIp: "127.0.0.1" }, 8080);
  probe.serverIsOpenAI = false; // detected as a native llama.cpp server: the snapshot reports it as live
  const srv = { slots: [idle(0), idle(1)], props: null, metrics: false, pred: 1000, prompt: 500 };
  probe._fetch = async (url) => {
    const path = String(url).replace(/^https?:\/\/[^/]+/, "");
    if (path === "/slots") return jsonRes(srv.slots);
    if (path === "/props") return srv.props ? jsonRes(srv.props) : jsonRes({}, 404);
    if (path === "/metrics") {
      if (!srv.metrics) return jsonRes({}, 404);
      return textRes(
        `llamacpp:prompt_tokens_total ${srv.prompt}\nllamacpp:tokens_predicted_total ${srv.pred}\n`
      );
    }
    return jsonRes({}, 404);
  };
  const step = async (ms = POLL_MS) => {
    now += ms;
    return probe._probeLlamaCpp();
  };
  return { probe, srv, step };
}

test("two busy slots advancing n_decoded: perStreamTps is the mean per-slot rate", async (t) => {
  const { srv, step } = harness(t);
  await step(); // both slots seen idle: seeds baselines and the poll clock
  srv.slots = [busy(30, 0, 0), busy(60, 0, 1)]; // +30 and +60 tokens in 3 s = 10 and 20 tok/s
  const first = await step();
  assert.ok(first.perStreamTps != null, "perStreamTps is measured");
  assert.ok(Math.abs(first.perStreamTps - 15) < 0.05, `per-stream ${first.perStreamTps}`);
  assert.equal(first.decodeActive, true);
  assert.equal(first.generationTpsSource, "slots");
  assert.equal(first.requestsRunning, 2);
  assert.ok(Math.abs(first.generationTps - 30) < 0.5, `aggregate ${first.generationTps}`);

  srv.slots = [busy(80, 0, 0), busy(140, 0, 1)]; // +50 and +80 = 16.67 and 26.67 tok/s
  const second = await step();
  assert.ok(Math.abs(second.perStreamTps - 21.67) < 0.05, `per-stream ${second.perStreamTps}`);
  assert.equal(second.decodeActive, true);
  assert.equal(second.generationTpsSource, "slots");
  assert.equal(second.requestsRunning, 2);
});

test("a slot first seen mid-request does not count its whole n_decoded / n_prompt_tokens_processed", async (t) => {
  const { srv, step } = harness(t); // /metrics off: the slot path alone must not spike
  srv.slots = [idle(0)];
  await step(); // seeds the poll clock with slot 0 only
  srv.slots = [idle(0), busy(5000, 3000, 1)]; // slot 1 appears already deep into a request
  const snap = await step();
  assert.ok(snap.generationTps < 100, `generationTps ${snap.generationTps} must not be the whole 5000 / 3 s`);
  assert.ok(snap.prefillTps < 100, `prefillTps ${snap.prefillTps} must not be the whole 3000 / 3 s`);
  assert.equal(snap.perStreamTps, null, "no delta yet, so no per-stream rate");
  assert.equal(snap.requestsRunning, 1);
  // Next poll counts only real progress.
  srv.slots = [idle(0), busy(5090, 3000, 1)];
  const next = await step();
  assert.ok(Math.abs(next.generationTps - 30) < 0.5, `generationTps ${next.generationTps}`);
  assert.ok(Math.abs(next.perStreamTps - 30) < 0.05);
});

test("/props build_info and default_generation_settings.n_ctx fill engineVersion and contextLength", async (t) => {
  const { srv, step } = harness(t);
  srv.props = { build_info: "b12977-x", default_generation_settings: { n_ctx: 1048576 } };
  const snap = await step();
  assert.equal(snap.engineVersion, "b12977-x");
  assert.equal(snap.contextLength, 1048576);
});

test("all slots idle: decodeActive false and perStreamTps null", async (t) => {
  const { srv, step } = harness(t);
  await step();
  const snap = await step();
  assert.equal(snap.decodeActive, false);
  assert.equal(snap.perStreamTps, null);
  assert.equal(snap.generationTps, 0);
  assert.equal(snap.generationTpsSource, null);
  assert.equal(snap.requestsRunning, 0);
  // Busy then idle again returns to the quiet state.
  srv.slots = [busy(30, 0, 0), idle(1)];
  assert.equal((await step()).decodeActive, true);
  srv.slots = [idle(0), idle(1)];
  const done = await step();
  assert.equal(done.decodeActive, false);
  assert.equal(done.perStreamTps, null);
});
