/**
 * Destination aliases: the operator's statement that an address a session
 * sends to belongs to one Spark card's LLM port.
 *
 * An entry is `{ baseUrl, modelPrefix?, sparkId, port }`. Matching is on the
 * address after one canonical form, plus the model prefix when the entry names
 * one; a provider label is never consulted, so renaming a model or a provider
 * cannot silently move a row. The Pi binding (`piTarget`) stays readable as the
 * legacy rule and is not an alias entry.
 */
import { canonicalDestinationUrl, isCleanDestinationUrl } from "./destinationUrl.js";

export const ALIAS_MAX_ENTRIES = 50;
const REQUIRED = ["baseUrl", "sparkId", "port"];
const OPTIONAL = ["modelPrefix"];
const PREFIX_MAX = 200;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isText = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max
  && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);

function sparkPorts(sparks) {
  const map = new Map();
  for (const spark of sparks || []) {
    if (!spark?.id) continue;
    map.set(spark.id, new Set((spark.llmPorts || []).map(Number).filter((port) => Number.isInteger(port))));
  }
  return map;
}

/**
 * Read-path validation. Never throws: a hand-edited config must not break the
 * dashboard. Returns the usable entries, the structural errors (which reject the
 * whole table) and the warnings (which only cost the affected entry a match).
 */
export function readAliases(raw, sparks = []) {
  const key = JSON.stringify(raw ?? null);
  if (raw === undefined || raw === null) return { key, present: false, entries: [], errors: [], warnings: [] };
  if (!Array.isArray(raw)) return { key, present: true, entries: [], errors: ["destination alias table is not a list"], warnings: [] };
  const ports = sparkPorts(sparks);
  const entries = [];
  const errors = [];
  const warnings = [];
  raw.slice(0, ALIAS_MAX_ENTRIES).forEach((entry, index) => {
    const at = `destination alias entry ${index}`;
    if (!isObject(entry)) return errors.push(`${at} is not an object`);
    const keys = Object.keys(entry);
    if (REQUIRED.some((name) => !Object.hasOwn(entry, name))) return errors.push(`${at} is missing a required field`);
    if (keys.some((name) => !REQUIRED.includes(name) && !OPTIONAL.includes(name))) return errors.push(`${at} has an unknown field`);
    if (!isCleanDestinationUrl(entry.baseUrl)) return errors.push(`${at} base URL is not an absolute URL without userinfo or query`);
    const port = Number(entry.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return errors.push(`${at} port is invalid`);
    if (!isText(entry.sparkId, 64) || !ports.has(entry.sparkId)) return errors.push(`${at} names a card that is not configured`);
    if (!ports.get(entry.sparkId).has(port)) return errors.push(`${at} port is not a monitored LLM port of that card`);
    if (Object.hasOwn(entry, "modelPrefix") && !isText(entry.modelPrefix, PREFIX_MAX)) {
      return errors.push(`${at} model prefix is invalid`);
    }
    // Paths are compared literally, so an entry without one cannot match a
    // provider address, which always carries a path such as `/v1`.
    if (new URL(entry.baseUrl).pathname === "" || new URL(entry.baseUrl).pathname === "/") {
      warnings.push(`${at} path differs from every known provider base URL; add the provider's path (for example /v1)`);
    }
    entries.push({
      baseUrl: canonicalDestinationUrl(entry.baseUrl),
      modelPrefix: Object.hasOwn(entry, "modelPrefix") ? entry.modelPrefix : "",
      sparkId: entry.sparkId,
      port,
    });
  });
  if (raw.length > ALIAS_MAX_ENTRIES) errors.push(`destination alias table has more than ${ALIAS_MAX_ENTRIES} entries`);
  return { key, present: true, entries, errors, warnings };
}

/**
 * Write-path validation: the same rules, but a bad entry is refused instead of
 * ignored, and the message names the entry.
 */
export function normalizeAliases(raw, { sparks = [] } = {}) {
  if (raw === undefined || raw === null) return null;
  const table = readAliases(raw, sparks);
  if (table.errors.length > 0) throw badRequest(table.errors[0]);
  return table.entries.map((entry) => ({
    baseUrl: entry.baseUrl,
    ...(entry.modelPrefix ? { modelPrefix: entry.modelPrefix } : {}),
    sparkId: entry.sparkId,
    port: entry.port,
  }));
}

function badRequest(message) {
  const err = new Error(`Invalid destination alias: ${message}`);
  err.status = 400;
  return err;
}
