import { useEffect, useState } from "react";
import { pollFeed } from "./pollFeed";
import { fetchEvents } from "../api/client";
import type { ActivityEvent } from "../api/types";

const POLL_MS = 15_000;
const KEEP = 50;

/**
 * Fleet activity events (newest first). Fetches once, then polls every 15 s
 * while the tab is visible (the snapshot WebSocket is deliberately untouched).
 */
export function useActivityEvents(opts?: { sparkId?: string }) {
  const sparkId = opts?.sparkId;
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => pollFeed({
    intervalMs: POLL_MS,
    pauseWhenHidden: true,
    load: (signal) => fetchEvents({ limit: KEEP, sparkId, signal }),
    onData: (next) => {
      setEvents(next.slice(0, KEEP));
      setError(null);
      setLoading(false);
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : String(err));
      setLoading(false);
    },
  }), [sparkId]);

  return { events, loading, error };
}
