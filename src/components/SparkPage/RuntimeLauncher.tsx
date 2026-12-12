import { useEffect, useMemo, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { MacRuntime, RuntimeControlTarget, RuntimeControlView } from "../../api/types";
import { fetchRuntimeControl, startMacRuntime, stopMacRuntime } from "../../api/client";
import { Panel } from "../ui/Panel";
import { ModelOutput } from "../ui/ModelOutput";
import { BotIcon } from "../ui/icons";

/**
 * Mac node launcher. The button is absent unless control is actually ready,
 * and it is never styled as success: green is reserved for a probe that says
 * something is serving. Mounting this tile does not start a runtime.
 */

const fieldClass =
  "w-full rounded border border-border bg-surface-elevated px-2 py-1 text-[12px] text-text outline-none focus:border-accent";

const NORMAL_POLL_MS = 5000;
const BUSY_POLL_MS = 2000;
type RuntimeOperation = NonNullable<RuntimeControlView["operation"]>;

type ControlAction = "start" | "stop";
type ActionNotice =
  | "selectedProfileServing"
  | "startUnconfirmed"
  | "startStatusUnavailable"
  | "stopStillServing"
  | "stopNoLongerServing"
  | "stopStatusUnavailable"
  | "operationCompleted";
type BuiltinActionError =
  | "idleNoRecord"
  | "idleNoResult"
  | "operationFailed"
  | "controlRefused"
  | "controlNotConfirmed"
  | "lostResponse"
  | "noOperationResult";
type ActionError =
  | { kind: "raw"; text: string }
  | { kind: "builtin"; key: BuiltinActionError; profile?: string; reason?: string; reasonKey?: "requestFailed" | "actionFailed" };
type ActionAttempt = {
  action: ControlAction;
  model?: string;
  target: RuntimeControlTarget;
  baselineOperationId?: string;
  transportFailed: boolean;
};

type Load = (sparkId: string) => Promise<RuntimeControlView>;
type Act = (sparkId: string, runtime: string, model?: string) => Promise<RuntimeControlView>;

function actionNoticeText(t: TFunction<"hardware">, notice: ActionNotice): string {
  switch (notice) {
    case "selectedProfileServing": return t("macRuntime.selectedProfileServing");
    case "startUnconfirmed": return t("macRuntime.startUnconfirmed");
    case "startStatusUnavailable": return t("macRuntime.startStatusUnavailable");
    case "stopStillServing": return t("macRuntime.stopStillServing");
    case "stopNoLongerServing": return t("macRuntime.stopNoLongerServing");
    case "stopStatusUnavailable": return t("macRuntime.stopStatusUnavailable");
    case "operationCompleted": return t("macRuntime.operationCompleted");
  }
}

function fallbackReasonText(t: TFunction<"hardware">, key: "requestFailed" | "actionFailed"): string {
  return key === "requestFailed" ? t("macRuntime.requestFailed") : t("macRuntime.actionFailed");
}

function actionErrorText(t: TFunction<"hardware">, error: ActionError): string {
  if (error.kind === "raw") return error.text;
  switch (error.key) {
    case "idleNoRecord": return t("macRuntime.idleNoRecord", { profile: error.profile });
    case "idleNoResult": return t("macRuntime.idleNoResult", { profile: error.profile });
    case "operationFailed": return t("macRuntime.operationFailed");
    case "controlRefused": return t("macRuntime.controlRefused");
    case "controlNotConfirmed": return t("macRuntime.controlNotConfirmed");
    case "lostResponse": return t("macRuntime.lostResponse", { reason: error.reason ?? fallbackReasonText(t, error.reasonKey ?? "requestFailed") });
    case "noOperationResult": return t("macRuntime.noOperationResult");
  }
}

function rawOrBuiltin(text: string | null | undefined, key: BuiltinActionError): ActionError {
  return text ? { kind: "raw", text } : { kind: "builtin", key };
}

function servingText(t: TFunction<"hardware">, serving: MacRuntime[] | null | undefined): string {
  if (!Array.isArray(serving)) return t("macRuntime.servingUnavailable");
  if (serving.length === 0) return t("macRuntime.nothingServing");
  return serving
    .map((runtime) => {
      const name = runtime.model || runtime.label || runtime.name;
      const where = runtime.port ? `:${runtime.port}` : runtime.state;
      return `${name} (${where})`;
    })
    .join("; ");
}

function groupsOf(targets: RuntimeControlTarget[]): { id: string; label: string }[] {
  const seen = new Map<string, string>();
  for (const target of targets) {
    if (!seen.has(target.group)) seen.set(target.group, target.groupLabel || target.group);
  }
  return [...seen.entries()].map(([id, label]) => ({ id, label }));
}

function normalizeModelPath(value: string | null | undefined): string | null {
  const model = value?.trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/$/, "");
  return model || null;
}

function modelMatches(observed: string | null | undefined, expected: string | null | undefined): boolean {
  const actual = normalizeModelPath(observed);
  const wanted = normalizeModelPath(expected);
  if (!actual || !wanted) return false;
  return actual === wanted || actual.endsWith(`/${wanted}`) || actual.includes(`/${wanted}/`);
}

function isMux(runtime: MacRuntime): boolean {
  return /(?:^|[-_/])mux(?:$|[-_/])/i.test(runtime.name)
    || /(?:^|[-_/])mux(?:$|[-_/])/i.test(runtime.script || "");
}

function isActiveModelRuntime(runtime: MacRuntime): boolean {
  return runtime.role === "server"
    && (runtime.state === "serving" || runtime.state === "listening")
    && !isMux(runtime);
}

function runtimeInGroup(
  runtime: MacRuntime,
  group: string,
  targets: RuntimeControlTarget[],
): boolean {
  return runtimeNameInGroup(runtime.name, group, targets);
}

function runtimeNameInGroup(
  runtimeName: string,
  group: string,
  targets: RuntimeControlTarget[],
): boolean {
  const configuredRuntime = targets.find((target) => target.name === runtimeName);
  if (configuredRuntime) return configuredRuntime.group === group;
  return runtimeName === group || runtimeName.startsWith(`${group}-`);
}

function operationAction(action: string | undefined): ControlAction | null {
  const normalized = action?.toLowerCase();
  if (normalized === "start" || normalized === "launch") return "start";
  if (normalized === "stop") return "stop";
  return null;
}

function operationMatchesAttempt(
  operation: RuntimeOperation,
  attempt: ActionAttempt,
  targets: RuntimeControlTarget[],
): boolean {
  if (operation.id === attempt.baselineOperationId) return false;
  // Operation identity fields are optional; a new id resolves the single pending local action.
  const action = operationAction(operation.action);
  if (action && action !== attempt.action) return false;
  if (operation.runtime && !runtimeNameInGroup(operation.runtime, attempt.target.group, targets)) return false;
  if (operation.model && attempt.model && !modelMatches(operation.model, attempt.model)) return false;
  if (operation.model && !attempt.model && !attempt.target.models.some((model) => modelMatches(operation.model, model.id))) {
    return false;
  }
  return true;
}

function targetForOperation(
  operation: RuntimeOperation,
  targets: RuntimeControlTarget[],
  attempt: ActionAttempt | null,
): RuntimeControlTarget | null {
  if (attempt && operationMatchesAttempt(operation, attempt, targets)) return attempt.target;
  if (!operation.runtime && !operation.model) return null;
  return targets.find((target) =>
    (!operation.runtime || runtimeNameInGroup(operation.runtime, target.group, targets))
    && (!operation.model || target.models.some((model) => modelMatches(operation.model, model.id)))) ?? null;
}

function runtimeMatchesProfile(
  runtime: MacRuntime,
  target: RuntimeControlTarget,
  modelId: string | undefined,
  targets: RuntimeControlTarget[],
): boolean {
  return isActiveModelRuntime(runtime)
    && runtimeInGroup(runtime, target.group, targets)
    && modelMatches(runtime.model, modelId);
}

function targetForServing(
  targets: RuntimeControlTarget[],
  serving: MacRuntime[] | null | undefined,
): RuntimeControlTarget | null {
  if (!Array.isArray(serving)) return null;
  return targets.find((target) => {
    const modelId = target.models[0]?.id;
    return serving.some((runtime) => runtimeMatchesProfile(runtime, target, modelId, targets));
  }) ?? null;
}

interface RuntimeLauncherProps {
  sparkId: string;
  metricsRuntimes?: MacRuntime[] | null;
  agentOnline?: boolean | null;
  className?: string;
  load?: Load;
  start?: Act;
  stop?: (sparkId: string, runtime: string) => Promise<RuntimeControlView>;
}

export function RuntimeLauncher(props: RuntimeLauncherProps) {
  return <RuntimeLauncherForNode key={props.sparkId} {...props} />;
}

function RuntimeLauncherForNode({
  sparkId,
  metricsRuntimes,
  agentOnline,
  className,
  load = fetchRuntimeControl,
  start = startMacRuntime,
  stop = stopMacRuntime,
}: RuntimeLauncherProps) {
  const { t } = useTranslation("hardware");
  const [status, setStatus] = useState<RuntimeControlView | null>(null);
  const [group, setGroup] = useState<string>("");
  const [targetName, setTargetName] = useState<string>("");
  const [modelId, setModelId] = useState<string>("");
  const [picked, setPicked] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [unresolvedAction, setUnresolvedAction] = useState<ActionAttempt | null>(null);
  const [actionError, setActionError] = useState<ActionError | null>(null);
  const [actionOutput, setActionOutput] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const actionLock = useRef(false);
  const activeActionRef = useRef<ActionAttempt | null>(null);
  const consumedOperationRef = useRef<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setStatus(null);
    setPicked(false);
    setGroup("");
    setTargetName("");
    setModelId("");
    activeActionRef.current = null;
    setUnresolvedAction(null);
    setActionError(null);
    setActionOutput(null);
    setActionNotice(null);
    load(sparkId).then((next) => {
      if (!cancelled) setStatus(next);
    }).catch((err: unknown) => {
      if (cancelled) return;
      const reason = err instanceof Error ? err.message : t("macRuntime.requestFailed");
      setStatus({ state: "unavailable", reason, serving: null, targets: [], error: reason });
    });
    return () => {
      cancelled = true;
    };
  }, [sparkId, load]);

  const remoteBusy = Boolean(status?.busy || status?.operation?.state === "running");
  const effectiveBusy = submitting || remoteBusy || unresolvedAction !== null;
  const hasStatus = status !== null;
  const pendingBaseline = effectiveBusy && activeActionRef.current != null
    && status?.operation?.id === activeActionRef.current.baselineOperationId;

  useEffect(() => {
    if (submitting || !hasStatus) return;
    let cancelled = false;
    let pending = false;
    const refresh = async () => {
      if (pending) return;
      pending = true;
      try {
        const next = await load(sparkId);
        if (!cancelled) {
          if (!next.transportError) setStatus(next);
          const attempt = activeActionRef.current;
          if (
            attempt
            && !next.transportError
            && next.state === "ready"
            && !next.busy
            && next.operation?.state !== "running"
          ) {
            const matchingCompletion = next.operation?.state === "complete"
              && operationMatchesAttempt(next.operation, attempt, next.targets);
            if (!matchingCompletion) {
              activeActionRef.current = null;
              setUnresolvedAction(null);
              setActionOutput(null);
              setActionNotice(null);
              setActionError({
                kind: "builtin",
                key: attempt.transportFailed ? "idleNoRecord" : "idleNoResult",
                profile: attempt.target.label,
              });
            }
          }
        }
      } catch {
        // Keep the last authoritative view and any pending lock until a fresh GET resolves it.
      } finally { pending = false; }
    };
    const delay = remoteBusy || unresolvedAction ? BUSY_POLL_MS : NORMAL_POLL_MS;
    const timer = window.setInterval(() => void refresh(), delay);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [sparkId, load, submitting, hasStatus, remoteBusy, unresolvedAction]);

  const targets = status?.targets ?? [];
  const groups = useMemo(() => groupsOf(targets), [targets]);
  const groupTargets = targets.filter((target) => target.group === (group || groups[0]?.id));
  const selected = groupTargets.find((target) => target.name === targetName) ?? groupTargets[0] ?? null;
  const models = selected?.models ?? [];
  const selectedModel = models.find((model) => model.id === modelId) ?? models[0] ?? null;

  // A control response is a fresh process probe. It takes precedence over the
  // metrics snapshot, which can lag a start or stop by a full polling cycle.
  // An offline agent or a snapshot that explicitly says it could not read the
  // runtimes is newer knowledge that nothing was proven, so neither is ever
  // answered with a stale serving list.
  const serving = agentOnline === false || metricsRuntimes === null
    ? null
    : status
      ? status.serving
      : metricsRuntimes !== undefined
        ? metricsRuntimes
        : null;

  useEffect(() => {
    if (picked || targets.length === 0) return;
    const match = targetForServing(targets, serving);
    const next = match ?? targets[0];
    setGroup(next.group);
    setTargetName(next.name);
    setModelId(next.models[0]?.id ?? "");
  }, [picked, serving, targets]);

  const selectedModelServing = Boolean(
    selected
    && selectedModel
    && Array.isArray(serving)
    && serving.some((runtime) => runtimeMatchesProfile(runtime, selected, selectedModel.id, targets)),
  );
  const otherModelServing = Boolean(
    Array.isArray(serving)
    && serving.some((runtime) => isActiveModelRuntime(runtime) && !(
      selected
      && selectedModel
      && runtimeMatchesProfile(runtime, selected, selectedModel.id, targets)
    )),
  );
  const ready = status?.state === "ready" && !effectiveBusy;
  const canLaunch = Boolean(selected?.startable && Array.isArray(serving) && !selectedModelServing);
  const canStop = Boolean(selected?.stoppable && selectedModelServing);
  const actionType = selectedModelServing ? "stop" : otherModelServing ? "switch" : "launch";
  const showAction = status?.state === "ready" && (canLaunch || canStop || effectiveBusy);

  useEffect(() => {
    const operation = status?.operation;
    if (!operation || operation.state !== "complete" || status?.busy) return;

    const signature = `${operation.id}:${operation.state}`;
    const attempt = activeActionRef.current;
    if (attempt && operation.id === attempt.baselineOperationId) return;
    if (attempt && !operationMatchesAttempt(operation, attempt, targets)) return;

    const target = targetForOperation(operation, targets, attempt);
    const expectedModel = operation.model ?? attempt?.model ?? target?.models[0]?.id;
    const operationActionName = operationAction(operation.action) ?? attempt?.action ?? null;
    const confirmedServing = Boolean(
      target
      && expectedModel
      && Array.isArray(status.serving)
      && status.serving.some((runtime) =>
        runtime.state === "serving" && runtimeMatchesProfile(runtime, target, expectedModel, targets)),
    );

    if (consumedOperationRef.current === signature) {
      if (operation.ok === true && operationActionName === "start" && confirmedServing) {
        setActionError((current) => current?.kind === "builtin" && current.key === "lostResponse" ? null : current);
        setActionNotice((current) => current === "startUnconfirmed" ? "selectedProfileServing" : current);
      }
      return;
    }
    consumedOperationRef.current = signature;
    setActionOutput(operation.output?.trim() || null);

    if (operation.ok !== true) {
      setActionError(rawOrBuiltin(operation.error || status.error, "operationFailed"));
      setActionNotice(null);
    } else if (operationActionName === "start") {
      if (confirmedServing) {
        setActionError(null);
        setActionNotice("selectedProfileServing");
      } else {
        setActionNotice(Array.isArray(status.serving)
          ? "startUnconfirmed"
          : "startStatusUnavailable");
      }
    } else if (operationActionName === "stop" && target && expectedModel) {
      const stillServing = Array.isArray(status.serving) && status.serving.some((runtime) =>
        runtimeMatchesProfile(runtime, target, expectedModel, targets));
      if (stillServing) {
        setActionNotice("stopStillServing");
      } else if (Array.isArray(status.serving)) {
        setActionError((current) => current?.kind === "builtin" && current.key === "lostResponse" ? null : current);
        setActionNotice("stopNoLongerServing");
      } else {
        setActionNotice("stopStatusUnavailable");
      }
    } else {
      setActionNotice("operationCompleted");
    }

    if (attempt && operationMatchesAttempt(operation, attempt, targets)) {
      activeActionRef.current = null;
      setUnresolvedAction(null);
    }
  }, [status?.operation?.id, status?.operation?.state, status?.busy, status?.serving, status?.error, targets, t]);

  // Keep the previous P2 behavior: a success notice disappears if a later
  // authoritative probe no longer reports the selected profile serving.
  useEffect(() => {
    if (actionNotice === "selectedProfileServing" && status?.state === "ready" && !effectiveBusy && !selectedModelServing) {
      setActionNotice(null);
    }
  }, [actionNotice, status?.state, effectiveBusy, selectedModelServing]);

  function showActionResult(result: RuntimeControlView, attempt: ActionAttempt) {
    setActionOutput(result.output?.trim() || null);
    if (result.state === "denied" || result.state === "unavailable") {
      setActionError(rawOrBuiltin(result.reason || result.error, "controlRefused"));
    } else if (result.ok !== true) {
      setActionError(rawOrBuiltin(result.error || result.reason, "controlNotConfirmed"));
    } else if (attempt.action === "stop") {
      if (!Array.isArray(result.serving)) {
        setActionNotice("stopStatusUnavailable");
      } else if (result.serving.some((runtime) => runtimeMatchesProfile(runtime, attempt.target, attempt.model, result.targets))) {
        setActionNotice("stopStillServing");
      } else {
        setActionError(null);
        setActionNotice("stopNoLongerServing");
      }
    } else {
      const confirmed = Boolean(
        attempt.model
        && Array.isArray(result.serving)
        && result.serving.some((runtime) => runtime.state === "serving"
          && runtimeMatchesProfile(runtime, attempt.target, attempt.model, result.targets)),
      );
      setActionError(null);
      setActionNotice(confirmed
        ? "selectedProfileServing"
        : Array.isArray(result.serving)
          ? "startUnconfirmed"
          : "startStatusUnavailable");
    }
  }

  async function onAction() {
    if (!selected || actionLock.current || effectiveBusy) return;
    const stopping = selectedModelServing;
    if (stopping ? !selected.stoppable : !selected.startable || !Array.isArray(serving)) return;
    const attempt: ActionAttempt = {
      action: stopping ? "stop" : "start",
      model: selectedModel?.id,
      target: selected,
      baselineOperationId: status?.operation?.id,
      transportFailed: false,
    };
    actionLock.current = true;
    activeActionRef.current = attempt;
    setPicked(true);
    setSubmitting(true);
    setUnresolvedAction(null);
    setActionError(null);
    setActionOutput(null);
    setActionNotice(null);
    try {
      const result = stopping
        ? await stop(sparkId, selected.name)
        : await start(sparkId, selected.name, selectedModel?.id);
      if (!result.transportError) setStatus(result);
      setActionError(null);
      setActionOutput(null);
      setActionNotice(null);

      if (result.transportError) {
        const unresolved = { ...attempt, transportFailed: true };
        activeActionRef.current = unresolved;
        setUnresolvedAction(unresolved);
        setActionError({ kind: "builtin", key: "lostResponse", reason: result.error || result.reason || undefined, reasonKey: "requestFailed" });
      } else if (result.operation?.state === "complete") {
        // The operation effect consumes the authoritative terminal result once.
      } else if (result.busy || result.operation?.state === "running") {
        // The agent accepted the request. Keep controls locked and poll its status.
      } else if (result.ok === true || result.ok === false || result.state !== "ready") {
        showActionResult(result, attempt);
        activeActionRef.current = null;
      } else {
        setUnresolvedAction(attempt);
        setActionError({ kind: "builtin", key: "noOperationResult" });
      }
    } catch (err) {
      const unresolved = { ...attempt, transportFailed: true };
      activeActionRef.current = unresolved;
      setUnresolvedAction(unresolved);
      setActionError({
        kind: "builtin",
        key: "lostResponse",
        reason: err instanceof Error ? err.message : undefined,
        reasonKey: "actionFailed",
      });
    } finally {
      actionLock.current = false;
      setSubmitting(false);
    }
  }

  const headline = status == null
    ? t("macRuntime.checkingControl")
    : status.state === "denied"
      ? t("macRuntime.permissionDenied", { reason: status.reason || t("macRuntime.agentRefused") })
      : status.state === "unavailable"
        ? t("macRuntime.unavailable", { reason: status.reason || t("macRuntime.controlUnavailable") })
        : null;

  return (
    <Panel title={t("macRuntime.models")} icon={<BotIcon className="h-4 w-4" />} className={`panel-runtime-launcher ${className || ""}`}>
      <div className="flex flex-col gap-2" data-testid="runtime-launcher">
        <p
          className={`text-[12px] ${status?.state === "denied" ? "text-danger" : status?.state === "unavailable" || serving === null ? "text-warning" : "text-text"}`}
          data-testid="runtime-launcher-serving"
        >
          {headline ?? servingText(t, serving)}
        </p>
        {status?.state === "ready" && (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="block text-[11px] text-muted">
              {t("macRuntime.runtime")}
              <select
                className={`${fieldClass} mt-1`}
                value={selected?.group ?? ""}
                disabled={effectiveBusy}
                onChange={(event) => {
                  const nextGroup = event.target.value;
                  const next = targets.find((target) => target.group === nextGroup);
                  setPicked(true);
                  setGroup(nextGroup);
                  setTargetName(next?.name ?? "");
                  setModelId(next?.models[0]?.id ?? "");
                  setActionError(null);
                  setActionOutput(null);
                  setActionNotice(null);
                }}
              >
                {groups.map((item) => (
                  <option key={item.id} value={item.id}>{item.label}</option>
                ))}
              </select>
            </label>
            <label className="block text-[11px] text-muted">
              {t("macRuntime.profile")}
              <select
                className={`${fieldClass} mt-1`}
                value={selected?.name ?? ""}
                disabled={effectiveBusy}
                onChange={(event) => {
                  const next = targets.find((target) => target.name === event.target.value);
                  setPicked(true);
                  setTargetName(next?.name ?? "");
                  setModelId(next?.models[0]?.id ?? "");
                  setActionError(null);
                  setActionOutput(null);
                  setActionNotice(null);
                }}
              >
                {groupTargets.map((target) => (
                  <option key={target.name} value={target.name}>
                    {target.models[0]?.label || target.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )}
        {status?.state === "ready" && selected && (
          <p className="text-[11px] text-muted" data-testid="runtime-launcher-selection">
            {t("macRuntime.profileSelection", { profile: selected.name })}
            {selectedModel?.id ? ` · ${t("macRuntime.modelId", { modelId: selectedModel.id })}` : ""}
          </p>
        )}
        {otherModelServing && actionType === "switch" && (
          <p className="text-[11px] text-muted" data-testid="runtime-launcher-switch-notice">
            {t("macRuntime.switchStopsCurrent")}
          </p>
        )}
        {showAction && (
          <button
            type="button"
            data-action={actionType}
            disabled={!ready || !(canLaunch || canStop)}
            onClick={() => void onAction()}
            className={`self-start rounded-md border bg-surface-elevated px-3 py-1.5 text-[11px] disabled:opacity-50 ${
              actionType === "stop"
                ? "border-danger/40 text-danger hover:bg-danger/10"
                : "border-border text-text hover:bg-surface-hover"
            }`}
          >
            {effectiveBusy ? t("macRuntime.working") : actionType === "stop" ? t("macRuntime.stop") : actionType === "switch" ? t("macRuntime.switch") : t("macRuntime.launch")}
          </button>
        )}
        {effectiveBusy && (
          <p className="text-[11px] text-muted" role="status" data-testid="runtime-launcher-progress">
            {unresolvedAction?.transportFailed
              ? t("macRuntime.responseLostChecking")
              : t("macRuntime.runningAndWaiting")}
          </p>
        )}
        {status?.state === "ready" && !showAction && !effectiveBusy && (
          <p className="text-[11px] text-muted">
            {serving === null
              ? t("macRuntime.notLaunchingBlind")
              : selected?.reason || t("macRuntime.noLaunchCommand")}
          </p>
        )}
        {actionNotice && (
          <p className="text-[12px] text-muted" role="status" data-testid="runtime-launcher-notice">
            {actionNoticeText(t, actionNotice)}
          </p>
        )}
        {actionError && (
          <p className="whitespace-pre-wrap text-[12px] text-danger" data-testid="runtime-launcher-error">
            {actionErrorText(t, actionError)}
          </p>
        )}
        <ModelOutput operationId={pendingBaseline ? undefined : status?.operation?.id}
          output={pendingBaseline ? "" : status?.operation?.output ?? actionOutput ?? ""} running={effectiveBusy} />
      </div>
    </Panel>
  );
}
