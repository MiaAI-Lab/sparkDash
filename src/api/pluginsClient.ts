import { authHeaders, reportAuthRequired } from "./authToken";

export interface PluginInfo {
  name: string;
  title: string;
  icon: string | null;
  order: number;
  /** The plugin is running and has a page to show. */
  page: boolean;
  /** Why the plugin was skipped, or null while it is running. */
  error: string | null;
}

export async function fetchPlugins(signal: AbortSignal): Promise<PluginInfo[]> {
  const response = await fetch("/api/plugins", {
    headers: authHeaders(),
    signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
  });
  if (!response.ok) {
    if (response.status === 401) reportAuthRequired();
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()).plugins;
}
