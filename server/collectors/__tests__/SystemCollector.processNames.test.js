import test from "node:test";
import assert from "node:assert/strict";

import {
  SystemCollector,
  argv0MatchesInterpreter,
  cmdlineLabel,
  cmdlineModelHint,
  cgroupQualifier,
  redactCmdline,
} from "../SystemCollector.js";

function collector() {
  return new SystemCollector({
    id: "procnames-test",
    name: "Proc Names Test",
    isLocal: true,
    lanIp: "127.0.0.1",
  });
}

/** Point _readHostFile at an in-memory /proc; unknown paths throw ENOENT. */
function stubProcFiles(c, files) {
  c._readHostFile = async (p) => {
    if (Object.hasOwn(files, p)) return files[p];
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  };
}

/** /proc/<pid>/cmdline body: NUL-separated argv. */
function cmdline(...argv) {
  return argv.join("\0");
}

test("cmdlineLabel: -m module and script basename", () => {
  assert.equal(cmdlineLabel(["python3", "-m", "sglang.launch_server", "--host", "0.0.0.0"]), "sglang.launch_server");
  assert.equal(cmdlineLabel(["/venv/bin/python3", "/venv/bin/infinity_emb", "v2"]), "infinity_emb");
  assert.equal(cmdlineLabel(["python3", "-u", "server.py"]), "server.py");
});

test("cmdlineLabel: skips options, including value-taking ones, before the target", () => {
  assert.equal(cmdlineLabel(["python3", "-u", "-X", "utf8", "-m", "foo.bar"]), "foo.bar");
  assert.equal(cmdlineLabel(["python3", "-W", "ignore", "-m", "foo.bar"]), "foo.bar");
});

test("cmdlineLabel: null for inline code, empty or missing targets", () => {
  assert.equal(cmdlineLabel(["python3", "-c", "print(1)"]), null);
  assert.equal(cmdlineLabel(["python3"]), null);
  assert.equal(cmdlineLabel(["python3", "-m"]), null);
  assert.equal(cmdlineLabel(["python3", "--help"]), null);
});

test("cmdlineLabel: node -e/--eval are inline code, -r preloads are skipped", () => {
  assert.equal(cmdlineLabel(["node", "-e", "require('http').listen(3000)"]), null);
  assert.equal(cmdlineLabel(["node", "--eval", "console.log(1)"]), null);
  assert.equal(cmdlineLabel(["node", "-r", "tsconfig-paths/register", "server.js"]), "server.js");
  assert.equal(cmdlineLabel(["node", "--require", "./perf-hooks.js", "server.js"]), "server.js");
});

test("cmdlineLabel: java -cp value skipped, -jar names the jar, main class as-is", () => {
  assert.equal(cmdlineLabel(["java", "-cp", "libs/*:classes", "com.example.Main"]), "com.example.Main");
  assert.equal(cmdlineLabel(["java", "-classpath", "/opt/app/lib/*", "com.example.Main"]), "com.example.Main");
  assert.equal(cmdlineLabel(["java", "-Dx=y", "-jar", "app.jar", "--server.port=8080"]), "app.jar");
  assert.equal(cmdlineLabel(["java", "-jar"]), null);
});

test("argv0MatchesInterpreter: same interpreter family, version suffixes included", () => {
  assert.equal(argv0MatchesInterpreter("python3", "python3"), true);
  assert.equal(argv0MatchesInterpreter("/venv/bin/python3.11", "python3"), true);
  assert.equal(argv0MatchesInterpreter("python", "python3.12"), true);
  assert.equal(argv0MatchesInterpreter("/usr/lib/jvm/bin/java", "java"), true);
  assert.equal(argv0MatchesInterpreter("node", "node"), true);
});

test("argv0MatchesInterpreter: a different process is rejected", () => {
  assert.equal(argv0MatchesInterpreter("nginx", "python3"), false);
  assert.equal(argv0MatchesInterpreter("python3", "node"), false);
  assert.equal(argv0MatchesInterpreter("", "python3"), false);
  assert.equal(argv0MatchesInterpreter(undefined, "python3"), false);
});

test("redactCmdline: --flag value and --flag=value shapes", () => {
  assert.deepEqual(redactCmdline(["python3", "-m", "vllm.entrypoints.openai.api_server", "--api-key", "sk-secret123"]), [
    "python3",
    "-m",
    "vllm.entrypoints.openai.api_server",
    "--api-key",
    "[redacted]",
  ]);
  assert.deepEqual(redactCmdline(["python3", "serve.py", "--hf-token=hf_abcdef"]), ["python3", "serve.py", "--hf-token=[redacted]"]);
  assert.deepEqual(redactCmdline(["python3", "serve.py", "--password", "hunter2", "--port", "8000"]), [
    "python3",
    "serve.py",
    "--password",
    "[redacted]",
    "--port",
    "8000",
  ]);
});

test("redactCmdline: env-style assignments with sensitive names", () => {
  assert.deepEqual(redactCmdline(["docker", "run", "--env", "HUGGING_FACE_HUB_TOKEN=hf_xyz"]), [
    "docker",
    "run",
    "--env",
    "HUGGING_FACE_HUB_TOKEN=[redacted]",
  ]);
  assert.deepEqual(redactCmdline(["python3", "serve.py", "API_KEY=abc"]), ["python3", "serve.py", "API_KEY=[redacted]"]);
});

test("redactCmdline: model and ordinary flags stay readable", () => {
  const argv = ["python3", "-m", "sglang.launch_server", "--model-path", "/models/target", "--served-model-name=qwen", "--port", "8000"];
  assert.deepEqual(redactCmdline(argv), argv);
});

test("cmdlineModelHint: flag priority beats position", () => {
  const argv = [
    "python3",
    "-m",
    "sglang.launch_server",
    "--model-path",
    "/models/target",
    "--served-model-name",
    "qwen4-35b-a3b-nvfp4",
  ];
  assert.equal(cmdlineModelHint(argv), "qwen4-35b-a3b-nvfp4");
});

test("cmdlineModelHint: basename and --flag=value form", () => {
  assert.equal(cmdlineModelHint(["python3", "serve.py", "--model-id", "BAAI/bge-reranker-v2-m3"]), "bge-reranker-v2-m3");
  assert.equal(cmdlineModelHint(["python3", "serve.py", "--model=meta-llama/Llama-3-8B"]), "Llama-3-8B");
  assert.equal(cmdlineModelHint(["python3", "serve.py"]), null);
});

test("cgroupQualifier: systemd unit, container id, nothing", () => {
  assert.equal(cgroupQualifier("0::/system.slice/whisper-server.service"), "whisper-server.service");
  assert.equal(
    cgroupQualifier("12:devices:/docker/e9d6f13bfaea2efa3c7ec59ce0f12f6d5ea833acf8e18e56e27ad9a30a63e03d\n"),
    "container e9d6f13bfaea",
  );
  assert.equal(cgroupQualifier(""), null);
  assert.equal(cgroupQualifier("0::/user.slice/user-1000.slice"), null);
});

test("_resolveProcessIdentity: sglang launcher enriched with the served model name", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/486583/cmdline": cmdline(
      "python3",
      "-m",
      "sglang.launch_server",
      "--model-path",
      "/models/target",
      "--trust-remote-code",
      "--served-model-name",
      "qwen4-35b-a3b-nvfp4",
    ),
    "/proc/486583/cgroup": "0::/docker/e9d6f13bfaea2efa3c7ec59ce0f12f6d5ea833acf8e18e56e27ad9a30a63e03d",
  });
  const identity = await c._resolveProcessIdentity(486583, "python3");
  assert.equal(identity.name, "sglang.launch_server · qwen4-35b-a3b-nvfp4");
  assert.match(identity.cmd, /sglang\.launch_server --model-path \/models\/target/);
});

test("_resolveProcessIdentity: venv script with --model-id (reranker)", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/121216/cmdline": cmdline(
      "/home/simone/devs/reranker/venv-gpu/bin/python3",
      "venv-gpu/bin/infinity_emb",
      "v2",
      "--model-id",
      "BAAI/bge-reranker-v2-m3",
      "--device",
      "cuda",
    ),
  });
  const identity = await c._resolveProcessIdentity(121216, "python3");
  assert.equal(identity.name, "infinity_emb · bge-reranker-v2-m3");
});

test("_resolveProcessIdentity: systemd unit when no model flag is present", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/900/cmdline": cmdline("python3", "/opt/tts/server.py"),
    "/proc/900/cgroup": "0::/system.slice/tts-server.service",
  });
  const identity = await c._resolveProcessIdentity(900, "python3");
  assert.equal(identity.name, "server.py · tts-server.service");
});

test("_resolveProcessIdentity: names that already carry meaning stay untouched", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/490995/cmdline": cmdline("sglang::scheduler"),
    "/proc/119224/cmdline": cmdline("build-cuda/bin/whisper-server"),
  });
  assert.equal(await c._resolveProcessIdentity(490995, "sglang::scheduler"), null);
  assert.equal(await c._resolveProcessIdentity(119224, "build-cuda/bin/whisper-server"), null);
});

test("_resolveProcessIdentity: null when /proc is unreadable", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {});
  assert.equal(await c._resolveProcessIdentity(999, "python3"), null);
});

test("_resolveProcessIdentity: null for a pid that is not a positive integer", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, { "/proc/7/cmdline": cmdline("python3", "-m", "foo.bar") });
  assert.equal(await c._resolveProcessIdentity(0, "python3"), null);
  assert.equal(await c._resolveProcessIdentity(-5, "python3"), null);
  assert.equal(await c._resolveProcessIdentity(7.5, "python3"), null);
  assert.equal(await c._resolveProcessIdentity(Number.NaN, "python3"), null);
  assert.equal(await c._resolveProcessIdentity(undefined, "python3"), null);
});

test("_resolveProcessIdentity: null when the cmdline is not the interpreter nvidia-smi named (PID reuse)", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    // PID 4242 was reported as python3, but the process is now (or belongs to
    // another PID namespace as) a different binary: keep the raw name.
    "/proc/4242/cmdline": cmdline("nginx", "-g", "daemon off;"),
    "/proc/4243/cmdline": cmdline("node", "server.js"),
  });
  assert.equal(await c._resolveProcessIdentity(4242, "python3"), null);
  assert.equal(await c._resolveProcessIdentity(4243, "python3"), null);
});

test("_resolveProcessIdentity: a versioned interpreter is still the same family", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/902/cmdline": cmdline("/venv/bin/python3.12", "serve.py"),
    "/proc/902/cgroup": "0::/system.slice/serve.service",
  });
  const identity = await c._resolveProcessIdentity(902, "python3");
  assert.equal(identity.name, "serve.py · serve.service");
});

test("_resolveProcessIdentity: secrets in the cmdline are redacted before it leaves the host", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/903/cmdline": cmdline(
      "python3",
      "-m",
      "vllm.entrypoints.openai.api_server",
      "--model",
      "meta-llama/Llama-3-8B",
      "--api-key",
      "sk-super-secret",
      "--hf-token=hf_abcdef",
    ),
  });
  const identity = await c._resolveProcessIdentity(903, "python3");
  assert.ok(!identity.cmd.includes("sk-super-secret"));
  assert.ok(!identity.cmd.includes("hf_abcdef"));
  assert.match(identity.cmd, /--api-key \[redacted\]/);
  assert.match(identity.cmd, /--hf-token=\[redacted\]/);
  assert.match(identity.cmd, /--model meta-llama\/Llama-3-8B/);
});

test("_resolveProcessIdentity: bounds the tooltip cmdline", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  stubProcFiles(c, {
    "/proc/901/cmdline": cmdline("python3", "serve.py", "--some-flag", "y".repeat(500)),
    "/proc/901/cgroup": "0::/system.slice/serve.service",
  });
  const identity = await c._resolveProcessIdentity(901, "python3");
  assert.equal(identity.cmd.length, 240);
  assert.ok(identity.cmd.endsWith("…"));
});

test("_enrichProcessIdentities: rewrites cache names in place, keeps unresolvable ones", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => true;
  c.nvidiaComputeAppsCache.set("121216", { pid: 121216, name: "python3", vramMB: 2467, gpuUuid: null });
  c.nvidiaComputeAppsCache.set("490995", { pid: 490995, name: "sglang::scheduler", vramMB: 78619, gpuUuid: null });
  c.nvidiaComputeAppsCache.set("999999", { pid: 999999, name: "python3", vramMB: 1, gpuUuid: null });
  stubProcFiles(c, {
    "/proc/121216/cmdline": cmdline(
      "/home/simone/devs/reranker/venv-gpu/bin/python3",
      "venv-gpu/bin/infinity_emb",
      "v2",
      "--model-id",
      "BAAI/bge-reranker-v2-m3",
    ),
    "/proc/121216/cgroup": "0::/user.slice/user-1000.slice/user@1000.service",
  });
  await c._enrichProcessIdentities();
  assert.equal(c.nvidiaComputeAppsCache.get("121216").name, "infinity_emb · bge-reranker-v2-m3");
  assert.match(c.nvidiaComputeAppsCache.get("121216").cmd, /infinity_emb v2/);
  assert.equal(c.nvidiaComputeAppsCache.get("490995").name, "sglang::scheduler");
  assert.equal(c.nvidiaComputeAppsCache.get("490995").cmd, undefined);
  assert.equal(c.nvidiaComputeAppsCache.get("999999").name, "python3");
});

test("_enrichProcessIdentities: no-op when enrichment is disabled", async () => {
  const c = collector();
  c._canEnrichProcessNames = () => false;
  stubProcFiles(c, { "/proc/7/cmdline": cmdline("python3", "-m", "foo.bar") });
  c.nvidiaComputeAppsCache.set("7", { pid: 7, name: "python3", vramMB: 10, gpuUuid: null });
  await c._enrichProcessIdentities();
  assert.equal(c.nvidiaComputeAppsCache.get("7").name, "python3");
});

test("_topProcesses and _cachedApps carry cmd through", () => {
  const c = collector();
  c.nvidiaComputeAppsCache.set("1", { pid: 1, name: "infinity_emb · bge-reranker-v2-m3", vramMB: 100, gpuUuid: null, cmd: "venv python3" });
  c.nvidiaComputeAppsCache.set("2", { pid: 2, name: "x", vramMB: 5, gpuUuid: null });
  const apps = c._cachedApps();
  assert.equal(apps[0].cmd, "venv python3");
  assert.equal(apps[1].cmd, null);
  const top = c._topProcesses(apps);
  assert.equal(top[0].cmd, "venv python3");
  assert.equal(top[1].cmd, null);
});

test("enrichment fires for a 'remote' spark whose lanIp is this machine (containerised on the monitored host)", async () => {
  // 127.0.0.1 is always one of the host's own addresses, on any platform.
  const c = new SystemCollector({ id: "same-host", name: "Same Host", isLocal: false, lanIp: "127.0.0.1" });
  assert.equal(c._canEnrichProcessNames(), process.platform === "linux");
  if (!c._canEnrichProcessNames()) return; // skip the identity run on non-Linux dev machines
  c._readHostFile = async (p) => {
    if (p === "/proc/500/cmdline") return cmdline("python3", "-m", "foo.bar");
    const err = new Error("ENOENT");
    err.code = "ENOENT";
    throw err;
  };
  const identity = await c._resolveProcessIdentity(500, "python3");
  assert.equal(identity?.name, "foo.bar");
});

test("enrichment stays off for a genuinely remote spark", () => {
  const c = new SystemCollector({ id: "far-spark", name: "Far Spark", isLocal: false, lanIp: "10.99.99.99" });
  assert.equal(c._canEnrichProcessNames(), false);
});
