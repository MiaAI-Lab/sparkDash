import { describe, expect, it } from "vitest";
import { addDeviceLabel, deviceKindNoun, editDeviceTitle, energySparks, unitTypeOf, unitTypePatch } from "./deviceKind";

describe("deviceKind labels", () => {
  it("names a Spark", () => {
    expect(deviceKindNoun("spark")).toBe("Spark");
    expect(addDeviceLabel("spark")).toBe("Add Spark");
    expect(editDeviceTitle("spark")).toBe("Edit Spark");
  });
  it("names a GPU host", () => {
    expect(deviceKindNoun("host")).toBe("GPU Host");
    expect(addDeviceLabel("host")).toBe("Add GPU Host");
    expect(editDeviceTitle("host")).toBe("Edit GPU Host");
  });
  it("names an AMD APU GPU host", () => {
    expect(deviceKindNoun("apu")).toBe("AMD APU");
    expect(addDeviceLabel("apu")).toBe("Add AMD APU");
    expect(editDeviceTitle("apu")).toBe("Edit AMD APU");
  });
  it("names a NAS", () => {
    expect(deviceKindNoun("nas")).toBe("NAS");
    expect(addDeviceLabel("nas")).toBe("Add NAS");
    expect(editDeviceTitle("nas")).toBe("Edit NAS");
  });
  it("treats an unset kind as a Spark", () => {
    expect(addDeviceLabel(undefined)).toBe("Add Spark");
  });
});

describe("unit type", () => {
  it("reads the type from kind and platform", () => {
    expect(unitTypeOf({})).toBe("spark");
    expect(unitTypeOf({ kind: "host" })).toBe("host");
    expect(unitTypeOf({ kind: "apu" })).toBe("apu");
    expect(unitTypeOf({ kind: "host", platform: "windows" })).toBe("windows");
    expect(unitTypeOf({ kind: "nas" })).toBe("nas");
  });

  it("a Windows PC is a remote GPU host", () => {
    expect(unitTypePatch("windows", {})).toEqual({ kind: "host", platform: "windows", isLocal: false });
  });

  it("switching back to Spark or Linux host clears the Windows platform and keeps macOS", () => {
    expect(unitTypePatch("spark", { platform: "windows" })).toEqual({ kind: "spark", platform: "linux" });
    expect(unitTypePatch("host", { platform: "windows" })).toEqual({ kind: "host", platform: "linux" });
    expect(unitTypePatch("host", { platform: "darwin" })).toEqual({ kind: "host", platform: "darwin" });
  });

  it("an AMD APU unit is a Linux GPU host using unified memory", () => {
    expect(unitTypePatch("apu", { platform: "windows" })).toEqual({ kind: "apu", platform: "linux" });
    const converted = { kind: "host" as const, platform: "windows" as const, ...unitTypePatch("apu", { platform: "windows" as const }) };
    expect(unitTypeOf(converted)).toBe("apu");
  });
});

it("switches Windows to a remote Mac and normalizes inconsistent legacy Mac types", () => {
  const windows = { kind: "host" as const, platform: "windows" as const };
  const converted = { ...windows, ...unitTypePatch("mac", windows) };
  expect(converted.platform).toBe("darwin");
  expect(converted.isLocal).toBe(false);
  expect(unitTypeOf(converted)).toBe("mac");
  expect(unitTypeOf({ kind: "mac", platform: "windows" })).toBe("mac");
});

it("switching to NAS makes the unit a remote Linux box with LLM monitoring off", () => {
  expect(unitTypePatch("nas", { platform: "windows" })).toEqual({
    kind: "nas",
    platform: "linux",
    isLocal: false,
    llmMonitoring: false,
  });
  const converted = { kind: "host" as const, platform: "darwin" as const, ...unitTypePatch("nas", { platform: "darwin" as const }) };
  expect(unitTypeOf(converted)).toBe("nas");
});

it("switching to NAS and back restores the original kind's LLM monitoring default", () => {
  const spark = { kind: "spark" as const, platform: "linux" as const, llmMonitoring: undefined };
  const nas = { ...spark, ...unitTypePatch("nas", spark) };
  expect(nas.llmMonitoring).toBe(false);
  const back = { ...nas, ...unitTypePatch("spark", nas) };
  expect(back.kind).toBe("spark");
  expect(back.llmMonitoring).toBeUndefined();
});

it("leaves NAS units out of the fleet energy nodes", () => {
  const units = [{ id: "s", kind: "spark" as const }, { id: "n", kind: "nas" as const }, { id: "m", kind: "mac" as const }];
  expect(energySparks(units).map((u) => u.id)).toEqual(["s", "m"]);
});
