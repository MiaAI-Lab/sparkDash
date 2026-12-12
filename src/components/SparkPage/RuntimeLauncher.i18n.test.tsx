import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { RuntimeControlTarget, RuntimeControlView } from "../../api/types";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import { RuntimeLauncher } from "./RuntimeLauncher";

const target: RuntimeControlTarget = {
  name: "splash-35b",
  label: "Splash 35B",
  group: "splash",
  groupLabel: "Splash",
  models: [{ id: "incoai/Qwen3.6-35B-A3B-Splash", label: "Qwen3.6-35B-A3B" }],
  startable: true,
  stoppable: true,
};

it("retranslates the Mac runtime launcher and completed transition without another action", async () => {
  await setLocale("en");
  const start = vi.fn();
  const load = async (): Promise<RuntimeControlView> => ({
    state: "ready",
    reason: null,
    targets: [target],
    serving: [{ name: "splash-35b", label: "Splash 35B", role: "server", pid: 42, command: "python", port: 8100, model: target.models[0].id, state: "serving", detectedBy: "inventory" }],
    operation: { id: "completed-start", state: "complete", action: "start", runtime: target.name, model: target.models[0].id, ok: true, output: "raw agent output" },
  });
  const { container } = render(<RuntimeLauncher sparkId="macbook" load={load} start={start} />);
  await flush();
  expect(container.textContent).toContain("Models");
  expect(container.textContent).toContain("The selected profile is serving.");
  expect(container.textContent).toContain("raw agent output");

  await act(async () => { await setLocale("zh-CN"); });
  expect(container.textContent).toContain("模型");
  expect(container.textContent).toContain("所选配置方案正在服务。");
  expect(container.textContent).toContain("raw agent output");
  expect(start).not.toHaveBeenCalled();
});

it("retranslates a built-in unknown action outcome while retaining the action lock", async () => {
  await setLocale("en");
  const start = vi.fn(async (): Promise<RuntimeControlView> => ({ state: "ready", reason: null, targets: [target], serving: [] }));
  const load = async (): Promise<RuntimeControlView> => ({ state: "ready", reason: null, targets: [target], serving: [] });
  const { container } = render(<RuntimeLauncher sparkId="macbook" load={load} start={start} />);
  await flush();
  await act(async () => { container.querySelector<HTMLButtonElement>('[data-action="launch"]')!.click(); });
  expect(container.querySelector('[data-testid="runtime-launcher-error"]')?.textContent).toContain("The agent returned no operation result.");
  expect(container.querySelector<HTMLButtonElement>('[data-action="launch"]')?.disabled).toBe(true);

  await act(async () => { await setLocale("zh-CN"); });
  expect(container.querySelector('[data-testid="runtime-launcher-error"]')?.textContent).toContain("代理未返回操作结果。");
  expect(start).toHaveBeenCalledTimes(1);
});

afterEach(async () => { await act(() => setLocale("en")); });
