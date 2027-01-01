import test from "node:test";
import assert from "node:assert/strict";

import { SparkMonitor } from "../SparkMonitor.js";

function modelFor(spark, metrics) {
  const m = new SparkMonitor(spark, {});
  m._metrics = metrics;
  return m._memoryModel();
}

const RAM = { used: 47_000, total: 127_000, percentage: 37 };
const APU_GPU = { vendors: ["amd"], vram: { used: 152, total: 1024, percentage: 15, available: 872 } };
const DISCRETE_GPU = { vendors: ["amd"], vram: { used: 30_000, total: 49_152, percentage: 61, available: 19_152 } };

test("Sparks and Macs are always unified memory", () => {
  assert.equal(modelFor({ kind: "spark", platform: "linux" }, { gpu: DISCRETE_GPU, ram: RAM }), "unified");
  assert.equal(modelFor({ kind: "host", platform: "darwin" }, { gpu: DISCRETE_GPU, ram: RAM }), "unified");
  assert.equal(modelFor({}, { gpu: DISCRETE_GPU, ram: RAM }), "unified");
});

test("an AMD APU unit is always unified memory, like a Spark", () => {
  assert.equal(modelFor({ kind: "apu", platform: "linux" }, { ram: RAM }), "unified");
  assert.equal(modelFor({ kind: "apu", platform: "linux" }, { gpu: DISCRETE_GPU, ram: RAM }), "unified");
});

test("a Linux host with an AMD APU carve-out is unified", () => {
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { gpu: APU_GPU, ram: RAM }), "unified");
  // The same host without a GPU sample falls back to discrete.
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { ram: RAM }), "discrete");
});

test("a Linux host with an integrated AMD pool (vramSource gtt) is unified even when the pool is larger than a quarter of RAM", () => {
  const pool = {
    vendors: ["amd"],
    vram: { used: 28_007, total: 117_700, percentage: 24, available: 89_693 },
    gpus: [{ vendor: "amd", vramSource: "gtt" }],
  };
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { gpu: pool, ram: RAM }), "unified");
});

test("a Linux host whose AMD card owns more than a quarter of RAM stays discrete", () => {
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { gpu: DISCRETE_GPU, ram: RAM }), "discrete");
});

test("a carve-out above a quarter of RAM is not treated as an APU", () => {
  const big = { vendors: ["amd"], vram: { used: 0, total: 40_000, percentage: 0, available: 40_000 } };
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { gpu: big, ram: RAM }), "discrete");
});

test("mixed-vendor hosts are discrete even when one card is AMD", () => {
  const mixed = { ...APU_GPU, vendors: ["nvidia", "amd"] };
  assert.equal(modelFor({ kind: "host", platform: "linux" }, { gpu: mixed, ram: RAM }), "discrete");
});

test("the snapshot stamps the model onto unifiedMemory", () => {
  const m = new SparkMonitor({ id: "apu", kind: "host", platform: "linux" }, {});
  m._metrics = {
    gpu: APU_GPU,
    ram: RAM,
    unifiedMemory: { total: 127_000, gpuUsed: 0, cpuUsed: 47_000, available: 80_000, percentage: 37 },
  };
  assert.equal(m.snapshot().metrics.unifiedMemory.memoryModel, "unified");
});
