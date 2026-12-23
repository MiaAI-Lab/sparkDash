import { describe, expect, it } from "vitest";
import { i18n } from "../../i18n";
import { APPLICATION_TEXT_MAX_LENGTH } from "../../shared/applicationText";
import { qualityItemDetail, qualityItemKind } from "./qualityItemDetail";

const samples = [
  "parsed 42", "parsed 7, -4", "parsed A", "parsed \\sqrt{5}/3",
  "no 'Answer:' line", "could not read the 'Answer:' line",
  "parsed -9 · 17/20 steps", "no 'Answer:' line · 0/10 steps",
  "parsed Ana=12, Bo=?, Cy=4, Di=2, Ed=81 · 4/5 people",
  "could not read the 'Answer:' line · 0/5 people",
  "parsed 1800 · disputed reference, not scored: Reference answer 360 is wrong",
  "disputed reference, not scored: Original reason",
  "16/16 keys", "12/16 keys, 2 stale", "2/3 rules",
  "0/3 rules · failed: min-words 60, bullets 3, include river, garden",
  "0/3 rules · failed: forbid very, just, max-words 40, uppercase",
  "0/3 rules · failed: repeat 3 journey, paragraphs 2, ends-with",
  "0/2 rules · failed: title, postscript", "0/3 rules · failed: quoted, lowercase, no-commas",
  "code · js · top-1 98.7% · K 20", "multilingual · zh-CN · top-1 100% · K 5",
  "1,250 chars", "valid JSON, schema ok · 121 chars",
  "valid JSON, missing/wrong: tags, active · code-fenced · loop: 4-word cycle over 73% of the reply · 1,002 chars",
  "not JSON · 16 chars", "no tool call · 0 chars", "called get_weather correctly · 0 chars",
  "called send_email, wrong: to, subject · 0 chars", "called set_timer, expected search_flights · 0 chars",
  "finish length · loop: 3-word cycle over 50% of the reply · 933 chars", "finish unknown · 18 chars",
];

describe("qualityItemDetail", () => {
  it("keeps the original English text of current and historical scorer templates", () => {
    const t = i18n.getFixedT("en", "benchmarks");
    for (const raw of samples) expect(qualityItemDetail(raw, t)).toBe(raw);
  });

  it("recognises both the fidelity corpus and the divergence prompt kinds", () => {
    const kinds = ["prose", "code", "maths", "multilingual", "follow", "json", "tool", "multi", "turns", "long"];
    const en = i18n.getFixedT("en", "benchmarks");
    const zh = i18n.getFixedT("zh-CN", "benchmarks");
    expect(kinds.map(kind => qualityItemKind(kind, en))).toEqual(kinds);
    expect(kinds.map(kind => qualityItemKind(kind, zh))).toEqual([
      "文章", "代码", "数学", "多语言", "指令遵循", "JSON", "工具调用", "多语言续写", "多轮对话", "长文生成",
    ]);
  });

  it.each([
    ["zh-CN", "解析结果 -9 · 正确步骤 17/20", "JSON 有效，结构符合要求 · 121 个字符", "正确调用了 get_weather · 0 个字符", "代码"],
    ["zh-TW", "解析結果 -9 · 正確步驟 17/20", "JSON 有效，結構符合要求 · 121 個字元", "正確呼叫了 get_weather · 0 個字元", "程式碼"],
    ["ko", "분석 결과 -9 · 정답 단계 17/20", "유효한 JSON, 스키마 일치 · 121자", "get_weather 정상 호출 · 0자", "코드"],
  ])("renders saved rows in %s without changing values, tool names or field names", (locale, steps, json, call, code) => {
    const t = i18n.getFixedT(locale, "benchmarks");
    expect(qualityItemDetail("parsed -9 · 17/20 steps", t)).toBe(steps);
    expect(qualityItemDetail("valid JSON, schema ok · 121 chars", t)).toBe(json);
    expect(qualityItemDetail("called get_weather correctly · 0 chars", t)).toBe(call);
    expect(qualityItemKind("code", t)).toBe(code);
    expect(qualityItemKind("vendor/new", t)).toBe("vendor/new");
    for (const raw of samples) {
      const text = qualityItemDetail(raw, t)!;
      expect(text, raw).not.toBe(raw);
      expect(text, raw).not.toContain("quality.itemDetail.");
      expect(text.match(/\d+(?:[.,]\d+)*/g), raw).toEqual(raw.match(/\d+(?:[.,]\d+)*/g));
    }
    expect(qualityItemDetail("parsed Ana=12, Bo=? · 1/2 people", t)).toContain("Ana=12, Bo=?");
    expect(qualityItemDetail("0/2 rules · failed: forbid very, just, lowercase", t)).toContain("very, just");
    expect(qualityItemDetail("called send_email, wrong: to, subject · 0 chars", t)).toContain("to, subject");
    expect(qualityItemDetail("called set_timer, expected search_flights · 0 chars", t)).toMatch(/set_timer.*search_flights/);
    expect(qualityItemDetail("valid JSON, missing/wrong: tags, active · 7 chars", t)).toContain("tags, active");
    expect(qualityItemDetail("code · js · top-1 98.7% · K 20", t)).toContain(code + " · js · ");
  });

  it("treats answers and explanations as literal data, even when they resemble other notes or translation syntax", () => {
    const t = i18n.getFixedT("zh-CN", "benchmarks");
    const answer = "$t(quality.title)<raw>{{answer}}";
    const reason = "Reference answer 360 is wrong · not JSON · $t(quality.title)";
    expect(qualityItemDetail("parsed " + answer, t)).toBe("解析结果 " + answer);
    expect(qualityItemDetail("parsed 1800 · disputed reference, not scored: " + reason, t))
      .toBe("解析结果 1800 · 参考答案有争议，不计分。" + reason);
  });

  it("preserves absent, oversized and unrecognised diagnostics in full", () => {
    const t = i18n.getFixedT("zh-CN", "benchmarks");
    for (const raw of [
      null, undefined, "", " ", "vendor: parsed 2 · 2/3 steps", "parsed 42 · vendor response",
      "parsed a custom diagnostic", "parsed 42\nnot JSON", "parsed " + "X".repeat(APPLICATION_TEXT_MAX_LENGTH),
      "3/4 keys, 1 stale (unconfirmed)", "1/2 rules · failed: vendor-check",
      "0/50 rules · failed: " + Array(50).fill("title").join(", "),
      "1/3 rules · failed: quoted, include garden", "called get_weather correctly? · 22 chars",
      "vendor warning · valid JSON, schema ok · 7 chars", "finish length · 12,34 chars",
      "vendor · en · top-1 90% · K 5", "code · js · top-1 NaN% · K 5",
    ]) expect(qualityItemDetail(raw, t)).toBe(raw);
  });
});
