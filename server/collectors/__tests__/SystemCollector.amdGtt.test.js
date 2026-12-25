import test from "node:test";
import assert from "node:assert/strict";
import { parseAmdSmiMetrics } from "../SystemCollector.js";

test("parseAmdSmiMetrics combines carveout VRAM and unified GTT pool on AMD APUs (Strix Halo)", () => {
  const sample = {
    gpu_data: [
      {
        gpu: 0,
        usage: { gfx_activity: { value: 92, unit: "%" } },
        temperature: { edge: { value: 78, unit: "C" } },
        power: { socket_power: { value: 60, unit: "W" } },
        mem_usage: {
          total_vram: { value: 512, unit: "MB" },
          used_vram: { value: 304, unit: "MB" },
          free_vram: { value: 208, unit: "MB" },
          total_gtt: { value: 98304, unit: "MB" },
          used_gtt: { value: 62447, unit: "MB" },
          free_gtt: { value: 35857, unit: "MB" },
        },
      },
    ],
  };

  const [dev] = parseAmdSmiMetrics(sample);
  assert.equal(dev.vram.total, 98816);
  assert.equal(dev.vram.used, 62751);
  assert.equal(dev.vram.available, 36065);
  assert.equal(dev.vram.percentage, 64);
});

test("parseAmdSmiMetrics keeps dedicated VRAM untouched on discrete AMD GPUs", () => {
  const sample = {
    gpu_data: [
      {
        gpu: 0,
        mem_usage: {
          total_vram: { value: 24576, unit: "MB" },
          used_vram: { value: 12288, unit: "MB" },
          free_vram: { value: 12288, unit: "MB" },
          total_gtt: { value: 65536, unit: "MB" },
          used_gtt: { value: 1024, unit: "MB" },
          free_gtt: { value: 64512, unit: "MB" },
        },
      },
    ],
  };

  const [dev] = parseAmdSmiMetrics(sample);
  assert.equal(dev.vram.total, 24576);
  assert.equal(dev.vram.used, 12288);
  assert.equal(dev.vram.available, 12288);
  assert.equal(dev.vram.percentage, 50);
});
