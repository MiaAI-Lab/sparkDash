import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "sparkdash-health-memory-"));
process.env.SETTINGS_JSON_PATH = path.join(root, "settings.json");

const { updateSettings, getSettings, loadSettings } = await import("../settings.js");

test("the unified memory warning threshold defaults to 3 GB", () => {
  const s = loadSettings();
  assert.equal(s.healthMemWarnGb, 3);
});

test("a valid unified memory threshold is saved, including 2.5 GB", () => {
  assert.equal(updateSettings({ healthMemWarnGb: 2.5 }).healthMemWarnGb, 2.5);
  const saved = JSON.parse(fs.readFileSync(process.env.SETTINGS_JSON_PATH, "utf-8"));
  assert.equal(saved.healthMemWarnGb, 2.5);
});

test("a save is rejected when the warning does not sit above the 1.5 GB critical threshold", () => {
  updateSettings({ healthMemWarnGb: 2.5 });
  assert.throws(() => updateSettings({ healthMemWarnGb: 1.5 }), /higher than/);
  assert.equal(getSettings().healthMemWarnGb, 2.5);
});

test("a save is rejected for values that are not numbers in range", () => {
  for (const bad of ["low", null, "", NaN, Infinity, true, 1, 65]) {
    assert.throws(() => updateSettings({ healthMemWarnGb: bad }), /healthMemWarnGb/, String(bad));
  }
  assert.equal(getSettings().healthMemWarnGb, 2.5);
});

test("a patch that leaves the threshold alone is never rejected", () => {
  assert.equal(updateSettings({ density: "comfortable" }).healthMemWarnGb, 2.5);
});

test("an unusable settings.json falls back to 3.0", () => {
  fs.writeFileSync(process.env.SETTINGS_JSON_PATH, JSON.stringify({ healthMemWarnGb: 1.5 }));
  const s = loadSettings();
  assert.equal(s.healthMemWarnGb, 3);
});
