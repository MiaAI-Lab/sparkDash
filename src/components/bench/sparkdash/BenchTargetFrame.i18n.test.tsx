import { act } from "react";
import { expect, it } from "vitest";
import { setLocale } from "../../../i18n";
import { makeSpark } from "../../../testing/fixtures";
import { render } from "../../../testing/render";
import { BenchTargetFrame } from "./BenchTargetFrame";

it("translates probe failures in place and preserves unrecognized diagnostics", async () => {
  const spark = makeSpark("bench");
  Object.assign(spark.metrics.llm[0], { available: false, error: "LLM server not reachable" });
  const target = () => <BenchTargetFrame spark={spark}>{() => null}</BenchTargetFrame>;
  const { container, root } = render(target());
  const notice = () => container.querySelector(".bp-notice")?.textContent;
  try {
    for (const [locale, reason] of [
      ["zh-CN", "无法连接到 LLM 服务器。"], ["zh-TW", "無法連線至 LLM 伺服器。"],
      ["ko", "LLM 서버에 연결할 수 없습니다."], ["en", "LLM server not reachable."],
    ] as const) {
      await act(() => setLocale(locale));
      expect(notice()).toContain("8888");
      expect(notice()).toContain(reason);
      if (locale !== "en") expect(notice()).not.toContain("LLM server not reachable");
    }
    await act(() => setLocale("zh-CN"));
    for (const [error, expected] of [
      ["Strata /metrics unreachable", "无法访问 Strata /metrics。"],
      ["llama-swap /running answered 503", "llama-swap /running 返回状态码 503。"],
      ["LLM server not reachable (ECONNREFUSED ::1)", "LLM server not reachable (ECONNREFUSED ::1)"],
    ]) {
      Object.assign(spark.metrics.llm[0], { error });
      act(() => root.render(target()));
      expect(notice()).toContain(expected);
    }
  } finally {
    await act(() => setLocale("en"));
  }
});
