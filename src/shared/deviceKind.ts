import type { SparkConfig, SparkSnapshot } from "../api/types";

/** Short noun for a unit kind, matching the "Spark/GPU Host" wording used elsewhere. */
export function deviceKindNoun(kind: SparkConfig["kind"]): "Spark" | "GPU Host" | "AMD APU" | "Mac" | "NAS" {
  return kind === "host" ? "GPU Host" : kind === "apu" ? "AMD APU" : kind === "mac" ? "Mac" : kind === "nas" ? "NAS" : "Spark";
}

/** The choices in the Unit type select. */
export type UnitType = "spark" | "host" | "apu" | "mac" | "windows" | "nas";

export const UNIT_TYPE_OPTIONS: { value: UnitType; label: string }[] = [
  { value: "spark", label: "NVIDIA DGX Spark" },
  { value: "host", label: "Dedicated GPU host (Linux, nvidia-smi, not a Spark)" },
  { value: "apu", label: "AMD APU (GPU host, unified memory, not a Spark)" },
  { value: "mac", label: "Apple Silicon Mac (macOS over SSH, or via the Mac node agent)" },
  { value: "windows", label: "Windows PC (NVIDIA GPU or AMD Strix Halo)" },
  { value: "nas", label: "NAS (Linux — Synology DSM, UGOS Pro, generic; read-only, no GPU)" },
];

export function unitTypeOf(config: Pick<SparkConfig, "kind" | "platform">): UnitType {
  if (config.kind === "mac") return "mac";
  if (config.kind === "nas") return "nas";
  if (config.kind === "apu") return "apu";
  if (config.platform === "windows") return "windows";
  return config.kind === "host" ? "host" : "spark";
}

/** Config fields to set when the Unit type select changes. */
export function unitTypePatch(
  type: UnitType,
  current: Partial<Pick<SparkConfig, "platform" | "kind">>,
): Partial<SparkConfig> {
  // A NAS is a GPU-less Linux unit, read over SSH like a host but with the GPU domain skipped.
  if (type === "nas") return { kind: "nas", platform: "linux", isLocal: false, llmMonitoring: false };
  // Leaving NAS drops its LLM-off default, so the new kind's own default applies again.
  const leaveNas: Partial<SparkConfig> = current.kind === "nas" ? { llmMonitoring: undefined } : {};
  if (type === "windows") return { kind: "host", platform: "windows", isLocal: false, ...leaveNas };
  // AMD APU GPU hosts share Spark's unified-memory monitoring pipeline on Linux.
  if (type === "apu") return { kind: "apu", platform: "linux", ...leaveNas };
  // Mac units are read by the macOS collectors and the optional Mac node agent; always remote.
  if (type === "mac") return { kind: "mac", platform: "darwin", isLocal: false, ...leaveNas };
  // Keep a macOS platform set through the API; everything else is plain Linux.
  const platform = current.platform === "darwin" ? "darwin" : "linux";
  return { kind: type, platform, ...leaveNas };
}

/** Label for the final "add" button in the Add dialog. */
export function addDeviceLabel(kind: SparkConfig["kind"]): string {
  return `Add ${deviceKindNoun(kind)}`;
}

/** Title for the Edit dialog. */
export function editDeviceTitle(kind: SparkConfig["kind"]): string {
  return `Edit ${deviceKindNoun(kind)}`;
}

/** Units that count toward fleet energy (matches the server's energySparkIds): a NAS has no measured power. */
export function energySparks<T extends Pick<SparkSnapshot, "kind">>(sparks: readonly T[]): T[] {
  return sparks.filter((s) => s.kind !== "nas");
}
