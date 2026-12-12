import { act } from "react";
import { afterEach, expect, it } from "vitest";
import type { MacRuntime } from "../../api/types";
import { setLocale } from "../../i18n";
import { render } from "../../testing/render";
import { RuntimesPanel } from "./RuntimeChips";

it("translates known runtime states while preserving an unknown reported state", async () => {
  await setLocale("en");
  const runtimes: MacRuntime[] = [
    { name: "known", label: "Known", role: "server", pid: 1, command: "python", port: 8100, model: "org/model", state: "serving", detectedBy: "inventory" },
    { name: "unknown", label: "Unknown", role: "server", pid: 2, command: "python", port: null, model: null, state: "probe-pending", detectedBy: "listener" },
  ];
  const { container } = render(<RuntimesPanel runtimes={runtimes} />);
  expect(container.textContent).toContain("serving");
  expect(container.textContent).toContain("probe-pending");

  await act(async () => { await setLocale("zh-CN"); });
  expect(container.textContent).toContain("服务中");
  expect(container.textContent).toContain("probe-pending");
  expect(container.querySelector('[title*="进程 1"]')).not.toBeNull();
});

afterEach(async () => { await act(() => setLocale("en")); });
