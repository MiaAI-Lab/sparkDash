import { describe, expect, it } from "vitest";
import { backendLabel } from "./llmBackends.js";

describe("backendLabel", () => {
  it("names the Locals engine instead of echoing its id", () => {
    expect(backendLabel("locals")).toBe("Locals");
  });

  it("names the Splash engine instead of echoing its id", () => {
    expect(backendLabel("splash")).toBe("Splash");
  });

  it("names the ignis engine", () => {
    expect(backendLabel("ignis")).toBe("ignis");
  });

  it("names the infernix engine", () => {
    expect(backendLabel("infernix")).toBe("infernix");
  });

  it("names the Tessera engine", () => {
    expect(backendLabel("tessera")).toBe("Tessera");
  });

  it("names the DGPP engine", () => {
    expect(backendLabel("dgpp")).toBe("DGPP");
  });
});
