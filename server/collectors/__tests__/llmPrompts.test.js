/**
 * Shared prompt catalog used by Showcase and Decode bench.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import {
  STRUCTURAL_PROMPTS,
  DECODE_PROSE_PROMPT,
  DECODE_JSON_PROMPT,
  DECODE_BENCH_TYPES,
  DECODE_BENCH_DEFAULT_TYPE,
  pickShowcasePrompts,
  pickDecodeBenchPrompts,
  normalizeDecodeBenchType,
  decodeBenchPromptForType,
  withFillToMaxInstruction,
} from "../../../src/shared/llmPrompts.js";

test("pickShowcasePrompts structural cycles the shared catalog", () => {
  const one = pickShowcasePrompts("structural", 1);
  assert.equal(one.length, 1);
  assert.equal(one[0], STRUCTURAL_PROMPTS[0]);
  const many = pickShowcasePrompts("structural", STRUCTURAL_PROMPTS.length + 2);
  assert.equal(many[0], STRUCTURAL_PROMPTS[0]);
  assert.equal(many[STRUCTURAL_PROMPTS.length], STRUCTURAL_PROMPTS[0]);
});

test("bench-style showcase prompts apply fill-to-max", () => {
  const prompts = pickShowcasePrompts("structural", 2).map(withFillToMaxInstruction);
  for (const p of prompts) {
    assert.match(p, /maximum output length/);
  }
});

test("decode bench defaults to prose, not the Showcase catalog", () => {
  const one = pickDecodeBenchPrompts(1);
  assert.equal(one.length, 1);
  assert.equal(one[0], DECODE_PROSE_PROMPT);
  assert.match(one[0], /hash map works/);
  assert.doesNotMatch(one[0], /maximum output length/);
  assert.notEqual(one[0], STRUCTURAL_PROMPTS[0]);

  const many = pickDecodeBenchPrompts(4);
  assert.equal(many.length, 4);
  assert.equal(new Set(many).size, 4);
  for (const p of many) {
    assert.match(p, /hash map works/);
  }
});

test("decode bench types only include prose and json (prose default)", () => {
  assert.deepEqual(DECODE_BENCH_TYPES, ["prose", "json"]);
  assert.equal(DECODE_BENCH_DEFAULT_TYPE, "prose");
  assert.equal(normalizeDecodeBenchType(undefined), "prose");
  assert.equal(normalizeDecodeBenchType("nope"), "prose");
  assert.equal(normalizeDecodeBenchType("structured"), "prose");
  assert.equal(normalizeDecodeBenchType("code"), "prose");
  assert.equal(decodeBenchPromptForType("prose"), DECODE_PROSE_PROMPT);
  assert.match(DECODE_PROSE_PROMPT, /hash map works/);
  assert.equal(decodeBenchPromptForType("json"), DECODE_JSON_PROMPT);
  assert.equal(DECODE_JSON_PROMPT, STRUCTURAL_PROMPTS[0]);

  const prose = pickDecodeBenchPrompts(1, "prose");
  assert.equal(prose[0], DECODE_PROSE_PROMPT);
});

test("decode requests keep the same task as concurrency increases", () => {
  for (const type of ["prose", "json"]) {
    const firstFour = pickDecodeBenchPrompts(4, type);
    for (const count of [5, 6, 8, 10, 12, 16, 24, 32]) {
      assert.deepEqual(pickDecodeBenchPrompts(count, type).slice(0, 4), firstFour,
        `${type}: adding streams must not change existing requests`);
    }
  }
});

test("decode request labels do not divide the task into parts", () => {
  for (const prompt of pickDecodeBenchPrompts(4, "prose")) {
    assert.doesNotMatch(prompt, /\(stream\s+\d+\/\d+\)/);
  }
});

test("concurrent structural streams are unique until the catalog wraps", () => {
  const n = STRUCTURAL_PROMPTS.length;
  assert.equal(n, 18);
  const uniq = new Set(STRUCTURAL_PROMPTS);
  assert.equal(uniq.size, n, "catalog entries must be distinct");

  const at16 = pickShowcasePrompts("structural", 16);
  assert.equal(new Set(at16).size, 16);

  const at24 = pickShowcasePrompts("structural", 24);
  assert.equal(at24.length, 24);
  assert.equal(new Set(at24).size, n);
  assert.equal(at24[0], at24[n]);
});

test("import path from collectors resolves src/shared (Docker + Node)", async () => {
  const mod = await import("../DecodeBench.js");
  assert.equal(mod.DECODE_BENCH_DEFAULTS.defaultMaxTokens, 400);
});
