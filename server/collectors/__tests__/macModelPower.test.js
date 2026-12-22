import test from "node:test";
import assert from "node:assert/strict";
import { estimateSystemPowerW } from "../macModelPower.js";

// Apple's published idle wall draw, keyed by firmware identifier (hw.model).
// Sources: Mac mini https://support.apple.com/en-us/103253,
// Mac Studio https://support.apple.com/en-us/102027,
// Mac Pro https://support.apple.com/en-us/102839.
const DESKTOP_IDLE_W = {
  // Mac mini
  "Macmini9,1": 6.8, // Mac mini (M1, 2020)
  "Mac14,3": 7, // Mac mini (M2, 2023)
  "Mac14,12": 7, // Mac mini (M2 Pro, 2023)
  "Mac16,10": 4, // Mac mini (M4, 2024)
  "Mac16,11": 5, // Mac mini (M4 Pro, 2024)
  "Mac17,16": 6, // Mac mini (M5 Pro, 2026)
  "Mac18,5": 4, // Mac mini (M6, 2026)
  // Mac Studio
  "Mac13,1": 11, // Mac Studio (M1 Max, 2022)
  "Mac13,2": 13, // Mac Studio (M1 Ultra, 2022)
  "Mac14,13": 9, // Mac Studio (M2 Max, 2023)
  "Mac14,14": 10, // Mac Studio (M2 Ultra, 2023)
  "Mac15,14": 9, // Mac Studio (M3 Ultra, 2025)
  "Mac16,9": 6, // Mac Studio (M4 Max, 2025)
  "Mac17,14": 7, // Mac Studio (M5 Max, 2026)
  "Mac17,15": 9, // Mac Studio (M5 Ultra, 2026)
  // Mac Pro (2023, M2 Ultra)
  "Mac14,8": 49,
};

test("every listed desktop returns its published idle draw at zero package power", () => {
  assert.equal(Object.keys(DESKTOP_IDLE_W).length, 16);
  for (const [model, idleW] of Object.entries(DESKTOP_IDLE_W)) {
    assert.deepEqual(
      estimateSystemPowerW({ model, packageW: 0 }),
      { watts: idleW, source: "apple-idle" },
      `${model} should idle at ${idleW} W`
    );
  }
});

test("a loaded package adds its draw net of the SoC's own idle share", () => {
  // Mac Studio (M5 Max, 2026): 7 W idle + (40 W measured - 2.5 W SoC idle share).
  assert.deepEqual(estimateSystemPowerW({ model: "Mac17,14", packageW: 40 }), {
    watts: 44.5,
    source: "apple-idle",
  });
  // Below the SoC idle share the floor alone remains.
  assert.deepEqual(estimateSystemPowerW({ model: "Mac17,14", packageW: 1 }), {
    watts: 7,
    source: "apple-idle",
  });
  assert.deepEqual(estimateSystemPowerW({ model: "Mac17,14", packageW: 2.5 }), {
    watts: 7,
    source: "apple-idle",
  });
});

test("Mac Pro 2023 uses its own 49 W idle draw, not the Mac Studio's 10 W", () => {
  assert.deepEqual(estimateSystemPowerW({ model: "Mac14,8", packageW: 0 }), {
    watts: 49,
    source: "apple-idle",
  });
  assert.equal(estimateSystemPowerW({ model: "Mac14,14", packageW: 0 }).watts, 10);
});

test("laptops get no floor: they stay on the measured rails", () => {
  for (const model of ["Mac14,9", "Mac14,2", "Mac15,12", "Mac16,6", "MacBookPro21,1", "MacBookAir10,1"]) {
    assert.equal(estimateSystemPowerW({ model, packageW: 40 }), null, `${model} is a laptop`);
  }
});

test("iMacs and unlisted desktops get no floor", () => {
  for (const model of ["iMac21,1", "iMac21,2", "iMac24,1", "Mac99,1"]) {
    assert.equal(estimateSystemPowerW({ model, packageW: 40 }), null, `${model} has no listed idle figure`);
  }
});

test("invalid package readings return null", () => {
  for (const packageW of [null, undefined, NaN, Infinity, "8", -1]) {
    assert.equal(estimateSystemPowerW({ model: "Mac17,14", packageW }), null, `packageW ${String(packageW)}`);
  }
  assert.equal(estimateSystemPowerW({ model: "Mac17,14" }), null, "missing packageW");
});

test("missing or non-string models return null", () => {
  assert.equal(estimateSystemPowerW(), null);
  assert.equal(estimateSystemPowerW({}), null);
  assert.equal(estimateSystemPowerW({ packageW: 40 }), null);
  assert.equal(estimateSystemPowerW({ model: null, packageW: 40 }), null);
  assert.equal(estimateSystemPowerW({ model: 42, packageW: 40 }), null);
  assert.equal(estimateSystemPowerW({ model: ["Mac17,14"], packageW: 40 }), null);
});

test("surrounding whitespace in the model is ignored", () => {
  assert.deepEqual(estimateSystemPowerW({ model: "  Mac17,14 ", packageW: 0 }), {
    watts: 7,
    source: "apple-idle",
  });
});

test("prototype keys are not treated as listed models", () => {
  for (const model of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
    assert.equal(estimateSystemPowerW({ model, packageW: 40 }), null, `${model} is not a model`);
  }
});
