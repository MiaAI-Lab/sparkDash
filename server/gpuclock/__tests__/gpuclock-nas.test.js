import { test } from "node:test";
import { strict as assert } from "node:assert";
import { gpuClockUnsupportedReason } from "../GpuClockManager.js";

test("GPU clock caps are refused for a NAS", () => {
  assert.match(gpuClockUnsupportedReason({ kind: "nas", platform: "linux" }), /only supported on Spark units/);
  assert.equal(gpuClockUnsupportedReason({ kind: "spark", platform: "linux" }), null);
});
