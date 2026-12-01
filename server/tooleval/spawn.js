/**
 * Tool Eval process spawn. LLM launchers stay blocked on Windows units
 * (`defaultSpawn` throws); Tool Eval uses a Windows-safe encoded command
 * and the same SSH transport as Linux, without that throw.
 */
import { spawn } from "child_process";
import { defaultSpawn } from "../llmlaunch/LauncherManager.js";
import { sshCommandSpec } from "../collectors/ssh.js";

export function toolEvalSpawn(spark, cmd, opts = {}) {
  if (spark?.isLocal || spark?.platform !== "windows") {
    return defaultSpawn(spark, cmd, opts);
  }
  const stdio = [opts.stdin ? "pipe" : "ignore", "pipe", "pipe"];
  const spec = sshCommandSpec(spark, {
    remoteArgv: [cmd],
    multiplex: false,
    extraSshArgs: ["-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=4"],
  });
  return spawn(spec.file, spec.args, { env: spec.env, stdio, detached: true });
}
