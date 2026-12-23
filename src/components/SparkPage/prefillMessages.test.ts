import { expect, it } from "vitest";
import { i18n } from "../../i18n";
import { benchResultMessage } from "./prefillMessages";

const known = [
  "No first token was streamed back, so no prefill time was measured",
  "Server reported prompt tokens but streamed no first token, so TTFT could not be measured",
  "No prefill rate could be computed",
  "The whole prompt was served from the prefix cache, so no prefill was measured",
  "2 of 3 samples succeeded (Timed out after 190s waiting for first token at 64k); later repeats were skipped",
  "1 of 3 samples completed before the run was cancelled",
  "Skipped: 1m plus template and reply does not fit the model context (1,048,576 tokens)",
  "Select at least one context size (256 tokens or more)",
  "Select at least one context size (256–300,000 tokens)",
  "Prefill benchmark exceeds the 600000-token work budget",
  "Interrupted — server shutting down",
  "HTTP idle timeout (UND_ERR_HEADERS_TIMEOUT): no data from the LLM for 5 minutes",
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
    expect(translated).not.toMatch(/\{\{|(?:prefillSummary|benchRequest)\./);
  }
  const diagnostic = "HTTP 502: engine/x (err=12)\nraw <detail> & {{model}}";
  expect(benchResultMessage(`1 of 3 samples succeeded (${diagnostic}); later repeats were skipped`, t)).toContain(diagnostic);
  for (const text of [diagnostic, "No first token (upstream)", "No first token was streamed back", "2 of 3 samples succeeded (raw); later repeats were skipped — engine", `1 of 3 samples succeeded (${"x".repeat(4096)}); later repeats were skipped`]) {
    expect(benchResultMessage(text, t)).toBe(text);
  }
});
