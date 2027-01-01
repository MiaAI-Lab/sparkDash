import type { MetricGap, SparkSnapshot } from "../../api/types";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";

/**
 * Platform identity + honest availability for overview cards and panels.
 *
 * sparkDash grew on DGX Sparks, where every tile has a real number. A Mac (or
 * any future non-DGX platform) simply cannot answer some of those questions —
 * GPU power without root, GPU temperature, NVIDIA throttle state — and a zero
 * there reads like "idle and cool" rather than "not measurable on this box".
 * Nodes report their gaps explicitly (`metrics.unavailable`, filled by the Mac
 * node agent) and the UI renders the declared reason instead of a zero.
 */

type PlatformKey = "spark" | "host" | "apu" | "mac" | "nas";

const PLATFORM_CLASSES: Record<PlatformKey, string> = {
  spark: "bg-accent/10 text-accent",
  mac: "bg-warning/15 text-warning",
  host: "bg-border/60 text-muted",
  apu: "bg-accent/10 text-accent",
  nas: "bg-border/60 text-muted",
};

export function platformKey(spark: Pick<SparkSnapshot, "kind"> | null | undefined): PlatformKey {
  return spark?.kind === "mac" || spark?.kind === "host" || spark?.kind === "apu" || spark?.kind === "nas" ? spark.kind : "spark";
}

/** True for any unit that is not a DGX Spark — DGX-only tiles must not read 0. */
export function isNonDgxPlatform(spark: Pick<SparkSnapshot, "kind"> | null | undefined): boolean {
  return platformKey(spark) !== "spark";
}

/**
 * Platform badge. Distinct from the cluster-role badge (Head/Worker/Standalone):
 * this one says what the machine is, so a Mac in a fleet of Sparks is never
 * mistaken for one.
 */
export function PlatformBadge({
  spark,
  className = "",
}: {
  spark: Pick<SparkSnapshot, "kind">;
  className?: string;
}) {
  const { t } = useTranslation("hardware");
  const key = platformKey(spark);
  const [label, title] = {
    spark: [t("platform.spark.label"), t("platform.spark.title")],
    mac: [t("platform.mac.label"), t("platform.mac.title")],
    host: [t("platform.host.label"), t("platform.host.title")],
    apu: [t("platform.apu.label"), t("platform.apu.title")],
    nas: [t("platform.nas.label"), t("platform.nas.title")],
  }[key];
  return (
    <span
      data-testid="platform-badge"
      title={title}
      className={`shrink-0 rounded border border-border/60 px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${PLATFORM_CLASSES[key]} ${className}`}
    >
      {label}
    </span>
  );
}

/** Translate only the collector's stable throttle-detail fragments; preserve any other diagnostic verbatim. */
export function useThrottleDetail(detail: string | null | undefined): string | undefined {
  const { t: tr } = useTranslation("spark");
  return throttleDetailText(detail, tr);
}

export function throttleDetailText(detail: string | null | undefined, tr: TFunction<"spark">): string | undefined {
  if (!detail) return undefined;
  return detail.split(" · ").map((part) => {
    switch (part) {
      case "Clocks not limited": return tr("gpu.throttleDetail.clocksNotLimited");
      case "HW thermal slowdown": return tr("gpu.throttleDetail.hardwareThermalSlowdown");
      case "SW thermal slowdown": return tr("gpu.throttleDetail.softwareThermalSlowdown");
      case "SW power cap": return tr("gpu.throttleDetail.softwarePowerCap");
      case "HW slowdown": return tr("gpu.throttleDetail.hardwareSlowdown");
    }
    const locked = /^Clock locked ≤ (\d+) MHz$/.exec(part);
    return locked ? tr("gpu.clockLocked", { mhz: locked[1] }) : part;
  }).join(" · ");
}

/** The declared gap for a metric on this node, from the collector or the agent. */
export function gapFor(
  spark: Pick<SparkSnapshot, "metrics"> | null | undefined,
  metric: string
): MetricGap | null {
  // An empty domain list is authoritative: a later recovered reading must not
  // inherit a gap from the slower runtime-inventory poll.
  const domain = metric.startsWith("cpu.") ? spark?.metrics?.cpu?.unavailable
    : metric.startsWith("gpu.") ? spark?.metrics?.gpu?.unavailable : undefined;
  const rows: MetricGap[] = domain ?? spark?.metrics?.unavailable ?? [];
  return rows.find((row) => row?.metric === metric) ?? null;
}

/**
 * Render a DGX-only reading honestly: the declared "unavailable" text when the
 * node said it cannot measure this, otherwise the caller's formatted value.
 */
export function honestGap(
  gaps: MetricGap[] | null | undefined,
  metric: string,
  value: string,
  { nonDgx = false, nonDgxReason }: { nonDgx?: boolean; nonDgxReason?: string } = {}
): { text: string; title?: string; muted: boolean } {
  const gap = (gaps ?? []).find((row) => row?.metric === metric) ?? null;
  if (gap) return { text: "unavailable", title: gap.reason, muted: true };
  if (nonDgx) {
    return {
      text: "unavailable",
      title: nonDgxReason ?? `${metric} is not reported by this platform`,
      muted: true,
    };
  }
  return { text: value, muted: false };
}

/** Spark-level convenience wrapper over honestGap. */
export function honestValue(
  spark: Pick<SparkSnapshot, "kind" | "metrics"> | null | undefined,
  metric: string,
  value: string,
  { fallbackForNonDgx = false }: { fallbackForNonDgx?: boolean } = {}
): { text: string; title?: string; muted: boolean } {
  const gap = gapFor(spark, metric);
  return honestGap(gap ? [gap] : [], metric, value, {
    nonDgx: fallbackForNonDgx && isNonDgxPlatform(spark),
  });
}
