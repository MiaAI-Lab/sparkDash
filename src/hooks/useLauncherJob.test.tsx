import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readLauncherJob = vi.fn();
vi.mock("../api/client", () => ({
  readLauncherJob: (...a: unknown[]) => readLauncherJob(...a),
  cancelLauncherJob: vi.fn(),
}));

import { isJobGone, useLauncherJob } from "./useLauncherJob";
import type { LauncherJob } from "../api/types";
import { flush, render } from "../testing/render";

const job = (id: string, sparkId = "s1"): LauncherJob => ({
  id,
  sparkId,
  launcherId: "m",
  launcherName: "M",
  action: "start",
  status: "running",
  exitCode: null,
  startedAt: 1,
  finishedAt: null,
  error: null,
});

type Api = ReturnType<typeof useLauncherJob>;

function mount(initialSpark: string) {
  const ref: { api: Api | null } = { api: null };
  function Probe({ sparkId }: { sparkId: string }) {
    ref.api = useLauncherJob(sparkId);
    return null;
  }
  const { root } = render(<Probe sparkId={initialSpark} />);
  return { ref, setSpark: (id: string) => act(() => root.render(<Probe sparkId={id} />)) };
}

describe("isJobGone", () => {
  it("recognises the server's 404 text", () => {
    expect(isJobGone(new Error("Job not found (it may have been replaced by a newer one)"))).toBe(true);
    expect(isJobGone(new Error("HTTP 404"))).toBe(true);
    expect(isJobGone(new Error("HTTP 500"))).toBe(false);
  });
});

describe("useLauncherJob", () => {
  beforeEach(() => {
    readLauncherJob.mockReset();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it("stops polling when the polling read says the job is gone", async () => {
    readLauncherJob.mockResolvedValueOnce({ job: job("j1"), lines: [], partial: "", nextSeq: 0, truncated: false });
    const { ref } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await flush();
    readLauncherJob.mockRejectedValue(new Error("Job not found (it may have been replaced by a newer one)"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(ref.api!.error).toEqual({ code: "JOB_GONE" });
    expect(ref.api!.job?.status).toBe("detached");
    const calls = readLauncherJob.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(readLauncherJob.mock.calls.length).toBe(calls);
  });

  it("keeps retrying on other errors", async () => {
    readLauncherJob.mockResolvedValueOnce({ job: job("j1"), lines: [], partial: "", nextSeq: 0, truncated: false });
    const { ref } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await flush();
    readLauncherJob.mockRejectedValue(new Error("HTTP 500"));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2200);
    });
    expect(ref.api!.error).toEqual({ code: "DISCONNECTED", diagnostic: "HTTP 500" });
    expect(readLauncherJob.mock.calls.length).toBeGreaterThan(3);
  });

  it("keeps a finished job's initial read failure without calling it a retry", async () => {
    readLauncherJob.mockRejectedValue(new Error("HTTP 500"));
    const { ref } = mount("s1");
    act(() => ref.api!.follow({ ...job("j1"), status: "completed", finishedAt: 2 }));
    await flush();
    expect(ref.api!.error).toEqual({ code: "DISCONNECTED", diagnostic: "HTTP 500" });
    const calls = readLauncherJob.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(readLauncherJob.mock.calls.length).toBe(calls);
  });

  it("stops immediately when the initial read says the job is gone", async () => {
    readLauncherJob.mockRejectedValue(new Error("HTTP 404"));
    const { ref } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await flush();
    expect(ref.api!.error).toEqual({ code: "JOB_GONE" });
    expect(ref.api!.job?.status).toBe("detached");
    const calls = readLauncherJob.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(readLauncherJob.mock.calls.length).toBe(calls);
  });

  it("drops a gone job and its status when the Spark changes", async () => {
    readLauncherJob.mockRejectedValueOnce(new Error("HTTP 404"));
    const { ref, setSpark } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await flush();
    expect(ref.api!.error).toEqual({ code: "JOB_GONE" });
    setSpark("s2");
    await flush();
    expect(ref.api!.job).toBeNull();
    expect(ref.api!.lines).toHaveLength(0);
    expect(ref.api!.error).toBeNull();
    expect(readLauncherJob).toHaveBeenCalledTimes(1);
  });

  it("ignores late initial read errors once a poll has succeeded", async () => {
    let rejectInitial!: (error: Error) => void;
    readLauncherJob.mockImplementationOnce(() => new Promise((_, reject) => { rejectInitial = reject; }));
    readLauncherJob.mockResolvedValueOnce({ job: job("j1"), lines: [], partial: "", nextSeq: 0, truncated: false });
    const { ref } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    await act(async () => { rejectInitial(new Error("HTTP 404")); });
    expect(ref.api!.job?.status).toBe("running");
    expect(ref.api!.error).toBeNull();
  });

  it("does not revive a gone job when its initial read returns after polling", async () => {
    let resolveInitial!: (value: { job: LauncherJob; lines: []; partial: string; nextSeq: number; truncated: boolean }) => void;
    readLauncherJob.mockImplementationOnce(() => new Promise((resolve) => { resolveInitial = resolve; }));
    readLauncherJob.mockRejectedValueOnce(new Error("HTTP 404"));
    const { ref } = mount("s1");
    act(() => ref.api!.follow(job("j1")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(800);
    });
    expect(ref.api!.job?.status).toBe("detached");
    await act(async () => {
      resolveInitial({ job: job("j1"), lines: [], partial: "", nextSeq: 0, truncated: false });
      await Promise.resolve();
    });
    expect(ref.api!.job?.status).toBe("detached");
  });
});
