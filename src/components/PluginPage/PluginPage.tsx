import { useTranslation } from "react-i18next";
import type { PluginInfo } from "../../api/pluginsClient";
import "../../styles/plugins.css";
import "../../styles/tokens.css";

/** A plugin's own page. The frame separates styles, not rights: the page is same-origin. */
export function PluginPage({ plugin }: { plugin: PluginInfo }) {
  return <iframe key={plugin.name} className="plugin-frame" title={plugin.title} src={`/plugin-files/${plugin.name}/`} />;
}

/** In place of the page while usePlugins is still trying to get the list. */
export function PluginsLoadFailed() {
  const { t } = useTranslation("settings");
  return <div className="panel tk-note tk-note--err" role="alert">{t("plugins.loadFailed")}</div>;
}
