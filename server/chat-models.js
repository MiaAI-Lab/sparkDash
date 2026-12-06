// Configurable Chat model list: the optional picker behind the Chat page.
// Entries are { id, label, port, model }:
//   id    — what the UI and the request body send
//   label — display text, defaults to id
//   port  — required, positive integer (the upstream /v1 base is loopback:port)
//   model — upstream model name, defaults to id
// The list comes from CHAT_MODELS (a JSON array) or, when that is unset, from
// the JSON file named by CHAT_MODELS_JSON_PATH (same array shape). Anything
// unreadable or invalid is skipped/treated as unconfigured: Chat falls back to
// the single port + /v1/models discovery, and never crashes the server.
import fs from "node:fs";

/** Keep only valid entries (id and a numeric port are required). */
export function normalizeChatModels(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const row of value) {
    if (!row || typeof row !== "object") continue;
    const id = typeof row.id === "string" ? row.id.trim() : "";
    if (!id) continue;
    const port = Number(row.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    const label = typeof row.label === "string" && row.label.trim() ? row.label.trim() : id;
    const model = typeof row.model === "string" && row.model.trim() ? row.model.trim() : id;
    out.push({ id, label, port, model });
  }
  return out;
}

export function loadChatModels({ env = process.env, readFile = (p) => fs.readFileSync(p, "utf8") } = {}) {
  const raw = typeof env?.CHAT_MODELS === "string" && env.CHAT_MODELS.trim() ? env.CHAT_MODELS : null;
  if (raw) {
    try {
      return normalizeChatModels(JSON.parse(raw));
    } catch {
      return [];
    }
  }
  const file = typeof env?.CHAT_MODELS_JSON_PATH === "string" ? env.CHAT_MODELS_JSON_PATH.trim() : "";
  if (!file) return [];
  try {
    return normalizeChatModels(JSON.parse(readFile(file)));
  } catch {
    return [];
  }
}

/** The entry the request should use when no id is requested: CHAT_MODEL if it is in the list, else the first entry. */
export function defaultChatModelEntry(models, env = process.env) {
  if (!Array.isArray(models) || models.length === 0) return null;
  const envId = typeof env?.CHAT_MODEL === "string" ? env.CHAT_MODEL.trim() : "";
  if (envId) {
    const match = models.find((m) => m.id === envId);
    if (match) return match;
  }
  return models[0];
}
