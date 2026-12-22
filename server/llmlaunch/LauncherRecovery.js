import { setTimeout as delay } from "node:timers/promises";
import { llmProbeHost } from "../collectors/llmHost.js";
import { snapshotDockerRank } from "./DockerRecoveryProbe.js";

const POLL_MS = 15_000;
const OUTAGE_MS = 60_000;
const START_TIMEOUT_MS = 20 * 60_000;
const STOP_TIMEOUT_MS = 16 * 60_000;
const COOLDOWN_MS = 60 * 60_000;
const MAX_RESPONSE_BYTES = 256 * 1024;

async function request(deployment, path, signal, body) {
  const headers = {};
  if (deployment.apiKey) headers.Authorization = `Bearer ${deployment.apiKey}`;
  if (body) headers["Content-Type"] = "application/json";
  return fetch(`${deployment.url}${path}`, {
    method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(body ? 45_000 : 5_000)]),
  });
}

async function readBody(response) {
  let text = "";
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    text += part;
    if (text.length > MAX_RESPONSE_BYTES) throw new Error("model response too large");
  }
  return text;
}

async function health(deployment, signal) {
  try {
    const response = await request(deployment, "/health", signal);
    if (!response.ok) {
      await response.body?.cancel();
      return response.status === 503 || response.status === 500 ? "down" : "unknown";
    }
    if (deployment.backend === "vllm") {
      await response.body?.cancel();
      return "ready";
    }
    const data = JSON.parse(await readBody(response));
    if (data.warming === true) return "warming";
    return (data.status === "ok" || data.ok === true) &&
      (!data.model || data.model === deployment.model) ? "ready" : "unknown";
  } catch (error) {
    // A convincing Docker witness is still required. Unknown HTTP failures
    // (including wrong path/auth) must not accumulate an outage window.
    return ["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(error.cause?.code) || error.name === "TimeoutError"
      ? "down" : "unknown";
  }
}

async function expectedModel(deployment, signal) {
  try {
    const response = await request(deployment, "/v1/models", signal);
    if (!response.ok) {
      await response.body?.cancel();
      return false;
    }
    const data = JSON.parse(await readBody(response)).data;
    return Array.isArray(data) && data.some((row) => row?.id === deployment.model &&
      typeof row.owned_by === "string" && row.owned_by.toLowerCase() === deployment.backend);
  } catch {
    return false;
  }
}

async function verifiedReply(deployment, signal) {
  const { model, backend } = deployment;
  const response = await request(deployment, "/v1/chat/completions", signal, {
    model, messages: [{ role: "user", content: "Reply with just READY." }], max_tokens: 256, stream: true,
    ...(backend === "tensorfold" ? { chat_template_kwargs: { enable_thinking: false } } : { reasoning_effort: "low" }),
  });
  if (!response.ok || !response.headers.get("content-type")?.startsWith("text/event-stream")) {
    await response.body?.cancel();
    return false;
  }
  const frames = (await readBody(response)).replace(/\r\n?/g, "\n").split("\n\n");
  if (frames.pop()?.trim()) return false; // EOF does not dispatch an incomplete SSE event.
  const data = frames.map((frame) => frame.split("\n").filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).replace(/^ /, "")).join("\n")).filter(Boolean);
  if (data.pop()?.trim() !== "[DONE]") return false;
  let replied = false;
  for (const line of data) {
    const chunk = JSON.parse(line);
    if (chunk.error || chunk.model !== model) return false;
    replied ||= Boolean(chunk.choices?.[0]?.delta?.content?.trim());
  }
  return replied;
}

/** Tracks only deployments explicitly started by this dashboard, never orphaned workloads. */
export class LauncherRecovery {
  constructor({ manager, getUnit, apiKey, blocked, record, now = () => performance.now() }) {
    this.manager = manager;
    this.getUnit = getUnit;
    this.apiKey = apiKey;
    this.blocked = blocked;
    this.record = record;
    this.now = now;
    this.targets = new Map();
    this.abort = new AbortController();
  }

  start() {
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.abort.abort();
    for (const target of this.targets.values()) {
      if (target.attempt) {
        this.recordEvent(target, target.attempt, "failed", "error", "Dashboard shut down during recovery; check the launcher before restarting manually.");
        target.attempt = null;
      }
    }
  }

  recovering(id) {
    for (const target of this.targets.values()) {
      if (target.recovering && (id === undefined || target.ids.includes(id))) return true;
    }
    return false;
  }

  canStop(spark, launcher) {
    const target = this.targets.get(spark.id);
    return target?.recovering && target.launcherId === launcher.id;
  }

  stopJob(spark, launcher) {
    const target = this.targets.get(spark.id);
    target.stopRequested = true;
    const active = this.manager.activeJob(spark.id);
    if (active?.action === "stop") {
      return { ok: false, active: this.manager.summary(active),
        error: "Automatic restart cancelled; Stop is already running. Retry Stop if it fails." };
    }
    return this.manager.startJob(spark, launcher, "stop", { cancelRun: target.replacementRun });
  }

  forget(id) {
    for (const target of this.targets.values()) {
      if (target.ids.includes(id) && !target.recovering) this.targets.delete(target.headId);
    }
  }

  onAction(spark, launcher, action) {
    if (action === "attach") return;
    this.forget(spark.id);
    if (action !== "start" || !launcher.recovery) return;
    const job = this.manager.latestJob(spark.id);
    if (!job) return;
    const target = { headId: spark.id, launcherId: launcher.id, job, deadline: this.now() + START_TIMEOUT_MS };
    const deployment = this.deployment(target);
    if (!deployment) {
      this.recordEvent(target, { launcher }, "skipped", "warn",
        "Auto-recovery could not arm: check the monitored API port and configured head/worker topology.");
      return;
    }
    target.ids = deployment.ranks.map(({ unit }) => unit.id);
    target.signature = deployment.signature;
    for (const id of target.ids) this.forget(id);
    this.targets.set(spark.id, target);
  }

  deployment(target) {
    const head = this.getUnit(target.headId);
    const launcher = this.manager.store.get(target.headId, target.launcherId);
    if (head?.platform !== "linux" || head.kind === "nas" || head.workerHeadId || head.llmHost ||
        !launcher?.recovery || !head.llmMonitoring || !head.llmPorts?.includes(launcher.port)) return null;
    const { backend, model, container, workers = [] } = launcher.recovery;
    const ranks = [{ unit: head, container, head: true }];
    if (workers.length) {
      for (const { sparkId, container: name } of workers) {
        const unit = this.getUnit(sparkId);
        if (unit?.platform !== "linux" || unit.kind === "nas" || unit.id === head.id || unit.workerHeadId !== head.id) return null;
        ranks.push({ unit, container: name, head: false });
      }
    }
    // Two units cannot declare the same physical host and port as separate ranks.
    const locations = ranks.map(({ unit }) => unit.isLocal ? ["local"] : [unit.ssh?.host || unit.lanIp, unit.ssh?.port || 22]);
    if (new Set(locations.map((location) => JSON.stringify(location))).size !== ranks.length) return null;
    const host = llmProbeHost(head);
    if (!host) return null;
    const url = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${launcher.port}`;
    const signature = JSON.stringify([url, launcher.dir, launcher.startScript, launcher.stopScript, launcher.recovery,
      ranks.map(({ unit }, i) => [unit.id, unit.ssh?.user, ...locations[i]])]);
    return { backend, model, ranks, head, launcher, url, signature, apiKey: this.apiKey(head, launcher.port) };
  }

  current(target) {
    if (this.abort.signal.aborted || target.stopRequested || this.targets.get(target.headId) !== target) return null;
    const deployment = this.deployment(target);
    return deployment?.signature === target.signature ? deployment : null;
  }

  recordEvent(target, deployment, suffix, severity, message) {
    this.record({ sparkId: target.headId, type: `llm.recovery.${suffix}`, severity, message: `${deployment.launcher.name}: ${message}` });
  }

  async observe(deployment, runToken, witness) {
    return Promise.all(deployment.ranks.map(({ unit, head, container }, i) => snapshotDockerRank(unit, {
      backend: deployment.backend, model: deployment.model, port: deployment.launcher.port, container, head, runToken,
    }, witness?.[i], this.manager.exec)));
  }

  async readyWitness(target, deployment) {
    if (!target.job.recoveryRun || target.job.status === "failed" ||
        !await expectedModel(deployment, this.abort.signal)) return null;
    const ranks = await this.observe(deployment, target.job.recoveryRun);
    return ranks.every((rank, i) => rank?.state === "healthy" && rank.identity !== target.witness?.[i]?.identity) ? ranks : null;
  }

  blockedElsewhere(target) {
    return target.ids.some((id) => this.blocked(id) ||
      (id !== target.headId && this.manager.activeJob(id)) ||
      this.manager.activeJob(id)?.action === "stop");
  }

  async tick() {
    await Promise.all([...this.targets.values()].map(async (target) => {
      if (target.polling || target.failed) return;
      target.polling = true;
      try {
        await this.poll(target);
      } catch (error) {
        // No model writes occur outside recover(); an ambiguous observation only resets the clock.
        target.downSince = undefined;
        if (!this.abort.signal.aborted) console.warn(`[sparkDash] recovery observation failed on ${target.headId}: ${error.name}`);
      } finally {
        target.polling = false;
      }
    }));
  }

  async poll(target) {
    const deployment = this.current(target);
    if (!deployment) {
      if (this.targets.get(target.headId) === target) this.targets.delete(target.headId);
      return;
    }
    const at = this.now();
    if (!target.witness && at >= target.deadline) {
      this.targets.delete(target.headId);
      this.recordEvent(target, deployment, "skipped", "warn",
        "Auto-recovery could not arm: no healthy deployment with matching launcher ownership was observed.");
      return;
    }
    const signal = this.abort.signal;
    if (!target.witness) {
      // Arming is read-only; concurrent inference only blocks an automatic restart.
      if (await health(deployment, signal) === "ready") target.witness = await this.readyWitness(target, deployment);
      return;
    }
    if (this.blockedElsewhere(target) || await health(deployment, signal) !== "down") {
      target.downSince = undefined;
      return;
    }
    if (target.lastDown === undefined || at - target.lastDown > 2 * POLL_MS) target.downSince = at;
    target.lastDown = at;
    target.downSince ??= at;
    if (at - target.downSince < OUTAGE_MS || at < (target.cooldown ?? 0)) return;
    // Reserve all participating units before our final check. Manual start/stop
    // requests share this fence; prior or concurrent intent invalidates the arm.
    if (!this.current(target) || this.blockedElsewhere(target)) return;
    target.recovering = true;
    try {
      if (await health(deployment, signal) !== "down") return;
      const evidence = await this.observe(deployment, target.job.recoveryRun, target.witness);
      if (!evidence.every((rank) => rank?.state === "crashed") || !this.current(target) || this.blockedElsewhere(target)) return;
      await this.recover(target, deployment);
    } finally {
      target.recovering = false;
      target.downSince = undefined;
    }
  }

  async runJob(target, deployment, action) {
    const options = action === "stop" ? { recoveryRun: target.job.recoveryRun } : undefined;
    const result = this.manager.startJob(deployment.head, deployment.launcher, action, options);
    const job = this.manager.latestJob(target.headId);
    if (!result.ok || job?.id !== result.job.id) throw new Error(`could not ${action} registered launcher`);
    if (action === "start") return job;
    const deadline = this.now() + STOP_TIMEOUT_MS;
    while (job.status === "running" && this.now() < deadline) await delay(500, undefined, { signal: this.abort.signal });
    if (job.status !== "completed") throw new Error("registered stop failed");
    return job;
  }

  async recover(target, deployment) {
    const { backend } = deployment;
    target.attempt = deployment;
    this.recordEvent(target, deployment, "started", "warn", backend === "tensorfold"
      ? "Model rank containers exited unexpectedly; attempting one deployment restart"
      : "Serving process crashed inside its running container; attempting one deployment restart");
    let phase = "Stop";
    try {
      await this.runJob(target, deployment, "stop");
      phase = "Start";
      if (!this.current(target) || this.blockedElsewhere(target)) throw new Error("ownership changed");
      target.job = await this.runJob(target, deployment, "start");
      target.replacementRun = target.job.recoveryRun;
      phase = "Stream verification";
      const deadline = this.now() + START_TIMEOUT_MS;
      const signal = this.abort.signal;
      while (this.now() < deadline && this.current(target) && target.job.status !== "failed") {
        if (await health(deployment, signal) === "ready") {
          const witness = await this.readyWitness(target, deployment);
          if (witness) {
            if (!await verifiedReply(deployment, signal) || !this.current(target) || target.job.status === "failed" ||
                !await this.manager.recoveryStartOk(deployment.head, deployment.launcher, target.replacementRun) ||
                !this.current(target) || target.job.status === "failed") break;
            target.witness = witness;
            target.cooldown = this.now() + COOLDOWN_MS;
            this.recordEvent(target, deployment, "completed", "success", "Restart verified by a streamed reply from the expected model");
            return;
          }
        }
        await delay(2_000, undefined, { signal });
      }
      throw new Error("expected model did not complete a streamed reply");
    } catch {
      target.failed = true;
      if (target.attempt) {
        if (target.stopRequested) {
          this.recordEvent(target, deployment, "cancelled", "info", "Auto-recovery cancelled by an operator Stop.");
        } else {
          this.recordEvent(target, deployment, "failed", "error", `${phase} failed; inspect the launcher output and restore manually. Auto-recovery is disarmed until a manual Start.`);
        }
      }
    } finally {
      target.attempt = null;
      target.replacementRun = null;
    }
  }
}
