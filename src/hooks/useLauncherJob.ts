import { useCallback, useEffect, useRef, useState } from "react";
import { cancelLauncherJob, readLauncherJob } from "../api/client";
import type { LauncherJob } from "../api/types";

export const MAX_TERMINAL_LINES = 5000;
const POLL_MS = 700;

/** The server answers 404 once a job has been replaced by a newer one (or the server restarted). */
export function isJobGone(e: unknown): boolean {
  const msg = e instanceof Error ? e.message : String(e);
  return /^HTTP 404\b|job not found/i.test(msg);
}

type LauncherJobError =
  | { code: "JOB_GONE" }
  | { code: "DISCONNECTED"; diagnostic: string };

export interface JobLine {
  seq: number;
  text: string;
}

/** Merge newly read lines into the buffer, keeping at most MAX_TERMINAL_LINES. Exported for tests. */
export function appendLines(prev: JobLine[], next: JobLine[], max = MAX_TERMINAL_LINES): JobLine[] {
  if (next.length === 0) return prev;
  const lastSeq = prev.length ? prev[prev.length - 1].seq : 0;
  const fresh = next.filter((l) => l.seq > lastSeq);
  if (fresh.length === 0) return prev;
  const merged = prev.concat(fresh);
  return merged.length > max ? merged.slice(merged.length - max) : merged;
}

/**
 * Follows one launcher job: loads its output from the start, then polls for new
 * lines while it runs. Plain polling, because the WebSocket carries snapshots only.
 */
export function useLauncherJob(sparkId: string) {
  const [job, setJob] = useState<LauncherJob | null>(null);
  const [lines, setLines] = useState<JobLine[]>([]);
  const [partial, setPartial] = useState("");
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState<LauncherJobError | null>(null);
  const sinceRef = useRef(0);
  const initialReadJobRef = useRef<string | null>(null);
  const runningId = job?.status === "running" ? job.id : null;
  const jobId = job?.id ?? null;
  const jobSparkId = job?.sparkId ?? null;

  // The hook outlives a Spark switch when the page is reused: drop the old Spark's job at once.
  const ownerRef = useRef(sparkId);
  useEffect(() => {
    if (ownerRef.current === sparkId) return;
    ownerRef.current = sparkId;
    sinceRef.current = 0;
    initialReadJobRef.current = null;
    setJob(null);
    setLines([]);
    setPartial("");
    setTruncated(false);
    setError(null);
  }, [sparkId]);

  const apply = useCallback((read: Awaited<ReturnType<typeof readLauncherJob>>) => {
    sinceRef.current = Math.max(sinceRef.current, read.nextSeq);
    setLines((prev) => appendLines(prev, read.lines));
    setPartial(read.partial);
    setTruncated(read.truncated);
    setJob(read.job);
  }, []);

  const stopFollowingGoneJob = useCallback((id: string) => {
    // A replacement or server restart cannot be recovered by polling this job id.
    if (initialReadJobRef.current === id) initialReadJobRef.current = null;
    setError({ code: "JOB_GONE" });
    setJob((current) => current && current.id === id && current.status === "running"
      ? { ...current, status: "detached" }
      : current);
  }, []);

  /** Start following a job (resets the terminal). */
  const follow = useCallback((next: LauncherJob) => {
    sinceRef.current = 0;
    setLines([]);
    setPartial("");
    setTruncated(false);
    setError(null);
    initialReadJobRef.current = null;
    setJob(next);
  }, []);

  // One initial full read per followed job, so finished jobs and re-opened pages show their output too.
  useEffect(() => {
    if (!jobId || jobSparkId !== sparkId || ownerRef.current !== sparkId) return;
    let cancelled = false;
    initialReadJobRef.current = jobId;
    readLauncherJob(sparkId, jobId, 0)
      .then((read) => {
        if (cancelled || initialReadJobRef.current !== jobId) return;
        apply(read);
        setError(null);
      })
      .catch((e: unknown) => {
        if (cancelled || initialReadJobRef.current !== jobId) return;
        if (isJobGone(e)) stopFollowingGoneJob(jobId);
        else setError({
          code: "DISCONNECTED",
          diagnostic: e instanceof Error ? e.message : String(e),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [sparkId, jobId, jobSparkId, apply, stopFollowingGoneJob]);

  // While the job runs, poll for new lines.
  useEffect(() => {
    if (!runningId || jobSparkId !== sparkId || ownerRef.current !== sparkId) return;
    let stopped = false;
    let timer: number | undefined;
    const tick = async () => {
      try {
        const read = await readLauncherJob(sparkId, runningId, sinceRef.current);
        if (stopped) return;
        if (initialReadJobRef.current === runningId) initialReadJobRef.current = null;
        apply(read);
        setError(null);
        if (read.job.status !== "running") return;
      } catch (e) {
        if (stopped) return;
        if (isJobGone(e)) {
          // Retrying cannot bring a replaced job back: stop and say so.
          stopFollowingGoneJob(runningId);
          return;
        }
        setError({ code: "DISCONNECTED", diagnostic: e instanceof Error ? e.message : String(e) });
      }
      timer = window.setTimeout(tick, POLL_MS);
    };
    timer = window.setTimeout(tick, POLL_MS);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, [sparkId, runningId, jobSparkId, apply, stopFollowingGoneJob]);

  const cancel = useCallback(async () => {
    try {
      await cancelLauncherJob(sparkId);
    } catch (e) {
      setError({
        code: "DISCONNECTED",
        diagnostic: e instanceof Error ? e.message : String(e),
      });
    }
  }, [sparkId]);

  const clear = useCallback(() => {
    setJob(null);
    setLines([]);
    setPartial("");
    setError(null);
    initialReadJobRef.current = null;
    sinceRef.current = 0;
  }, []);

  return { job, lines, partial, truncated, error, follow, cancel, clear };
}
