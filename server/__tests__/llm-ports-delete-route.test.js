/**
 * DELETE /api/sparks/:id/llm-ports/:port allows removing any port (including
 * index 0) as long as at least one port remains configured, and rejects
 * removing the last remaining port.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { isolatedConfigEnv } from "./isolatedEnv.js";

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

test("DELETE /api/sparks/:id/llm-ports/:port can remove index 0 when another port remains, but never the last port", async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "sparkdash-llm-ports-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const sparksPath = path.join(tmp, "sparks.json");
  await writeFile(
    sparksPath,
    JSON.stringify({
      sparks: [
        {
          id: "spark-1",
          name: "Spark 1",
          host: "127.0.0.1",
          local: true,
          llmPorts: [11434, 18889],
        },
      ],
    }) + "\n"
  );

  const port = await freePort();
  const child = spawn(process.execPath, ["server/index.js"], {
    cwd: path.resolve(import.meta.dirname, "../.."),
    env: {
      ...process.env,
      ...isolatedConfigEnv(tmp),
      BIND_HOST: "127.0.0.1",
      PORT: String(port),
      SPARKDASH_TOKEN: "",
      SPARKS_JSON_PATH: sparksPath,
      SETTINGS_JSON_PATH: path.join(tmp, "settings.json"),
      SPARKS_SECRETS_PATH: path.join(tmp, "sparks-secrets.json"),
      SECRETS_KEY_PATH: path.join(tmp, ".secrets-key"),
      LLM_DAILY_JSON_PATH: path.join(tmp, "llm-daily.json"),
      LLM_TOKEN_JSON_PATH: path.join(tmp, "llm-token-totals.json"),
      FLEET_ENERGY_JSON_PATH: path.join(tmp, "fleet-energy.json"),
      FLEET_ENERGY_MONTHLY_JSON_PATH: path.join(tmp, "fleet-energy-monthly.json"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(() => child.kill("SIGTERM"));

  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  await Promise.race([
    new Promise((resolve) => {
      const check = () => (output.includes("server listening") ? resolve() : setTimeout(check, 10));
      check();
    }),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`server did not start:\n${output}`)), 3_000)
    ),
  ]);
  const base = `http://127.0.0.1:${port}`;

  // Removing index 0 (11434) succeeds when 18889 remains.
  const removeFirst = await fetch(`${base}/api/sparks/spark-1/llm-ports/11434`, {
    method: "DELETE",
  });
  assert.equal(removeFirst.status, 200);
  const firstBody = await removeFirst.json();
  assert.deepEqual(firstBody.llmPorts, [18889]);

  // Removing the last remaining port (18889) is rejected with 400.
  const removeLast = await fetch(`${base}/api/sparks/spark-1/llm-ports/18889`, {
    method: "DELETE",
  });
  assert.equal(removeLast.status, 400);
  const lastBody = await removeLast.json();
  assert.match(lastBody.error, /last LLM port/i);
});
