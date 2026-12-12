import { useId } from "react";
import { useTranslation } from "react-i18next";
import type { StorageAdviceItem } from "../../api/types";
import { AlertTriangleIcon, CheckIcon, InfoIcon, RotateIcon } from "../ui/icons";
import { ADVICE_CONFIRM_PHRASE, adviceHeadline, effectiveLevel, flaggedItems, levelCounts, ownUnchecked, sharedUnchecked } from "./deleteAdviceRules";
import { baseName } from "./storageTree";
import type { DeleteAdvice } from "./useDeleteAdvice";

interface DeleteAdviceBlockProps {
  advice: DeleteAdvice;
  sparkName: string;
  /** Several items (the bulk dialog): a summary, then each item with something to say. */
  many: boolean;
  /** A delete is running: nothing here can change. */
  disabled: boolean;
  /** Enter in the typed phrase: try to delete. */
  onSubmit: () => void;
}

function levelLabel(t: ReturnType<typeof useTranslation>["t"], level: "high" | "review" | "low" | "note") {
  switch (level) {
    case "high": return t("advice.high");
    case "review": return t("advice.review");
    case "low": return t("advice.low");
    case "note": return t("advice.note");
  }
}

/** Keep unrecognized server diagnostics verbatim, including new process formats. */
function adviceText(t: ReturnType<typeof useTranslation>["t"], { rule, text }: { rule: string; text: string }): string {
  if (rule === "processes-others" && text === t("advice.otherAccounts", { lng: "en" })) return t("advice.otherAccounts");
  if (rule !== "in-use" || !text.startsWith("In use right now: ")) return text;

  const held = " Space held by open files comes back only after those programs let go of them, and they may fail.";
  const working = " Programs working in it may fail.";
  const suffix = text.endsWith(held) ? held : text.endsWith(working) ? working : null;
  if (!suffix || !text.endsWith("." + suffix)) return text;
  const entries = text.slice("In use right now: ".length, -suffix.length - 1).split("; ");
  const programs: string[] = [];
  for (const entry of entries) {
    const more = /^and (\d+) more process(?:es)?$/.exec(entry);
    if (more) {
      programs.push(t("advice.moreProcesses", { count: Number(more[1]) }));
      continue;
    }
    const match = /^(open in|loaded into memory by|the running program|the working folder of) (.+) \(process (\d+)\)$/.exec(entry);
    if (!match) return text;
    const info = { program: match[2] === "a program" ? t("advice.unknownProgram") : match[2], pid: match[3] };
    switch (match[1]) {
      case "open in": programs.push(t("advice.open", info)); break;
      case "loaded into memory by": programs.push(t("advice.mapped", info)); break;
      case "the running program": programs.push(t("advice.runningProgram", info)); break;
      case "the working folder of": programs.push(t("advice.cwd", info)); break;
    }
  }
  const list = programs.join(t("advice.processSeparator"));
  return suffix === held ? t("advice.inUse", { list }) : t("advice.workingFolder", { list });
}

/** One item's findings: the serious ones first, then what was not checked (less what `shared` already said), then notes. */
function ReasonList({ item, shared = [] }: { item: StorageAdviceItem; shared?: StorageAdviceItem["unchecked"] }) {
  const { t } = useTranslation("storage");
  return (
    <ul className="st-advice__list">
      {item.reasons
        .filter((r) => r.level !== "note")
        .map((r, k) => (
          <li key={`r${k}`} className={`is-${r.level}`}>
            <span className="st-advice__mark">{levelLabel(t, r.level)}</span>
            <span title={r.text}>{adviceText(t, r)}</span>
          </li>
        ))}
      {ownUnchecked(item, shared).map((u, k) => (
        <li key={`u${k}`} className="is-unchecked">
          <span className="st-advice__mark">{t("advice.notChecked")}</span>
          <span title={u.text}>{adviceText(t, u)}</span>
        </li>
      ))}
      {item.reasons
        .filter((r) => r.level === "note")
        .map((r, k) => (
          <li key={`n${k}`} className="is-note">
            <span className="st-advice__mark">{t("advice.note")}</span>
            <span title={r.text}>{adviceText(t, r)}</span>
          </li>
        ))}
    </ul>
  );
}

/**
 * The delete check inside a delete dialog: what the Spark and the dashboard found about the items, and what that asks
 * of the person (nothing, a tick, or a typed phrase). Always the same size: the details scroll inside a fixed area and
 * every confirmation is laid out in one place, only the one that applies shown, so nothing moves when the answer
 * arrives. The level is written out, never shown by colour alone.
 */
export function DeleteAdviceBlock({ advice, sparkName, many, disabled, onSubmit }: DeleteAdviceBlockProps) {
  const { t } = useTranslation("storage");
  const id = useId();
  const { state, friction } = advice;
  const level = effectiveLevel(state);
  const tone = level ?? "wait";
  const badge = state.status === "loading" ? t("advice.checking") : state.status === "ready" ? levelLabel(t, state.advice.level) : t("advice.review");
  const them = many ? t("advice.them") : t("advice.it");
  const target = many ? t("advice.theseItems") : t("advice.thisItem");
  const headline = {
    checking: t("advice.checkingHeadline"),
    failed: t("advice.couldNotCheck"),
    skipped: t("advice.notChecked"),
    high: t("advice.lookBeforeDeleting"),
    review: t("advice.worthALook"),
    incomplete: t("advice.notFullyChecked"),
    low: t("advice.nothingFound"),
  }[adviceHeadline(state)];
  const icon =
    state.status === "loading" ? (
      <RotateIcon className="st-advice__spin h-3 w-3" />
    ) : level === "high" ? (
      <AlertTriangleIcon className="h-3 w-3" />
    ) : level === "review" ? (
      <InfoIcon className="h-3 w-3" />
    ) : (
      <CheckIcon className="h-3 w-3" />
    );

  let body;
  if (state.status === "loading") {
    body = (
      <>
        <div className="st-advice__skeleton" aria-hidden>
          <i />
          <i />
          <i />
        </div>
        <p className="st-advice__muted">
          {t("advice.looking", { sparkName, target: them })}
        </p>
      </>
    );
  } else if (state.status === "failed" || state.status === "skipped") {
    const message = state.status === "skipped" ? t("advice.skip")
      : state.fallback === "timeout" ? t("advice.timeout")
      : state.fallback === "failed" ? t("advice.failed")
      : t("advice.checkFailed", { message: state.message.replace(/\.$/, "") });
    body = (
      <ul className="st-advice__list">
        <li className="is-unchecked">
          <span className="st-advice__mark">{t("advice.notChecked")}</span>
          <span>
            {message} {t("advice.proceedCarefully", { target })}
          </span>
        </li>
      </ul>
    );
  } else {
    const { items, covered } = state.advice;
    const checked = t("advice.checked", { sparkName, target: them });
    if (!many || items.length <= 1) {
      const item = items[0];
      body = (
        <>
          {state.advice.level === "low" && state.advice.complete ? <p className="st-advice__muted">{checked}</p> : null}
          {item ? <ReasonList item={item} /> : null}
        </>
      );
    } else {
      const counts = levelCounts(items);
      const shared = sharedUnchecked(items);
      const flagged = flaggedItems(items, shared);
      const quiet = items.length - flagged.length;
      body = (
        <>
          <p className="st-advice__sum">
            {(["high", "review", "low"] as const)
              .filter((l) => counts[l] > 0)
              .map((l) => t("advice.levelCount", { count: counts[l], level: levelLabel(t, l) }))
              .join(" · ")}
            {covered.length > 0 ? ` · ${t("advice.checkedCovered", { count: covered.length })}` : ""}
          </p>
          {state.advice.level === "low" && state.advice.complete ? <p className="st-advice__muted">{checked}</p> : null}
          {shared.length > 0 ? (
            <ul className="st-advice__list st-advice__shared">
              {shared.map((u, k) => (
                <li key={k} className="is-unchecked">
                  <span className="st-advice__mark">{t("advice.notChecked")}</span>
                  <span>{t("advice.forEvery", { text: adviceText(t, u) })}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <ul className="st-advice__items" aria-label={t("advice.checkItems")}>
            {flagged.map((it) => (
              <li key={it.path} className={`st-advice__item is-${it.level}`}>
                <div className="st-advice__itemhead">
                  <b title={it.path}>{baseName(it.path)}</b>
                  <span className="st-advice__itemlevel">{levelLabel(t, it.level)}</span>
                </div>
                <ReasonList item={it} shared={shared} />
              </li>
            ))}
          </ul>
          {quiet > 0 && (flagged.length > 0 || shared.length > 0) ? (
            <p className="st-advice__muted">
              {t("advice.quiet", { count: quiet, other: flagged.length > 0 ? t("advice.other") : "", else: shared.length > 0 ? t("advice.else") : "" })}
            </p>
          ) : null}
        </>
      );
    }
  }

  return (
    <section className={`st-advice is-${tone}${many ? " st-advice--bulk" : ""}`} aria-labelledby={`${id}-title`} aria-busy={state.status === "loading"}>
      <div className="st-advice__head">
        <span className="st-advice__badge" aria-hidden>
          {icon}
          {badge}
        </span>
        <p id={`${id}-title`} className="st-advice__title" role="status" aria-live="polite">
          <span className="sr-only">{t("advice.deleteCheck", { badge })} </span>{headline}
        </p>
      </div>
      <div className="st-advice__body" tabIndex={0} role="group" aria-label={t("advice.whatFound")}>
        {body}
      </div>
      {/* Every confirmation laid out in one place, only the one that applies shown: the dialog keeps its size. */}
      <div className="st-swap st-advice__confirm">
        <div className={`st-advice__wait${friction === "wait" ? "" : " is-off"}`} inert={friction !== "wait"} aria-hidden={friction !== "wait"}>
          <span>{t("advice.wait")}</span>
          <button type="button" className="btn btn--sm btn--ghost" onClick={advice.skip} disabled={disabled || friction !== "wait"}>
            {t("advice.dontWait")}
          </button>
        </div>
        <p className={`st-advice__none${friction === "none" ? "" : " is-off"}`} aria-hidden={friction !== "none"}>
          {t("advice.nothingMore")}
        </p>
        <label className={`check-row st-advice__tick${friction === "tick" ? "" : " is-off"}`} inert={friction !== "tick"} aria-hidden={friction !== "tick"}>
          <input type="checkbox" checked={advice.ticked} disabled={disabled || friction !== "tick"} onChange={(e) => advice.setTicked(e.target.checked)} />
          <span>{t("advice.readStillDelete", { target: them })}</span>
        </label>
        <div className={`field st-advice__typed${friction === "typed" ? "" : " is-off"}`} inert={friction !== "typed"} aria-hidden={friction !== "typed"}>
          {/* Not a <label for>: the phrase is meant to be selected and copied (see the name field). */}
          <div id={`${id}-typed`} className="st-field-label">
            {t("deletion.typePrefix")} <b className="mono st-selectable">{ADVICE_CONFIRM_PHRASE}</b>{" "}
            {t("advice.typeSuffix", { target: them })}
          </div>
          <input
            aria-labelledby={`${id}-typed`}
            type="text"
            className="field-input--mono"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={advice.typed}
            disabled={disabled || friction !== "typed"}
            placeholder={ADVICE_CONFIRM_PHRASE}
            onChange={(e) => advice.setTyped(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                onSubmit();
              }
            }}
          />
        </div>
      </div>
    </section>
  );
}
