import { useTranslation } from "react-i18next";
import type { NasOptions } from "../api/types";
import { NAS_OPTION_LIMITS, resolveNasOptions, validateNasOptions } from "../shared/nasDefaults";

interface NasOptionsFieldsProps {
  nas?: NasOptions | null;
  disabled?: boolean;
  onChange: (next: NasOptions) => void;
  idPrefix?: string;
  className?: string;
}

function numericInputValue(value: number | null): string {
  return value == null || !Number.isFinite(value) ? "" : String(value);
}

function parseNumberInput(raw: string, allowEmpty: boolean): number | null {
  const trimmed = raw.trim();
  if (trimmed === "") return allowEmpty ? null : Number.NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

/**
 * Shared NAS monitoring configuration fields for AddSparkDialog and EditSparkDialog.
 * Unset fields fall back to the server defaults.
 */
export function NasOptionsFields({
  nas,
  disabled = false,
  onChange,
  idPrefix = "nas",
  className = "",
}: NasOptionsFieldsProps) {
  const { t } = useTranslation("devices");
  const current = resolveNasOptions(nas);
  const errors = validateNasOptions(current);

  const patch = (next: Partial<NasOptions>) => {
    onChange({ ...current, ...next });
  };

  return (
    <div className={`nas-options ${className}`} data-testid="nas-options-fields">
      <h3 className="nas-options__title">{t("nasOptions.title")}</h3>

      <div className="field">
        <label htmlFor={`${idPrefix}-poll-seconds`}>{t("nasOptions.drivePollSeconds")}</label>
        <input
          id={`${idPrefix}-poll-seconds`}
          type="number"
          min={NAS_OPTION_LIMITS.drivePollSeconds.min}
          max={NAS_OPTION_LIMITS.drivePollSeconds.max}
          inputMode="numeric"
          disabled={disabled}
          placeholder="60"
          aria-invalid={Boolean(errors.drivePollSeconds)}
          value={numericInputValue(current.drivePollSeconds)}
          onChange={(e) => {
            patch({ drivePollSeconds: parseNumberInput(e.target.value, true) });
          }}
        />
        {errors.drivePollSeconds ? (
          <p className="field-hint is-err" role="alert">
            {t("nasOptions.errors.drivePollRange", NAS_OPTION_LIMITS.drivePollSeconds)}
          </p>
        ) : (
          <p className="field-hint">{t("nasOptions.drivePollHint")}</p>
        )}
      </div>

      <label className="check-row">
        <input
          id={`${idPrefix}-smartctl`}
          type="checkbox"
          disabled={disabled}
          checked={current.smartctl}
          onChange={(e) => patch({ smartctl: e.target.checked })}
        />
        <span>{t("nasOptions.smartctl")}</span>
      </label>
      <p className="field-hint">{t("nasOptions.smartctlHint")}</p>

      <label className="check-row">
        <input
          id={`${idPrefix}-ups-monitoring`}
          type="checkbox"
          disabled={disabled}
          checked={current.upsMonitoring}
          onChange={(e) => patch({ upsMonitoring: e.target.checked })}
        />
        <span>{t("nasOptions.upsMonitoring")}</span>
      </label>
      <p className="field-hint">{t("nasOptions.upsMonitoringHint")}</p>

      <div className="field">
        <label htmlFor={`${idPrefix}-ups-name`}>{t("nasOptions.upsName")}</label>
        <input
          id={`${idPrefix}-ups-name`}
          type="text"
          disabled={disabled || !current.upsMonitoring}
          aria-invalid={Boolean(errors.upsName)}
          value={current.upsName ?? ""}
          onChange={(e) => {
            const trimmed = e.target.value.trim();
            patch({ upsName: trimmed ? trimmed : null });
          }}
          placeholder={t("nasOptions.upsNamePlaceholder")}
        />
        {errors.upsName && (
          <p className="field-hint is-err" role="alert">
            {t("nasOptions.errors.upsNameFormat")}
          </p>
        )}
      </div>

      <div className="nas-options__grid">
        <div className="field">
          <label htmlFor={`${idPrefix}-hdd-warn`}>{t("nasOptions.hddWarnC")}</label>
          <input
            id={`${idPrefix}-hdd-warn`}
            type="number"
            min={NAS_OPTION_LIMITS.hddTempC.min}
            max={NAS_OPTION_LIMITS.hddTempC.max}
            inputMode="numeric"
            disabled={disabled}
            aria-invalid={Boolean(errors.hddWarnC || errors.hddPair)}
            value={numericInputValue(current.hddWarnC)}
            onChange={(e) => {
              patch({ hddWarnC: parseNumberInput(e.target.value, false) as number });
            }}
          />
          {errors.hddWarnC && (
            <p className="field-hint is-err" role="alert">
              {t("nasOptions.errors.tempRange", NAS_OPTION_LIMITS.hddTempC)}
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-hdd-critical`}>{t("nasOptions.hddCriticalC")}</label>
          <input
            id={`${idPrefix}-hdd-critical`}
            type="number"
            min={NAS_OPTION_LIMITS.hddTempC.min}
            max={NAS_OPTION_LIMITS.hddTempC.max}
            inputMode="numeric"
            disabled={disabled}
            aria-invalid={Boolean(errors.hddCriticalC || errors.hddPair)}
            value={numericInputValue(current.hddCriticalC)}
            onChange={(e) => {
              patch({ hddCriticalC: parseNumberInput(e.target.value, false) as number });
            }}
          />
          {errors.hddCriticalC && (
            <p className="field-hint is-err" role="alert">
              {t("nasOptions.errors.tempRange", NAS_OPTION_LIMITS.hddTempC)}
            </p>
          )}
        </div>
        {errors.hddPair && (
          <p className="field-hint is-err nas-options__grid-err" role="alert">
            {t("nasOptions.errors.hddOrder")}
          </p>
        )}
        <div className="field">
          <label htmlFor={`${idPrefix}-ssd-warn`}>{t("nasOptions.ssdWarnC")}</label>
          <input
            id={`${idPrefix}-ssd-warn`}
            type="number"
            min={NAS_OPTION_LIMITS.ssdTempC.min}
            max={NAS_OPTION_LIMITS.ssdTempC.max}
            inputMode="numeric"
            disabled={disabled}
            aria-invalid={Boolean(errors.ssdWarnC || errors.ssdPair)}
            value={numericInputValue(current.ssdWarnC)}
            onChange={(e) => {
              patch({ ssdWarnC: parseNumberInput(e.target.value, false) as number });
            }}
          />
          {errors.ssdWarnC && (
            <p className="field-hint is-err" role="alert">
              {t("nasOptions.errors.tempRange", NAS_OPTION_LIMITS.ssdTempC)}
            </p>
          )}
        </div>
        <div className="field">
          <label htmlFor={`${idPrefix}-ssd-critical`}>{t("nasOptions.ssdCriticalC")}</label>
          <input
            id={`${idPrefix}-ssd-critical`}
            type="number"
            min={NAS_OPTION_LIMITS.ssdTempC.min}
            max={NAS_OPTION_LIMITS.ssdTempC.max}
            inputMode="numeric"
            disabled={disabled}
            aria-invalid={Boolean(errors.ssdCriticalC || errors.ssdPair)}
            value={numericInputValue(current.ssdCriticalC)}
            onChange={(e) => {
              patch({ ssdCriticalC: parseNumberInput(e.target.value, false) as number });
            }}
          />
          {errors.ssdCriticalC && (
            <p className="field-hint is-err" role="alert">
              {t("nasOptions.errors.tempRange", NAS_OPTION_LIMITS.ssdTempC)}
            </p>
          )}
        </div>
        {errors.ssdPair && (
          <p className="field-hint is-err nas-options__grid-err" role="alert">
            {t("nasOptions.errors.ssdOrder")}
          </p>
        )}
      </div>

      <div className="field">
        <label htmlFor={`${idPrefix}-ssd-life-warn`}>{t("nasOptions.ssdLifeWarnPct")}</label>
        <input
          id={`${idPrefix}-ssd-life-warn`}
          type="number"
          min={NAS_OPTION_LIMITS.ssdLifeWarnPct.min}
          max={NAS_OPTION_LIMITS.ssdLifeWarnPct.max}
          inputMode="numeric"
          disabled={disabled}
          aria-invalid={Boolean(errors.ssdLifeWarnPct)}
          value={numericInputValue(current.ssdLifeWarnPct)}
          onChange={(e) => {
            patch({ ssdLifeWarnPct: parseNumberInput(e.target.value, false) as number });
          }}
        />
        {errors.ssdLifeWarnPct && (
          <p className="field-hint is-err" role="alert">
            {t("nasOptions.errors.ssdLifeRange", NAS_OPTION_LIMITS.ssdLifeWarnPct)}
          </p>
        )}
      </div>
    </div>
  );
}
