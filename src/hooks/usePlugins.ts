import { useEffect, useState } from "react";
import { fetchPlugins, type PluginInfo } from "../api/pluginsClient";

const RETRY_DELAY = 5000;

/** The plugins the server loaded at startup, in menu order; null until they have arrived. A failed request is repeated. */
export function usePlugins(enabled: boolean): { plugins: PluginInfo[] | null; failed: boolean } {
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    const load = () =>
      fetchPlugins(controller.signal)
        .then((list) => {
          setPlugins(list);
          setFailed(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setFailed(true);
          retryTimer = setTimeout(load, RETRY_DELAY);
        });
    void load();
    return () => {
      controller.abort();
      clearTimeout(retryTimer);
    };
  }, [enabled]);

  return { plugins, failed };
}
