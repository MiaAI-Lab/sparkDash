import { expect, it } from "vitest";
import { i18n } from "../../i18n";
import { benchResultMessage } from "./decodeMessages";

const known = [
  "Interrupted — server shutting down",
  "HTTP idle timeout (UND_ERR_HEADERS_TIMEOUT): no data from the LLM for 5 minutes",
  "2 of 4 streams failed",
  "Context prefill failed for stream 2 of 8 at 128k: Request aborted or timed out",
  "1 of 2 streams re-prefilled part of the 128k context (prefix cache miss), so their tok/s is not a clean deep-context decode. Enable prefix caching or raise its capacity.",
];

it.each(["en", "zh-CN", "zh-TW", "ko"])("recognizes complete collector templates and preserves diagnostic values in %s", (locale) => {
  const t = i18n.getFixedT(locale, "benchmarks");
  for (const message of known) {
    const translated = benchResultMessage(message, t);
    if (locale === "en") expect(translated).toBe(message);
    else expect(translated).toMatch(locale === "ko" ? /[가-힣]/ : /[\u4e00-\u9fff]/);
    for (const number of message.match(/[\d,]+[km]?/g) ?? []) {
      if (/\d/.test(number)) expect(translated).toContain(number);
    }
    expect(translated).not.toMatch(/\{\{|(?:decodeSummary|benchRequest)\./);
  }
  const diagnostic = "HTTP 502: engine/x (err=12)\nraw <detail> & {{model}}";
  expect(benchResultMessage("Context prefill failed for stream 2 of 8 at 128k: " + diagnostic, t)).toContain(diagnostic);
  for (const text of [diagnostic, "No first token (upstream)", "2 of 3 streams failed — engine", "Context prefill failed for stream 1 of 2: " + "x".repeat(4096)]) {
    expect(benchResultMessage(text, t)).toBe(text);
  }
});
