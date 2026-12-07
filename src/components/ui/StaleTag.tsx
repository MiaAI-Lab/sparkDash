import { useTranslation } from "react-i18next";
import { Tag } from "./Tag";

/**
 * Non-blocking notice that the value next to it may be stale: its poll failed or timed out,
 * so what is shown is the last known reading, not a fresh measurement. Keyboard-focusable
 * so it can be reached without a pointer; `title` repeats the aria-label on hover.
 */
export function StaleTag() {
  const { t } = useTranslation("overview");
  const title = t("card.metricsStaleTitle");
  return (
    <span className="ov-stale-tag" tabIndex={0} role="status" aria-label={title}>
      <Tag tone="warn" title={title}>{t("card.metricsStale")}</Tag>
    </span>
  );
}