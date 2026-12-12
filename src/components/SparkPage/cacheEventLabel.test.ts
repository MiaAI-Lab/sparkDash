import { afterEach, expect, it } from "vitest";
import { i18n, setLocale } from "../../i18n";
import { cacheEventLabel } from "./cacheEventLabel";

const knownEvents = [
  "engine_restart", "counter_reset", "observation_backwards", "telemetry_lost", "telemetry_invalid",
  "histogram_edges_changed", "clock_skew", "collection_gap", "cache_pressure",
];

afterEach(async () => { await setLocale("en"); });

it("localizes every known cache event and preserves unknown diagnostic names", async () => {
  await setLocale("en");
  expect(knownEvents.map((kind) => cacheEventLabel(i18n.t.bind(i18n), kind))).toEqual([
    "engine restart", "counter reset", "observation backwards", "telemetry lost", "telemetry invalid",
    "histogram edges changed", "clock skew", "collection gap", "cache pressure",
  ]);

  await setLocale("zh-CN");
  expect(knownEvents.map((kind) => cacheEventLabel(i18n.t.bind(i18n), kind))).toEqual([
    "引擎重启", "计数器重置", "观测时间倒退", "遥测丢失", "遥测无效",
    "直方图边界已更改", "时钟偏移", "采集间隔缺失", "缓存压力",
  ]);
  expect(cacheEventLabel(i18n.t.bind(i18n), "future_raw_event")).toBe("future raw event");
  expect(cacheEventLabel(i18n.t.bind(i18n), "constructor")).toBe("constructor");
});
