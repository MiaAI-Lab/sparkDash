/**
 * Entry-gate fail-closed invariants (deep-audit 2026-12, records
 * compose-ships-fail-open-remote-with-misleading-fail-closed-comment and
 * sparkdash-auth-whitespace-token-preflight-desync).
 *
 * The promise, in one line: on a non-loopback bind, mutations and the
 * WebSocket telemetry stream are refused without a configured token, in
 * EVERY SPARKDASH_ALLOW_OPEN_REMOTE state — that switch governs GETs only.
 * And the startup preflight must agree with the request gate on what counts
 * as a configured token: a whitespace-only SPARKDASH_TOKEN is not one.
 */
import { test } from "node:test";
import { strict as assert } from "node:assert";
import { createAuthMiddleware, authorizeUpgrade, configuredToken } from "../auth.js";
import { evaluateStartupPreflight, inspectStartupPreflight } from "../startupPreflight.js";

const ENV_KEYS = ["SPARKDASH_TOKEN", "DASHBOARD_TOKEN", "BIND_HOST", "SPARKDASH_ALLOW_OPEN_REMOTE"];

function withEnv(env, fn) {
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  try {
    for (const k of ENV_KEYS) {
      if (env[k] == null) delete process.env[k];
      else process.env[k] = env[k];
    }
    return fn();
  } finally {
    for (const k of ENV_KEYS) {
      if (saved[k] == null) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

/** Run the real middleware; return "pass" or the refused status. */
function middlewareOutcome(request) {
  let outcome = "pass";
  createAuthMiddleware()(request, {
    status: (code) => ({ json: () => { outcome = code; } }),
  }, () => {});
  return outcome;
}

function req({ method = "GET", path = "/api/sparks", bearer } = {}) {
  return { method, path, headers: bearer ? { authorization: `Bearer ${bearer}` } : {} };
}

test("remote bind + no token: mutations 403 at request time in every ALLOW_OPEN_REMOTE state", () => {
  for (const allow of [undefined, "", "1", "0"]) {
    withEnv({ SPARKDASH_TOKEN: undefined, BIND_HOST: "0.0.0.0", SPARKDASH_ALLOW_OPEN_REMOTE: allow }, () => {
      const label = `ALLOW_OPEN_REMOTE=${JSON.stringify(allow)}`;
      assert.equal(middlewareOutcome(req({ method: "POST" })), 403, `POST ${label}`);
      assert.equal(middlewareOutcome(req({ method: "DELETE", path: "/api/sparks/s1/storage/delete" })), 403, `DELETE ${label}`);
      assert.equal(authorizeUpgrade(req({ path: "/ws" })), false, `ws upgrade ${label}`);
    });
  }
});

test("remote bind + no token: GET behavior is what SPARKDASH_ALLOW_OPEN_REMOTE governs", () => {
  for (const allow of [undefined, "", "1"]) {
    withEnv({ SPARKDASH_TOKEN: undefined, BIND_HOST: "0.0.0.0", SPARKDASH_ALLOW_OPEN_REMOTE: allow }, () => {
      // Open-remote mode still serves tokenless GETs (documented behavior).
      assert.equal(middlewareOutcome(req()), "pass", `GET passes with ALLOW_OPEN_REMOTE=${JSON.stringify(allow)}`);
    });
  }
  withEnv({ SPARKDASH_TOKEN: undefined, BIND_HOST: "0.0.0.0", SPARKDASH_ALLOW_OPEN_REMOTE: "0" }, () => {
    assert.equal(middlewareOutcome(req()), 403, "GET blocked when ALLOW_OPEN_REMOTE=0");
  });
});

test("loopback local-trust and tokened remote access are unchanged", () => {
  withEnv({ SPARKDASH_TOKEN: undefined, BIND_HOST: "127.0.0.1" }, () => {
    assert.equal(middlewareOutcome(req({ method: "POST" })), "pass", "loopback mutation stays local-trust");
    assert.equal(authorizeUpgrade(req({ path: "/ws" })), true, "loopback ws stays local-trust");
  });
  withEnv({ SPARKDASH_TOKEN: "s3cret", BIND_HOST: "0.0.0.0" }, () => {
    assert.equal(middlewareOutcome(req({ method: "POST" })), 401, "tokened remote rejects missing bearer");
    assert.equal(middlewareOutcome(req({ method: "POST", bearer: "s3cret" })), "pass", "tokened remote admits correct bearer");
    assert.equal(authorizeUpgrade(req({ path: "/ws" })), false, "tokened remote ws requires the token");
  });
});

test("a whitespace-only token is NOT a configured token anywhere", () => {
  withEnv({ SPARKDASH_TOKEN: "   ", BIND_HOST: "0.0.0.0" }, () => {
    assert.equal(configuredToken(), "", "gate normalizes whitespace away");
    // Same at the request gate as with no token at all:
    assert.equal(middlewareOutcome(req({ method: "POST" })), 403, "mutation refused");
    assert.equal(authorizeUpgrade(req({ path: "/ws" })), false, "ws refused");
    // And the startup preflight must no longer report 'bearer' for it:
    const open = evaluateStartupPreflight({
      bindHost: "0.0.0.0",
      tokenConfigured: Boolean(configuredToken()),
      allowOpenRemote: true,
      configWritable: true,
      secretsKey: { present: true },
      sshIdentity: { configured: true },
      localCollectors: { available: true },
    });
    assert.equal(open.fatal, false);
    assert.equal(open.authMode, "open-remote", "reported honestly, not 'bearer'");
    assert.ok(open.warnings.length === 1);
    const strict = evaluateStartupPreflight({
      bindHost: "0.0.0.0",
      tokenConfigured: Boolean(configuredToken()),
      allowOpenRemote: false,
      configWritable: true,
      secretsKey: { present: true },
      sshIdentity: { configured: true },
      localCollectors: { available: true },
    });
    assert.equal(strict.fatal, true, "fail-closed mode refuses to start on a whitespace token");
  });
});

test("inspectStartupPreflight reads the same predicate as the gate", () => {
  withEnv({ SPARKDASH_TOKEN: "   ", DASHBOARD_TOKEN: undefined, BIND_HOST: "0.0.0.0", SPARKDASH_ALLOW_OPEN_REMOTE: "0" }, () => {
    const p = inspectStartupPreflight("0.0.0.0");
    assert.equal(p.fatal, true, "whitespace token must not sail past the fail-closed startup gate");
    assert.match(p.errors.join(" "), /requires SPARKDASH_TOKEN/);
  });
});

test("compose files ship the fail-closed default for SPARKDASH_ALLOW_OPEN_REMOTE", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
  for (const file of ["docker-compose.yml", "docker-compose.image.yml", "docker-compose.dev.yml"]) {
    const compose = fs.readFileSync(path.join(root, file), "utf8");
    assert.match(compose, /SPARKDASH_ALLOW_OPEN_REMOTE=\$\{SPARKDASH_ALLOW_OPEN_REMOTE:-0\}/, `${file}: fail-closed default`);
    assert.doesNotMatch(compose, /non-loopback binds fail closed/, `${file}: no stale fail-closed-in-name-only comment`);
  }
});
