import { act } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { ActivityEvent } from "../../api/types";
import { setLocale } from "../../i18n";
import { flush, render } from "../../testing/render";
import { ActivityFeed } from "../OverviewPage/ActivityFeed";
import { EventRow } from "./EventRow";
import { fetchEvents } from "../../api/client";
// @ts-expect-error The server evaluator is plain JavaScript.
import { HealthEvaluator } from "../../../server/health/HealthEvaluator.js";
// @ts-expect-error The API descriptor builder is plain JavaScript.
import { eventI18n } from "../../../server/i18n/messages.js";

vi.mock("../../api/client", () => ({ fetchEvents: vi.fn() }));
afterEach(async () => { await act(() => setLocale("en")); });

const name = "node: <GPU>";
function event(type: string, message: string): ActivityEvent {
  return { id: 1, ts: Date.now(), type, severity: "warn", sparkId: "gpu", sparkName: name, message };
}

it("renders the same evaluator alerts, thresholds and persisted events in both feeds without refetching", async () => {
  const evaluator = new HealthEvaluator({ thresholds: () => ({ warnC: 85.5, criticalC: 90.5 }) });
  const readings = [86, 92].map(temperature => {
    const [f] = evaluator.evaluate({ gpu: { temperature } }, "gpu");
    return event(`health.${f.id}`, `${name}: ${f.title} — ${f.detail}`);
  });
  const offline = event("spark.offline", `${name} went offline`);
  const records = [
    ...readings,
    { ...offline, i18n: eventI18n(offline) },
    event("gpu.throttle.cleared", `${name} stopped thermal throttling (84°C)`),
    event("health.cleared", `${name}: GPU temperature is back to normal`),
    event("health.memory", `${name}: Unified memory is running low — 3.0 GB available of 251 GB.`),
    event("health.oom", "Kernel killed a process (out of memory): 2 new since the last check"),
  ].map((e, i) => Object.freeze({ ...e, id: i + 1 }));
  vi.mocked(fetchEvents).mockResolvedValue(records);
  const { container } = render(<>
    <ActivityFeed />
    <ul>{records.map(e => <EventRow key={e.id} event={e} now={e.ts} open fresh={false} onToggle={() => {}} />)}</ul>
  </>);
  await flush();
  const summaries = (selector: string) => Array.from(container.querySelectorAll(selector), el => el.textContent);
  const expected = [
    `${name}：GPU 温度过高，当前 86°C（警告阈值 85.5°C，严重阈值 90.5°C）。`,
    `${name}：GPU 温度接近关机阈值，当前 92°C（警告阈值 85.5°C，严重阈值 90.5°C）。`,
    `${name} 已离线`,
    `${name} 已停止热降频（84°C）`,
    `${name}：GPU 温度已恢复正常`,
    `${name}：统一内存不足，总计 251 GB，可用 3.0 GB。`,
    "自上次检查以来，内核因内存不足终止进程 2 次",
  ];
  await act(() => setLocale("zh-CN"));
  expect(summaries(".activity-feed li > span:last-child")).toEqual(expected);
  expect(summaries(".ac-row__msg")).toEqual(expected);
  expect(container.querySelector(".ac-detail__wide dd")?.textContent).toBe(readings[0].message);
  expect(container.querySelector("gpu")).toBeNull();
  await act(() => setLocale("en"));
  expect(summaries(".activity-feed li > span:last-child")).toEqual(records.map(e => e.message));
  expect(summaries(".ac-row__msg")).toEqual(records.map(e => e.message));
  expect(fetchEvents).toHaveBeenCalledTimes(1);
});

it("preserves model identifiers, script exit codes, scores and unknown diagnostics", async () => {
  const cases = [
    ["llm.stop.requested", "Stopping GLM-5.3-Flash", "正在停止 GLM-5.3-Flash"],
    ["llm.start.requested", "Starting dev: <alpha>", "正在启动 dev: <alpha>"],
    ["llm.start.completed", "DeepSeek: start script finished", "DeepSeek：启动脚本已执行完毕"],
    ["llm.stop.failed", "DeepSeek: stop script failed (exit 1)", "DeepSeek：停止脚本执行失败（退出码 1）"],
    ["llm.start.detached", "Maya: stopped watching start script", "Maya：已停止跟踪启动脚本的输出"],
    ["llm.stop.cancelled", "Strata: stop script cancelled", "Strata：停止脚本已取消"],
    ["llm.attach.requested", "Opening output of Maya", "正在打开 Maya 的输出"],
    ["llm.attach.detached", "Closed output of Maya", "已关闭 Maya 的输出"],
    ["bench.quality.finished", `Quality bench finished on ${name}: 98.5%`, `${name} 的质量基准测试已完成: 98.5%`],
    ["health.cleared", `${name}: Unified memory is back to normal`, `${name}：统一内存已恢复正常`],
    ["health.xid", "NVIDIA Xid error: 1 new since the last check (Xid 79 <raw>)", "自上次检查以来，新增 1 次 NVIDIA Xid 错误 (Xid 79 <raw>)"],
    ["health.cleared", "other: GPU temperature is back to normal"],
    ["health.thermal", `${name}: GPU is running hot — 85°C (warns at 85°C, critical at 90°C). extra`],
    ["health.memory", `${name}: Memory pressure is elevated — macOS reports warning memory pressure.`],
    ["llm.stop.failed", "Maya: start script failed (exit 1)"],
    ["llm.stop.completed", "Strata: stop script finished\nraw output"],
    ["llm.start.requested", "Starting " + "x".repeat(4096)],
    ["custom", "Stopping custom"],
  ];
  await act(() => setLocale("zh-CN"));
  const { container } = render(<ul>{cases.map(([type, raw], i) =>
    <EventRow key={i} event={{ ...event(type, raw), id: i }} now={Date.now()} open={false} fresh={false} onToggle={() => {}} />
  )}</ul>);
  expect(Array.from(container.querySelectorAll(".ac-row__msg"), el => el.textContent))
    .toEqual(cases.map(([, raw, translated]) => translated ?? raw));
  expect(container.querySelector("alpha, raw")).toBeNull();
});
