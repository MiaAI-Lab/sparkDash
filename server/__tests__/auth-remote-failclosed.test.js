import test from "node:test";
import assert from "node:assert/strict";
import { createAuthMiddleware, authorizeUpgrade } from "../auth.js";
import { inspectStartupPreflight } from "../startupPreflight.js";

function withEnv(vars, fn) {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

function runMiddleware(mw, req) {
  let calledNext = false;
  let status = null;
  let body = null;
  const res = {
    status(s) {
      status = s;
      return this;
    },
    json(b) {
      body = b;
      return this;
    },
  };
  mw(req, res, () => {
    calledNext = true;
  });
  return { calledNext, status, body };
}

test("remote bind with SPARKDASH_ALLOW_OPEN_REMOTE=0 and no token fails closed for GET, mutations, and /ws (#491)", () => {
  withEnv(
    {
      BIND_HOST: "0.0.0.0",
      SPARKDASH_TOKEN: undefined,
      DASHBOARD_TOKEN: undefined,
      SPARKDASH_ALLOW_OPEN_REMOTE: "0",
    },
    () => {
      const mw = createAuthMiddleware();
      for (const method of ["GET", "POST", "PUT", "DELETE"]) {
        const out = runMiddleware(mw, {
          method,
          path: "/api/sparks",
          headers: { host: "10.0.0.5:5555" },
        });
        assert.equal(out.calledNext, false, `${method} must be refused`);
        assert.equal(out.status, 403, `${method} must return 403`);
      }
      assert.equal(
        authorizeUpgrade({ headers: { host: "10.0.0.5:5555" }, url: "/ws" }),
        false,
        "WebSocket upgrade must fail closed on remote bind without a token when ALLOW_OPEN_REMOTE=0"
      );
    }
  );
});

test("whitespace-only SPARKDASH_TOKEN is treated as unconfigured by startup preflight (#491)", () => {
  withEnv(
    {
      SPARKDASH_TOKEN: "   \t  ",
      DASHBOARD_TOKEN: undefined,
      SPARKDASH_ALLOW_OPEN_REMOTE: "0",
    },
    () => {
      const preflight = inspectStartupPreflight("0.0.0.0");
      assert.equal(preflight.authMode, "required-missing");
      assert.equal(preflight.fatal, true);
    }
  );
});
