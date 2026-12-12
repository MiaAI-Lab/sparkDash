import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import { setLocale } from "../../i18n";
import { makeSpark } from "../../testing/fixtures";
import { render } from "../../testing/render";
import { SparkHeader } from "../SparkPage/SparkHeader";
import { PlatformBadge } from "./platform";
import { SparkCard } from "../OverviewPage/SparkCard";

beforeEach(async () => { await act(() => setLocale("en")); });
afterEach(async () => { await act(() => setLocale("en")); });

it("localizes the Linux GPU host badge and tooltip", async () => {
  const spark = { ...makeSpark(), kind: "host" as const };
  spark.online = false;
  spark.offlineReason = "no route to host";
  spark.hardware.device = "Linux GPU host";
  spark.hardware.gpuChip = "RTX 4090";
  const { container } = render(<><PlatformBadge spark={spark} /><SparkHeader spark={spark} /></>);
  const badge = container.querySelector("[data-testid=platform-badge]")!;
  expect(badge.textContent).toBe("Host");
  expect(badge.getAttribute("title")).toBe("Linux GPU host");
  await act(() => setLocale("zh-CN"));
  expect(container.querySelector(".sp-header__meta")?.textContent).toContain("Linux GPU 主机 · RTX 4090");
  expect(container.querySelector('.sp-tag-clip[title*="no route to host"]')?.textContent).toBe("主机不可达");
  expect(badge.textContent).toBe("主机");
  expect(badge.getAttribute("title")).toBe("Linux GPU 主机");
});

it("localizes the known GPU throttle tooltip on an overview card", async () => {
  const spark = makeSpark();
  spark.metrics.gpu!.throttle = {
    active: true, reason: "thermal", thermal: true, hwSlowdown: false, powerCap: false,
    detail: "HW thermal slowdown · SW power cap", smClockMHz: 1200, smClockMaxMHz: 3000, smClockPct: 40,
  };
  const { container } = render(<SparkCard spark={spark} temperatureUnit="celsius" />);
  await act(() => setLocale("zh-CN"));
  expect(container.querySelector('[title="硬件热降频 · 软件功耗限制"]')).not.toBeNull();
});
