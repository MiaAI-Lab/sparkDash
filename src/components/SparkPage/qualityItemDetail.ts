import type { TFunction } from "i18next";
import { APPLICATION_TEXT_MAX_LENGTH } from "../../shared/applicationText";

type Translate = TFunction<"benchmarks">;

export function qualityItemKind(kind: string, t: Translate): string {
  switch (kind) {
    case "prose": return t("quality.itemDetail.kind.prose");
    case "code": return t("quality.itemDetail.kind.code");
    case "maths": return t("quality.itemDetail.kind.maths");
    case "multilingual": return t("quality.itemDetail.kind.multilingual");
    case "follow": return t("quality.itemDetail.kind.follow");
    case "json": return t("quality.itemDetail.kind.json");
    case "tool": return t("quality.itemDetail.kind.tool");
    case "multi": return t("quality.itemDetail.kind.multi");
    case "turns": return t("quality.itemDetail.kind.turns");
    case "long": return t("quality.itemDetail.kind.long");
    default: return kind;
  }
}

function answerText(note: string, t: Translate) {
  if (note === "no 'Answer:' line") return t("quality.itemDetail.noAnswer");
  if (note === "could not read the 'Answer:' line") return t("quality.itemDetail.unreadableAnswer");
  // The scorers emit one normalised token, a pair of numbers or a comma-separated list of totals.
  const parsed = /^parsed (\S+(?:, \S+)*)$/.exec(note);
  return parsed && t("quality.itemDetail.parsed", { answer: parsed[1], nest: false });
}

// followRuleName joins both the rules and the two operands of include/forbid with ", ".
function failedRules(list: string, t: Translate) {
  // At most four rules, one of which can have a pair of words.
  const parts = list.split(", ", 6);
  if (parts.length > 5) return null;
  const labels: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    const pair = /^(include|forbid) ([a-z]+)$/.exec(part);
    if (pair) {
      const second = parts[++i];
      if (!second || !/^[a-z]+$/.test(second)) return null;
      const words = pair[2] + ", " + second;
      labels.push(pair[1] === "include"
        ? t("quality.itemDetail.rule.include", { words })
        : t("quality.itemDetail.rule.forbid", { words }));
      continue;
    }
    const repeat = /^repeat (\d+) ([a-z]+)$/.exec(part);
    if (repeat) {
      labels.push(t("quality.itemDetail.rule.repeat", { n: repeat[1], word: repeat[2] }));
      continue;
    }
    const numbered = /^(min-words|max-words|bullets|paragraphs) (\d+)$/.exec(part);
    if (numbered) {
      const n = numbered[2];
      switch (numbered[1]) {
        case "min-words": labels.push(t("quality.itemDetail.rule.minWords", { n })); break;
        case "max-words": labels.push(t("quality.itemDetail.rule.maxWords", { n })); break;
        case "bullets": labels.push(t("quality.itemDetail.rule.bullets", { n })); break;
        case "paragraphs": labels.push(t("quality.itemDetail.rule.paragraphs", { n })); break;
      }
      continue;
    }
    switch (part) {
      case "quoted": labels.push(t("quality.itemDetail.rule.quoted")); break;
      case "title": labels.push(t("quality.itemDetail.rule.title")); break;
      case "no-commas": labels.push(t("quality.itemDetail.rule.noCommas")); break;
      case "ends-with": labels.push(t("quality.itemDetail.rule.endsWith")); break;
      case "postscript": labels.push(t("quality.itemDetail.rule.postscript")); break;
      case "lowercase": labels.push(t("quality.itemDetail.rule.lowercase")); break;
      case "uppercase": labels.push(t("quality.itemDetail.rule.uppercase")); break;
      default: return null;
    }
  }
  return labels.join(", ");
}

function divergenceCheck(note: string, t: Translate) {
  switch (note) {
    case "valid JSON, schema ok": return t("quality.itemDetail.validJson");
    case "not JSON": return t("quality.itemDetail.notJson");
    case "no tool call": return t("quality.itemDetail.noCall");
    case "finish unknown": return t("quality.itemDetail.unknownFinish");
  }
  const missing = /^valid JSON, missing\/wrong: (\w+(?:, \w+)*)$/.exec(note);
  if (missing) return t("quality.itemDetail.wrongJson", { fields: missing[1] });
  const call = /^called ([\w.-]+) correctly$/.exec(note);
  if (call) return t("quality.itemDetail.correctCall", { tool: call[1] });
  const wrongArgs = /^called ([\w.-]+), wrong: (\w+(?:, \w+)*)$/.exec(note);
  if (wrongArgs) return t("quality.itemDetail.wrongArgs", { tool: wrongArgs[1], fields: wrongArgs[2] });
  const wrongCall = /^called ([\w.-]+), expected ([\w.-]+)$/.exec(note);
  if (wrongCall) return t("quality.itemDetail.wrongCall", { tool: wrongCall[1], expected: wrongCall[2] });
  const finish = /^finish ([\w.-]+)$/.exec(note);
  return finish && t("quality.itemDetail.finish", { reason: finish[1] });
}

function divergenceDetail(detail: string, t: Translate) {
  // qualityDivergence appends a character count after the optional check, fence and loop.
  const notes = detail.split(" · ", 5);
  const chars = /^(\d+|\d{1,3}(?:,\d{3})+) chars$/.exec(notes.at(-1)!);
  if (chars) notes.pop();
  else if (notes.length > 1) return detail;
  const loop = /^loop: (\d+)-word cycle over (\d+)% of the reply$/.exec(notes.at(-1) ?? "");
  if (loop) notes.pop();
  const fenced = notes.at(-1) === "code-fenced";
  if (fenced) notes.pop();
  if (notes.length > 1 || (fenced && notes.length && !/^(?:valid JSON, |not JSON$)/.test(notes[0]))) return detail;
  const check = notes.length ? divergenceCheck(notes[0], t) : null;
  if (notes.length && !check) return detail;
  return [
    check,
    fenced && t("quality.itemDetail.fenced"),
    loop && t("quality.itemDetail.loop", { cycle: loop[1], share: loop[2] }),
    chars && t("quality.itemDetail.chars", { value: chars[1] }),
  ].filter(Boolean).join(" · ");
}

/** Saved runs contain English scorer notes. Match whole templates and leave unknown diagnostics intact. */
export function qualityItemDetail(detail: string | null | undefined, t: Translate): string | null | undefined {
  if (typeof detail !== "string" || !detail || detail.length > APPLICATION_TEXT_MAX_LENGTH) return detail;
  const keys = /^(\d+\/\d+) keys(?:, (\d+) stale)?$/.exec(detail);
  if (keys) return keys[2]
    ? t("quality.itemDetail.staleKeys", { score: keys[1], stale: keys[2] })
    : t("quality.itemDetail.keys", { score: keys[1] });

  const rules = /^(\d+\/\d+) rules(?: · failed: (.+))?$/.exec(detail);
  if (rules) {
    const score = t("quality.itemDetail.rules", { score: rules[1] });
    if (!rules[2]) return score;
    const failed = failedRules(rules[2], t);
    return failed ? score + " · " + t("quality.itemDetail.failed", { rules: failed }) : detail;
  }

  const fidelity = /^(prose|code|maths|multilingual) · ([\w-]+) · top-1 (\d+(?:\.\d+)?)% · K (\d+)$/.exec(detail);
  if (fidelity) return t("quality.itemDetail.fidelity", {
    kind: qualityItemKind(fidelity[1], t), lang: fidelity[2], rate: fidelity[3], k: fidelity[4],
  });

  const disputed = /^(?:(.+?) · )?disputed reference, not scored: (.+)$/.exec(detail);
  if (disputed) {
    const answer = disputed[1] && answerText(disputed[1], t);
    if (disputed[1] && !answer) return detail;
    return [answer, t("quality.itemDetail.disputed", { reason: disputed[2], nest: false })].filter(Boolean).join(" · ");
  }

  const grade = /^(?:(.+) · )?(\d+\/\d+) (steps|people)$/.exec(detail);
  if (grade) {
    const answer = grade[1] && answerText(grade[1], t);
    if (grade[1] && !answer) return detail;
    const score = grade[3] === "steps"
      ? t("quality.itemDetail.steps", { score: grade[2] })
      : t("quality.itemDetail.people", { score: grade[2] });
    return [answer, score].filter(Boolean).join(" · ");
  }
  return answerText(detail, t) ?? divergenceDetail(detail, t);
}
