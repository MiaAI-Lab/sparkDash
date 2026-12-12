import type { MacRuntime, MetricGap } from "../../api/types";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Panel } from "./Panel";

/**
 * What is actually serving on this machine, straight from the node agent's
 * data-driven inventory. Names come from the node's inventory file: a runtime
 * nobody catalogued shows up as `other-runtime` with its command basename
 * rather than being folded into a known engine it merely resembles.
 */

const STATE_DOT: Record<string, string> = {
  serving: "bg-success dot-glow-success",
  listening: "bg-warning",
  running: "bg-border",
};

function stateDot(runtime: MacRuntime): string {
  return STATE_DOT[runtime.state] ?? "bg-border";
}

function stateLabel(t: TFunction<"hardware">, state: string): string {
  switch (state) {
    case "serving": return t("macRuntime.state.serving");
    case "listening": return t("macRuntime.state.listening");
    case "running": return t("macRuntime.state.running");
    default: return state;
  }
}

function chipTitle(runtime: MacRuntime, t: TFunction<"hardware">): string {
  const parts = [t("macRuntime.chipProcess", { state: stateLabel(t, runtime.state), pid: runtime.pid })];
  if (runtime.port) parts.push(t("macRuntime.chipPort", { port: runtime.port }));
  if (runtime.model) parts.push(t("macRuntime.chipModel", { model: runtime.model }));
  if (runtime.detectedBy === "listener") {
    parts.push(t("macRuntime.listenerReported"));
  }
  return parts.join(" · ");
}

export function RuntimeChips({ runtimes }: { runtimes: MacRuntime[] }) {
  const { t } = useTranslation("hardware");
  return (
    <div className="flex flex-wrap gap-1.5" data-testid="runtime-chips">
      {runtimes.map((runtime) => {
        const other = runtime.name === "other-runtime";
        return (
          <span
            key={`${runtime.name}-${runtime.pid}-${runtime.port ?? "none"}`}
            title={chipTitle(runtime, t)}
            className={`inline-flex max-w-full items-center gap-1.5 rounded border px-1.5 py-0.5 text-[11px] ${
              other ? "border-border/70 text-muted" : "border-border text-text"
            }`}
          >
            <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${stateDot(runtime)}`} />
            <span className="truncate font-medium">
              {other ? runtime.label : runtime.name}
            </span>
            {runtime.port ? (
              <span className="font-tabular text-[10px] text-muted">:{runtime.port}</span>
            ) : null}
            {runtime.model ? (
              <span className="max-w-[12ch] truncate text-[10px] text-muted">{runtime.model}</span>
            ) : null}
          </span>
        );
      })}
    </div>
  );
}

/**
 * Mac Spark page: the runtime inventory panel. Rendered only when the node
 * reports runtimes at all (agent transport) — an SSH-read Mac has no inventory
 * to show, and "no data" must not look like "nothing serving".
 */
export function RuntimesPanel({
  runtimes,
  unavailable,
  agentOnline,
  className = "",
}: {
  runtimes: MacRuntime[];
  unavailable?: MetricGap[] | null;
  agentOnline?: boolean | null;
  className?: string;
}) {
  const { t } = useTranslation("hardware");
  const agentGap = (unavailable ?? []).find((row) => row.metric === "agent");
  return (
    <Panel title={t("macRuntime.modelRuntimes")} className={`panel-runtimes ${className}`}>
      {agentOnline === false ? (
        <p className="text-[12px] text-warning" title={agentGap?.reason}>
          {t("macRuntime.agentUnreachableInventoryUnknown")}
        </p>
      ) : runtimes.length === 0 ? (
        <p className="text-[12px] text-muted">
          {t("macRuntime.nothingServingNoPort")}
        </p>
      ) : (
        <div className="flex flex-col gap-2.5">
          <RuntimeChips runtimes={runtimes} />
          <ul className="flex flex-col gap-1">
            {runtimes.map((runtime) => (
              <li
                key={`row-${runtime.name}-${runtime.pid}`}
                className="flex items-baseline justify-between gap-3 text-[12px]"
              >
                <span className="min-w-0 truncate text-text">
                  {runtime.model || runtime.label}
                </span>
                <span className="shrink-0 font-tabular text-[11px] text-muted">
                  {runtime.port ? `:${runtime.port}` : t("macRuntime.noPort")} · {stateLabel(t, runtime.state)}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
