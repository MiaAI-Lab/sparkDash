import type { TFunction } from "i18next";
import type { QualityCategory } from "../../api/types";

/** Plain-language explanation of one Quality category, shown under "How it works". */
export interface QualityCategoryInfo {
  /** What a good score says about the model. */
  measures: string;
  /** What is sent and how. */
  how: string;
  /** How a reply becomes pass / fail. */
  scoring: string;
  /** A prompt of the kind the category sends (shortened where the real ones are long). */
  example: string;
  /** Run settings and rough cost. */
  settings: string;
}

/** Examples stay as the original benchmark prompts; explanatory fields follow the live locale. */
type CategoryText = (t: TFunction<"benchmarks">) => QualityCategoryInfo;

export const QUALITY_CATEGORY_INFO: Record<QualityCategory, CategoryText> = {
  qa: (t) => ({
    measures: t("quality.categoryInfo.qa.measures"),
    how: t("quality.categoryInfo.qa.how"),
    scoring: t("quality.categoryInfo.qa.scoring"),
    example: "What is 17 * 23?",
    settings: t("quality.categoryInfo.qa.settings"),
  }),
  reason: (t) => ({
    measures: t("quality.categoryInfo.reason.measures"),
    how: t("quality.categoryInfo.reason.how"),
    scoring: t("quality.categoryInfo.reason.scoring"),
    example: "Ana has 40 apples. Ben has 3 times as many as Ana. Cy has 12 … How many are in the jar, and how many in each box? End with 'Answer: <jar>, <per box>'.",
    settings: t("quality.categoryInfo.reason.settings"),
  }),
  arith: (t) => ({
    measures: t("quality.categoryInfo.arith.measures"),
    how: t("quality.categoryInfo.arith.how"),
    scoring: t("quality.categoryInfo.arith.scoring"),
    example: "Start with 482. Then, in order: (1) multiply it by 7; (2) add 1530; … (10) divide it by 4, rounding down. After each step write a line 'Step <n>: <value>', then end with 'Answer: <final number>'.",
    settings: t("quality.categoryInfo.arith.settings"),
  }),
  track: (t) => ({
    measures: t("quality.categoryInfo.track.measures"),
    how: t("quality.categoryInfo.track.how"),
    scoring: t("quality.categoryInfo.track.scoring"),
    example: "Track the tokens carefully. Ana starts with 34 tokens. … Ana gives 5 to Bo. Bo finds 3. … How many tokens does each person have at the end? End with 'Answer: Ana=<number>, Bo=<number>, …'.",
    settings: t("quality.categoryInfo.track.settings"),
  }),
  gsm8k: (t) => ({
    measures: t("quality.categoryInfo.gsm8k.measures"),
    how: t("quality.categoryInfo.gsm8k.how"),
    scoring: t("quality.categoryInfo.gsm8k.scoring"),
    example: "A real GSM8K problem, e.g. a shop-and-change or distance-and-time story, followed by “Solve it step by step. End with 'Answer: <number>'.”",
    settings: t("quality.categoryInfo.gsm8k.settings"),
  }),
  mmlupro: (t) => ({
    measures: t("quality.categoryInfo.mmlupro.measures"),
    how: t("quality.categoryInfo.mmlupro.how"),
    scoring: t("quality.categoryInfo.mmlupro.scoring"),
    example: "The following is a multiple choice question about physics. … A. … B. … J. … Think it through, then end your reply with a line 'Answer: <letter>'.",
    settings: t("quality.categoryInfo.mmlupro.settings"),
  }),
  math500: (t) => ({
    measures: t("quality.categoryInfo.math500.measures"),
    how: t("quality.categoryInfo.math500.how"),
    scoring: t("quality.categoryInfo.math500.scoring"),
    example: "Convert the point (0,3) in rectangular coordinates to polar coordinates. … End your reply with a line 'Answer: <final answer>'.",
    settings: t("quality.categoryInfo.math500.settings"),
  }),
  mmlu: (t) => ({
    measures: t("quality.categoryInfo.mmlu.measures"),
    how: t("quality.categoryInfo.mmlu.how"),
    scoring: t("quality.categoryInfo.mmlu.scoring"),
    example: "The following is a multiple choice question about astronomy. … A. … B. … C. … D. … Reply with the letter of the correct answer.",
    settings: t("quality.categoryInfo.mmlu.settings"),
  }),
  follow: (t) => ({
    measures: t("quality.categoryInfo.follow.measures"),
    how: t("quality.categoryInfo.follow.how"),
    scoring: t("quality.categoryInfo.follow.scoring"),
    example: "Write a short piece about how bees make honey. 1. Use exactly 4 bullet points, each starting with “* ”. 2. Do not use any commas.",
    settings: t("quality.categoryInfo.follow.settings"),
  }),
  long: (t) => ({
    measures: t("quality.categoryInfo.long.measures"),
    how: t("quality.categoryInfo.long.how"),
    scoring: t("quality.categoryInfo.long.scoring"),
    example: "… Remember this: the code for otter is 48213. … Correction: the code for otter has changed, it is now 90471. … What is the current code for every animal?",
    settings: t("quality.categoryInfo.long.settings"),
  }),
  tokenizer: (t) => ({
    measures: t("quality.categoryInfo.tokenizer.measures"),
    how: t("quality.categoryInfo.tokenizer.how"),
    scoring: t("quality.categoryInfo.tokenizer.scoring"),
    example: "Reverse the string 'qwmbtx'. Answer with the reversed string only.",
    settings: t("quality.categoryInfo.tokenizer.settings"),
  }),
  fidelity: (t) => ({
    measures: t("quality.categoryInfo.fidelity.measures"),
    how: t("quality.categoryInfo.fidelity.how"),
    scoring: t("quality.categoryInfo.fidelity.scoring"),
    example: "<the whole document as the prompt> · max_tokens 1 · prompt_logprobs 20",
    settings: t("quality.categoryInfo.fidelity.settings"),
  }),
  divergence: (t) => ({
    measures: t("quality.categoryInfo.divergence.measures"),
    how: t("quality.categoryInfo.divergence.how"),
    scoring: t("quality.categoryInfo.divergence.scoring"),
    example: "Write a JavaScript function `chunk(array, size)` that splits the array into consecutive chunks of the given size. Return only the code, no explanation.",
    settings: t("quality.categoryInfo.divergence.settings"),
  }),
};
