const STALLED_AFTER_MS = 30_000;

/**
 * Read one feed now and on its normal schedule. Skip a poll while the last
 * read is pending. After 30 seconds the next poll cancels the stalled read
 * before retrying, so a lost response cannot block the card forever.
 *
 * Each card owns its request. Changing the token range or leaving the page
 * cancels only that read and ignores any late response. Activity reads once
 * on mount, pauses its timer while hidden and refreshes when visible again.
 */
export function pollFeed<T>({
  intervalMs, load, onData, onError, pauseWhenHidden = false,
}: {
  intervalMs: number;
  load: (signal: AbortSignal) => Promise<T>;
  onData: (data: T) => void;
  onError: (error: unknown) => void;
  pauseWhenHidden?: boolean;
}): () => void {
  let request: AbortController | undefined;
  let startedAt = 0;
  let timer: number | undefined;

  const refresh = async () => {
    const now = performance.now();
    if (request && now - startedAt < STALLED_AFTER_MS) return;
    request?.abort();
    const controller = new AbortController();
    request = controller;
    startedAt = now;
    try {
      const data = await load(controller.signal);
      if (!controller.signal.aborted) onData(data);
    } catch (error) {
      if (!controller.signal.aborted) onError(error);
    } finally {
      if (request === controller) request = undefined;
    }
  };

  const schedule = () => {
    window.clearInterval(timer);
    if (pauseWhenHidden && document.hidden) return;
    void refresh();
    timer = window.setInterval(refresh, intervalMs);
  };

  if (pauseWhenHidden && document.hidden) void refresh();
  schedule();
  if (pauseWhenHidden) document.addEventListener("visibilitychange", schedule);
  return () => {
    window.clearInterval(timer);
    if (pauseWhenHidden) document.removeEventListener("visibilitychange", schedule);
    request?.abort();
  };
}
