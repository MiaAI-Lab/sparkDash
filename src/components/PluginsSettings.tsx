import { useTranslation } from "react-i18next";
import { usePlugins } from "../hooks/usePlugins";
import { SettingRow } from "./SettingRows";
import "../styles/plugins.css";

/** Read-only list: plugins are added, removed and switched on only on the server. */
export function PluginsSettings() {
  const { t } = useTranslation("settings");
  const { plugins, failed } = usePlugins(true);
  return (
    <SettingRow title={t("plugins.title")} help={t("plugins.help")} stack>
      {failed ? <small role="alert">{t("plugins.loadFailed")}</small> : null}
      {plugins?.length === 0 ? <small>{t("plugins.empty")}</small> : null}
      {plugins?.length ? (
        <ul className="set-plugins">
          {plugins.map((plugin) => (
            <li key={plugin.name}>
              <span className="set-plugins__title">{plugin.title}</span>
              <span className={`tag ${plugin.error ? "tag--bad" : "tag--good"}`}>
                {plugin.error ? t("plugins.error") : t("plugins.running")}
              </span>
              <small className="mono">{plugin.name}</small>
              {plugin.error ? <small className="set-plugins__error">{plugin.error}</small> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingRow>
  );
}
