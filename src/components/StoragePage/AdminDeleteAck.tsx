import { useState } from "react";
import { useTranslation } from "react-i18next";
import { revokeElevatedDelete } from "../../api/client";
import type { StorageElevatedDeleteAck } from "../../api/types";
import { ShieldIcon } from "../ui/icons";

interface AdminDeleteAckFieldProps {
  account: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}

/**
 * The statement and its check box, inside a delete dialog the first time a folder is deleted as administrator
 * on a Spark. Ticking it stores the acknowledgement (per Spark and account) when the delete is started.
 */
export function AdminDeleteAckField({ account, checked, disabled, onChange }: AdminDeleteAckFieldProps) {
  const { t } = useTranslation("storage");
  return (
    <div className="st-ack" role="note">
      <b>{t("admin.ackTitle")}</b>
      <span>{t("admin.ackRisk", { account })}</span>
      <label className="check-row">
        <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
        <span>{t("admin.ackConfirm")}</span>
      </label>
    </div>
  );
}

interface AdminDeleteAckNoteProps {
  sparkId: string;
  ack: StorageElevatedDeleteAck | null | undefined;
  account: string | null;
  onChanged: () => void;
}

/** On the Storage page while the acknowledgement exists: says so, and turns it off. */
export function AdminDeleteAckNote({ sparkId, ack, account, onChanged }: AdminDeleteAckNoteProps) {
  const { t, i18n } = useTranslation("storage");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  if (!ack) return null;
  const who = ack.user ?? account ?? t("admin.thisAccount");
  const since = new Date(ack.acknowledgedAt).toLocaleDateString(i18n.language, { year: "numeric", month: "short", day: "numeric" });
  const revoke = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await revokeElevatedDelete(sparkId);
      onChanged();
    } catch (err) {
      setProblem(err instanceof Error ? err.message : t("admin.turnOffFailed"));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="st-ack-note" role="status">
      <ShieldIcon className="h-3.5 w-3.5 shrink-0" />
      <span>
        {t("admin.ackNowAllowed", { account: who, since })}
        {problem ? <span className="st-ack-note__problem"> {problem}</span> : null}
      </span>
      <button type="button" className="btn btn--sm btn--ghost" onClick={() => void revoke()} disabled={busy}>
        {busy ? t("admin.turningOff") : t("admin.turnOff")}
      </button>
    </div>
  );
}
