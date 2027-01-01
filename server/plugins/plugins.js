import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import express from "express";

const API_VERSION = 1;
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const MAX_TEXT = 40;
const LOAD_TIMEOUT_MS = 10_000;

/** Its message is shown in Settings; every other error is only written to the server log. */
class PluginError extends Error {}

export function pluginsEnabled(env = process.env) {
  return env.PLUGINS_ENABLED === "1";
}

const notFound = (_req, res) => res.status(404).json({ error: "Not found" });

/** Real path of `file` inside `root`, or null when it does not exist. Links that lead out of `root` are refused. */
async function resolveInside(root, file) {
  let target;
  try {
    target = await fs.realpath(path.join(root, file));
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  if (!target.startsWith(root + path.sep)) throw new PluginError(`${file} leads outside its folder`);
  return target;
}

/** resolveInside for a page file; what is hidden below `root` is refused too, also behind a link. */
async function resolvePageFile(root, file) {
  const target = await resolveInside(root, file);
  if (target && path.relative(root, target).split(path.sep).some((part) => part.startsWith("."))) {
    throw new PluginError(`${file} leads to a hidden file`);
  }
  return target;
}

function readManifest(text, folder) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new PluginError("plugin.json is not valid JSON");
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new PluginError("plugin.json must contain one object");
  }
  const { name, title, icon = null, order = 0, apiVersion } = manifest;
  if (apiVersion !== API_VERSION) throw new PluginError(`apiVersion must be ${API_VERSION}`);
  if (typeof name !== "string" || !NAME_PATTERN.test(name)) {
    throw new PluginError(`name must be 1-${MAX_TEXT} characters: a-z, 0-9 and -`);
  }
  if (name !== folder) throw new PluginError("name must be the same as the folder name");
  if (typeof title !== "string" || !title.trim() || title.length > MAX_TEXT || /[\u0000-\u001f\u007f-\u009f]/.test(title)) {
    throw new PluginError(`title must be 1-${MAX_TEXT} characters`);
  }
  if (icon !== null && (typeof icon !== "string" || icon.length > MAX_TEXT)) throw new PluginError("icon must be a short text");
  if (!Number.isSafeInteger(order)) throw new PluginError("order must be a whole number");
  return { name, title: title.trim(), icon, order };
}

/** Runs the plugin's register(); its router is only handed out once that has succeeded. */
async function startServer(file, { name, getSparks, timeoutMs }) {
  const router = express.Router();
  const start = async () => {
    const { register } = await import(pathToFileURL(file).href);
    if (typeof register !== "function") throw new PluginError("index.js does not export register()");
    await register({
      router,
      getSparks: () => structuredClone(getSparks()),
      log: (...args) => console.log(`[plugin:${name}]`, ...args),
    });
  };
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new PluginError(`index.js did not start within ${timeoutMs / 1000} s`)), timeoutMs);
  });
  try {
    await Promise.race([start(), timeout]);
  } finally {
    clearTimeout(timer);
  }
  return router;
}

function servePage(root) {
  const serve = express.static(root, { dotfiles: "deny" });
  return async (req, res, next) => {
    try {
      const file = decodeURIComponent(req.path.endsWith("/") ? `${req.path}index.html` : req.path);
      if (!(await resolvePageFile(root, file))) return notFound(req, res);
    } catch {
      return notFound(req, res);
    }
    serve(req, res, next);
  };
}

/** Mounts the plugin routes at once; load() fills them. While plugins are off nothing is read and every route is a 404. */
export function registerPluginRoutes(app, { dir, getSparks, enabled = pluginsEnabled(), timeoutMs = LOAD_TIMEOUT_MS }) {
  const api = express.Router();
  const pages = express.Router();
  let plugins = [];
  if (enabled) {
    api.get("/", (_req, res) => res.set("Cache-Control", "no-store").json({ plugins }));
    pages.get("/sparkdash.js", (_req, res) => res.sendFile("pageHelper.js", { root: import.meta.dirname }));
  }
  app.use("/api/plugins", api, notFound);
  app.use("/plugin-files", pages, notFound);

  async function loadPlugin(base, entry) {
    const plugin = { name: entry.name, title: entry.name, icon: null, order: 0, page: false, error: null };
    try {
      if (entry.isSymbolicLink()) throw new PluginError("the plugin folder must not be a symbolic link");
      const root = path.join(base, entry.name);
      const pageRoot = path.join(root, "page");
      const manifest = await resolveInside(root, "plugin.json");
      if (!manifest) throw new PluginError("plugin.json is missing");
      Object.assign(plugin, readManifest(await fs.readFile(manifest, "utf8"), entry.name));
      const page = await resolvePageFile(pageRoot, "index.html");
      const server = await resolveInside(root, "index.js");
      if (!page && !server) throw new PluginError("there is no page/index.html and no index.js");
      if (server) {
        const router = await startServer(server, { name: plugin.name, getSparks, timeoutMs });
        api.use(`/${plugin.name}`, router, (err, _req, res, next) => {
          console.error(`[plugin:${plugin.name}] request failed:`, err);
          if (res.headersSent) return next(err);
          if (Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
            return res.status(err.status).json({ error: `Plugin ${plugin.name} refused the request` });
          }
          res.status(500).json({ error: `Plugin ${plugin.name} failed` });
        });
      }
      if (page) pages.use(`/${plugin.name}`, servePage(pageRoot));
      plugin.page = Boolean(page);
      console.log(`[plugins] ${plugin.name} is running`);
    } catch (err) {
      const known = err instanceof PluginError;
      plugin.error = known ? err.message : "could not be started, see the server log";
      console.error(`[plugins] ${entry.name} was skipped:`, known ? err.message : err);
    }
    return plugin;
  }

  return {
    enabled,
    async load() {
      if (!enabled) return;
      try {
        const base = await fs.realpath(dir);
        const entries = (await fs.readdir(base, { withFileTypes: true }))
          .filter((entry) => !entry.name.startsWith(".") && (entry.isDirectory() || entry.isSymbolicLink()));
        plugins = (await Promise.all(entries.map((entry) => loadPlugin(base, entry))))
          .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
      } catch (err) {
        if (err.code !== "ENOENT") console.error("[plugins] the plugin folder cannot be read:", err.message);
      }
    },
  };
}
