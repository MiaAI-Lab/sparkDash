import fs from "fs";
import { SPARKS_JSON_PATH, LLM_PORT } from "../config.js";
import { loadSecrets, saveSecrets } from "../secretsStore.js";
import { atomicWrite, quarantineCorrupt } from "../util/atomicWrite.js";
import { isValidSparkId, normalizeSshPort, NAS_UPS_NAME_RE } from "../validate.js";
import { NAS_DEFAULTS } from "../collectors/NasProbe.js";
import { llmProbeHost } from "../collectors/llmHost.js";

/**
 * SparkRegistry — loads, persists, and emits change events for the Spark list.
 * Single source of truth for `sparks.json`.
 *
 * SSH passwords / LLM API keys:
 *  - Never written to sparks.json
 *  - Never returned by public API helpers (hasPassword / llmApiKeyPorts only)
 *  - Held in memory for SSH collectors / LLM probes
 *  - Encrypted at rest in config/sparks-secrets.json (survives Docker restart)
 */
/**
 * Normalize the optional Mac agent endpoint. `null` (or a block with nothing
 * usable in it) keeps the SSH transport for a mac unit.
 * @param {unknown} value
 */
export function normalizeMacAgent(value) {
  if (!value || typeof value !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (value);
  const url = String(row.url || "").trim();
  const host = String(row.host || "").trim();
  const port = Number.parseInt(String(row.port ?? ""), 10);
  const usablePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
  if (!url && !host && !usablePort) return null;
  const controlPort = Number(row.controlPort);
  return { url: url || null, host: host || null, port: usablePort,
    ...(Number.isInteger(controlPort) && controlPort > 0 && controlPort <= 65535 ? { controlPort } : {}) };
}

/**
 * Normalize per-unit NAS options (kind "nas"). Missing or out-of-range values
 * fall back to NAS_DEFAULTS; thresholds keep warn below critical.
 * @param {unknown} value
 */
export function normalizeNasOptions(value) {
  const row = value && typeof value === "object" ? /** @type {Record<string, unknown>} */ (value) : {};
  const int = (v, lo, hi, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= lo && n <= hi ? Math.round(n) : fallback;
  };
  const d = NAS_DEFAULTS;
  const upsName = typeof row.upsName === "string" ? row.upsName.trim() : "";
  const pair = (warnKey, critKey, lo, hi) => {
    let warn = int(row[warnKey], lo, hi, d[warnKey]);
    let crit = int(row[critKey], lo, hi, d[critKey]);
    if (warn >= crit) [warn, crit] = [d[warnKey], d[critKey]];
    return [warn, crit];
  };
  const [hddWarnC, hddCriticalC] = pair("hddWarnC", "hddCriticalC", 30, 80);
  const [ssdWarnC, ssdCriticalC] = pair("ssdWarnC", "ssdCriticalC", 40, 100);
  return {
    // null = no per-unit override: the POLL_INTERVAL_DRIVES default applies.
    drivePollSeconds: int(row.drivePollSeconds, 15, 3600, null),
    smartctl: row.smartctl !== false,
    upsMonitoring: row.upsMonitoring !== false,
    upsName: upsName && NAS_UPS_NAME_RE.test(upsName) ? upsName : null,
    hddWarnC,
    hddCriticalC,
    ssdWarnC,
    ssdCriticalC,
    ssdLifeWarnPct: int(row.ssdLifeWarnPct, 1, 50, d.ssdLifeWarnPct),
  };
}

export class SparkRegistry {
  constructor() {
    this._sparks = [];
    /** @type {Map<string, string>} sparkId -> password */
    this._passwords = new Map();
    /** @type {Map<string, Record<string, string>>} sparkId -> { portStr -> apiKey } */
    this._llmApiKeys = new Map();
    this._listeners = new Set();
    this._load();
  }

  // ─── Accessors ──────────────────────────────────────────
  get sparks() {
    return this._sparks.map((s) => this._withSecrets(s));
  }

  /** Public-safe list (no secrets). */
  get publicSparks() {
    return this._sparks.map((s) => this.toPublic(s));
  }

  get sparkIds() {
    return this._sparks.map((s) => s.id);
  }

  /** Units that count toward fleet energy: a NAS has no measured or modelled power. */
  get energySparkIds() {
    return this._sparks.filter((s) => s.kind !== "nas").map((s) => s.id);
  }

  /** Find a Spark by ID (includes in-memory secrets if present). */
  getSpark(id) {
    const s = this._sparks.find((s) => s.id === id) || null;
    return s ? this._withSecrets(s) : null;
  }

  /** Redact secrets for API responses. */
  toPublic(spark) {
    if (!spark) return spark;
    const ssh = { ...(spark.ssh || {}) };
    delete ssh.password;
    // Always expose whether a secret is available (for Edit UI after restart)
    if (ssh.auth === "pass" || this._passwords.has(spark.id)) {
      ssh.hasPassword = this._passwords.has(spark.id);
    }
    const { llmApiKeys: _drop, ...rest } = spark;
    return {
      ...rest,
      ssh,
      llmApiKeyPorts: this.llmApiKeyPorts(spark.id),
    };
  }

  // ─── CRUD ───────────────────────────────────────────────
  /** Add a new Spark. Throws if ID already exists or is malformed. */
  addSpark(config) {
    if (!config.id) throw new Error("Spark config must have an 'id'");
    if (!isValidSparkId(config.id)) {
      throw new Error(
        "Invalid Spark id: allowed characters are a-z A-Z 0-9 . _ -, length 1–64, and reserved names are not allowed"
      );
    }
    if (this.getSpark(config.id)) throw new Error(`Spark ${config.id} already exists`);
    const spark = this._normalizeConfig(config);
    const nextSparks = [...this._sparks, spark];
    this._save(nextSparks);
    try {
      this._storePassword(spark.id, config?.ssh?.password);
    } catch (err) {
      this._save(this._sparks);
      throw err;
    }
    this._sparks = nextSparks;
    this._emit("add", this._withSecrets(spark));
    return this._withSecrets(spark);
  }

  /**
   * Persist the last-seen MAC for the WoL NIC (enP7s7). No-op if unchanged.
   * Does not overwrite a user macAddress override.
   * @param {string} id
   * @param {string} mac
   * @returns {object | null} updated public spark, or null if unchanged / missing
   */
  noteDetectedMac(id, mac) {
    const idx = this._sparks.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    const clean = String(mac || "")
      .trim()
      .toLowerCase();
    if (!/^([0-9a-f]{2}[:\-]){5}[0-9a-f]{2}$/.test(clean)) return null;
    const prev = this._sparks[idx];
    if (prev.detectedMacAddress === clean) return null;
    const nextSparks = [...this._sparks];
    nextSparks[idx] = this._normalizeConfig({ ...prev, detectedMacAddress: clean });
    this._save(nextSparks);
    this._sparks = nextSparks;
    this._emit("update", this._withSecrets(this._sparks[idx]));
    return this.toPublic(this._sparks[idx]);
  }

  /** Update an existing Spark by ID. Does not allow changing `id`. */
  updateSpark(id, updates) {
    const idx = this._sparks.findIndex((s) => s.id === id);
    if (idx === -1) throw new Error(`Spark ${id} not found`);

    // Client cannot set detectedMacAddress (auto from enP7s7 only)
    const { id: _ignoreId, detectedMacAddress: _ignoreDetected, ...rawUpdates } =
      updates || {};
    const prev = this._sparks[idx];

    /** @type {Record<string, unknown>} */
    const safeUpdates = { ...rawUpdates };

    // Null / invalid role must not clobber a persisted role. Otherwise
    // normalize falls through to workerNode and can flip worker → standalone
    // when the patch omits workerNode (common for partial updates).
    if (Object.prototype.hasOwnProperty.call(safeUpdates, "role")) {
      const normalized = this._coerceRole(safeUpdates.role);
      if (normalized) safeUpdates.role = normalized;
      else delete safeUpdates.role;
    }

    // workerNode-only patches: keep role in sync (legacy clients / partial API).
    if (
      Object.prototype.hasOwnProperty.call(safeUpdates, "workerNode") &&
      !Object.prototype.hasOwnProperty.call(safeUpdates, "role")
    ) {
      if (safeUpdates.workerNode) safeUpdates.role = "worker";
    }

    // Merge ssh carefully so we don't drop auth fields
    let mergedSsh = prev.ssh;
    let passwordUpdate;
    let hasPasswordUpdate = false;
    if (safeUpdates.ssh) {
      mergedSsh = { ...prev.ssh, ...safeUpdates.ssh };
      if (Object.prototype.hasOwnProperty.call(safeUpdates.ssh, "password")) {
        passwordUpdate = safeUpdates.ssh.password;
        hasPasswordUpdate = true;
      }
      delete mergedSsh.password;
    }

    const updated = {
      ...prev,
      ...safeUpdates,
      id, // never overwrite id
      ssh: mergedSsh,
    };
    const nextSparks = [...this._sparks];
    nextSparks[idx] = this._normalizeConfig(updated);
    // Secrets belong to the host they were entered for. LLM keys also reach a
    // remote unit's SSH host, through the bench tunnel.
    const sshTarget = (s) => [s.isLocal, s.ssh.user, s.ssh.host || s.lanIp].join(" ");
    const llmTarget = (s) => [llmProbeHost(s), !s.isLocal && (s.ssh.host || s.lanIp)].join(" ");
    const prevPasswords = this._passwords;
    const prevLlmApiKeys = this._llmApiKeys;
    this._save(nextSparks);
    try {
      if (sshTarget(nextSparks[idx]) !== sshTarget(prev)) this._storePassword(id, "");
      if (llmTarget(nextSparks[idx]) !== llmTarget(prev)) this.pruneLlmApiKeys(id, []);
      if (hasPasswordUpdate) this._storePassword(id, passwordUpdate);
    } catch (err) {
      this._save(this._sparks);
      // The unit is back on its old host, so its secrets come back too.
      if (this._passwords !== prevPasswords || this._llmApiKeys !== prevLlmApiKeys) {
        this._saveSecrets(prevPasswords, prevLlmApiKeys);
        this._passwords = prevPasswords;
        this._llmApiKeys = prevLlmApiKeys;
      }
      throw err;
    }
    this._sparks = nextSparks;
    this._emit("update", this._withSecrets(this._sparks[idx]));
    return this._withSecrets(this._sparks[idx]);
  }

  /** Remove a Spark by ID. Returns removed Spark or null. */
  removeSpark(id) {
    const idx = this._sparks.findIndex((s) => s.id === id);
    if (idx === -1) return null;
    const removed = this._sparks[idx];
    const nextSparks = this._sparks.filter((s) => s.id !== id);
    const nextPasswords = new Map(this._passwords);
    const nextLlmApiKeys = new Map(this._llmApiKeys);
    const passwordChanged = nextPasswords.delete(id);
    const llmKeysChanged = nextLlmApiKeys.delete(id);
    const secretsChanged = passwordChanged || llmKeysChanged;
    this._save(nextSparks);
    try {
      if (secretsChanged) this._saveSecrets(nextPasswords, nextLlmApiKeys);
    } catch (err) {
      this._save(this._sparks);
      throw err;
    }
    this._sparks = nextSparks;
    this._passwords = nextPasswords;
    this._llmApiKeys = nextLlmApiKeys;
    this._emit("remove", removed);
    return this.toPublic(removed);
  }

  /**
   * Reorder Sparks. `orderedIds` is the full desired id sequence.
   * Unknown ids are ignored; any missing registered Sparks are appended.
   * @param {string[]} orderedIds
   * @returns {object[]} public sparks in new order
   */
  reorderSparks(orderedIds) {
    if (!Array.isArray(orderedIds)) throw new Error("order must be an array of spark ids");
    const byId = new Map(this._sparks.map((s) => [s.id, s]));
    const seen = new Set();
    const next = [];
    for (const id of orderedIds) {
      if (typeof id !== "string" || !byId.has(id) || seen.has(id)) continue;
      next.push(byId.get(id));
      seen.add(id);
    }
    for (const s of this._sparks) {
      if (!seen.has(s.id)) next.push(s);
    }
    this._save(next);
    this._sparks = next;
    this._emit("reorder", null);
    return this.publicSparks;
  }

  // ─── Events ─────────────────────────────────────────────
  /** Register a listener: fn(action, spark) where action is 'add'|'update'|'remove' */
  onChange(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  // ─── Persistence ────────────────────────────────────────
  _load() {
    // Load encrypted secrets first (survives restart)
    try {
      const loaded = loadSecrets();
      this._passwords = loaded.passwords || new Map();
      this._llmApiKeys = loaded.llmApiKeys || new Map();
    } catch (err) {
      console.error("[SparkRegistry] secrets load failed:", err.message);
      this._passwords = new Map();
      this._llmApiKeys = new Map();
    }

    try {
      const raw = fs.readFileSync(SPARKS_JSON_PATH, "utf-8");
      const data = JSON.parse(raw);
      const loaded = data.sparks || [];
      this._sparks = [];
      let migratedSecrets = false;
      for (const s of loaded) {
        // Migrate: pull plaintext passwords into encrypted store, strip from disk
        if (s?.ssh?.password) {
          this._passwords.set(s.id, s.ssh.password);
          migratedSecrets = true;
          console.warn(
            `[SparkRegistry] Migrated password for ${s.id} from sparks.json into encrypted secrets store; ` +
              `rotate this credential if it was previously exposed.`
          );
        }
        this._sparks.push(this._normalizeConfig(s));
      }
      if (migratedSecrets || loaded.some((s) => s?.ssh?.password)) {
        this._persistSecrets();
        this._save(); // rewrite sparks.json without passwords
      }
    } catch (err) {
      if (err.code === "ENOENT") {
        this._sparks = [];
        this._save();
      } else {
        console.error("[SparkRegistry] Failed to load sparks.json:", err.message);
        if (err instanceof SyntaxError) quarantineCorrupt(SPARKS_JSON_PATH, "SparkRegistry", err);
        this._sparks = [];
      }
    }

    // Out-of-band config edits (sparks.json edited directly without resyncing
    // secrets) can rename llmPorts underneath stored API keys. Reconcile once
    // here — before the registry is handed to anything — and never delete key
    // material at load.
    this._reconcileLlmApiKeysAtLoad();
  }

  /**
   * Load-time LLM key/port reconcile.
   * An out-of-band sparks.json edit that renames llmPorts (without going
   * through PATCH / PUT llm-ports) leaves keys keyed on ports the spark no
   * longer exposes. When exactly one keyed port is orphaned and exactly one
   * configured port lacks a key, the rename shape is unambiguous → MOVE the
   * key. Any other mismatch shape is warn-only: never prune, never delete
   * stored key material at load.
   */
  _reconcileLlmApiKeysAtLoad() {
    for (const spark of this._sparks) {
      const configured = Array.isArray(spark.llmPorts) ? spark.llmPorts : [];
      const keyed = this.llmApiKeyPorts(spark.id);
      const orphans = keyed.filter((p) => !configured.includes(p));
      const missing = configured.filter((p) => !this.hasLlmApiKey(spark.id, p));
      if (orphans.length === 1 && missing.length === 1) {
        this.moveLlmApiKey(spark.id, orphans[0], missing[0]);
        console.warn(
          `[SparkRegistry] migrated LLM API key for spark ${spark.id}: port ${orphans[0]} -> port ${missing[0]} after out-of-band config change`
        );
      } else if (orphans.length > 0 || missing.length > 0) {
        console.warn(
          `[SparkRegistry] spark ${spark.id} LLM key/port mismatch: keyed=<${orphans.join(", ")}> missing=<${missing.join(", ")}>`
        );
      }
    }
  }

  _save(source = this._sparks) {
    try {
      // Never write passwords / API keys to sparks.json
      const sparks = source.map((s) => {
        const ssh = { ...(s.ssh || {}) };
        delete ssh.password;
        delete ssh.hasPassword;
        const { llmApiKeys: _k, llmApiKeyPorts: _p, ...rest } = s;
        return { ...rest, ssh };
      });
      const data = { sparks };
      // Atomic write (tmp + rename) — a SIGKILL/power loss mid-write must not
      // truncate the registry and silently drop every Spark on next restart.
      // 0o644 keeps the registry readable so root/non-root container users share it.
      atomicWrite(SPARKS_JSON_PATH, JSON.stringify(data, null, 2) + "\n", 0o644);
    } catch (cause) {
      const err = new Error("Registry persistence failed", { cause });
      err.status = 500;
      throw err;
    }
  }

  // ─── Internal ───────────────────────────────────────────
  _emit(action, spark) {
    for (const fn of this._listeners) {
      try {
        fn(action, spark);
      } catch (err) {
        console.error("[SparkRegistry] Listener error:", err);
      }
    }
  }

  /**
   * Store / clear password. Always persists to encrypted secrets file.
   * Host being offline does not matter — credentials are local.
   * @param {string} id
   * @param {string|null|undefined} password  null/undefined = no-op; "" = clear
   */
  _storePassword(id, password) {
    if (password == null) return;
    const next = new Map(this._passwords);
    if (password === "") {
      if (next.has(id)) {
        next.delete(id);
        this._saveSecrets(next, this._llmApiKeys);
        this._passwords = next;
      }
      return;
    }
    next.set(id, String(password));
    this._saveSecrets(next, this._llmApiKeys);
    this._passwords = next;
  }

  /** Public helper: set password without other config changes (e.g. from Test / Edit). */
  setPassword(id, password) {
    if (!this._sparks.find((s) => s.id === id)) throw new Error(`Spark ${id} not found`);
    this._storePassword(id, password);
    return this.toPublic(this.getSpark(id));
  }

  hasPassword(id) {
    return this._passwords.has(id);
  }

  /**
   * Ports that have an LLM API key configured for this Spark.
   * @param {string} id
   * @returns {number[]}
   */
  llmApiKeyPorts(id) {
    const ports = this._llmApiKeys.get(id);
    if (!ports) return [];
    return Object.keys(ports)
      .map((p) => parseInt(p, 10))
      .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535)
      .sort((a, b) => a - b);
  }

  /** The saved Bearer key for one LLM port (server-side use only; never returned by the API). */
  getLlmApiKey(id, port) {
    const key = this._llmApiKeys.get(id)?.[String(port)];
    return key && String(key).trim() ? String(key) : null;
  }

  hasLlmApiKey(id, port) {
    const ports = this._llmApiKeys.get(id);
    if (!ports) return false;
    const key = ports[String(port)];
    return Boolean(key && String(key).trim());
  }

  /**
   * Set / clear an LLM API key for one port.
   * @param {string} id
   * @param {number} port
   * @param {string|null|undefined} apiKey  null/undefined = no-op; "" = clear
   */
  setLlmApiKey(id, port, apiKey) {
    if (!this._sparks.find((s) => s.id === id)) throw new Error(`Spark ${id} not found`);
    const p = Number(port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      throw new Error("port must be an integer 1–65535");
    }
    this._storeLlmApiKey(id, p, apiKey);
    return this.toPublic(this.getSpark(id));
  }

  /**
   * @param {string} id
   * @param {number} port
   * @param {string|null|undefined} apiKey
   */
  _storeLlmApiKey(id, port, apiKey) {
    if (apiKey == null) return;
    const portKey = String(port);
    const existing = { ...(this._llmApiKeys.get(id) || {}) };
    const nextKeys = new Map(this._llmApiKeys);
    if (apiKey === "") {
      if (!existing[portKey]) return;
      delete existing[portKey];
      if (Object.keys(existing).length === 0) nextKeys.delete(id);
      else nextKeys.set(id, existing);
      this._saveSecrets(this._passwords, nextKeys);
      this._llmApiKeys = nextKeys;
      return;
    }
    existing[portKey] = String(apiKey).trim();
    nextKeys.set(id, existing);
    this._saveSecrets(this._passwords, nextKeys);
    this._llmApiKeys = nextKeys;
  }

  /** Drop API key for a port (e.g. when the port is removed). */
  clearLlmApiKey(id, port) {
    this._storeLlmApiKey(id, port, "");
  }

  /**
   * Move an API key from one port to another (port rename).
   * @param {string} id
   * @param {number} fromPort
   * @param {number} toPort
   */
  moveLlmApiKey(id, fromPort, toPort) {
    if (!this._sparks.find((s) => s.id === id)) throw new Error(`Spark ${id} not found`);
    const from = Number(fromPort);
    const to = Number(toPort);
    if (!Number.isInteger(from) || from < 1 || from > 65535) {
      throw new Error("fromPort must be an integer 1–65535");
    }
    if (!Number.isInteger(to) || to < 1 || to > 65535) {
      throw new Error("toPort must be an integer 1–65535");
    }
    if (from === to) return;
    const existing = { ...(this._llmApiKeys.get(id) || {}) };
    const key = existing[String(from)];
    if (!key) return;
    delete existing[String(from)];
    existing[String(to)] = key;
    const nextKeys = new Map(this._llmApiKeys);
    nextKeys.set(id, existing);
    this._saveSecrets(this._passwords, nextKeys);
    this._llmApiKeys = nextKeys;
  }

  /**
   * Drop API keys for ports no longer in the configured list.
   * @param {string} id
   * @param {number[]} keepPorts
   */
  pruneLlmApiKeys(id, keepPorts) {
    const existing = this._llmApiKeys.get(id);
    if (!existing) return;
    const keep = new Set(
      (Array.isArray(keepPorts) ? keepPorts : [])
        .map((p) => String(p))
        .filter(Boolean)
    );
    let changed = false;
    const next = {};
    for (const [port, key] of Object.entries(existing)) {
      if (keep.has(String(port))) next[port] = key;
      else changed = true;
    }
    if (!changed) return;
    const nextKeys = new Map(this._llmApiKeys);
    if (Object.keys(next).length === 0) nextKeys.delete(id);
    else nextKeys.set(id, next);
    this._saveSecrets(this._passwords, nextKeys);
    this._llmApiKeys = nextKeys;
  }

  /**
   * After llmPorts change: migrate key if exactly one port was renamed, then prune.
   * @param {string} id
   * @param {number[]} prevPorts
   * @param {number[]} nextPorts
   */
  /**
   * updateSpark() plus LLM API key reconcile for PATCH /api/sparks/:id.
   *
   * Armed whenever the patch carries an `llmPorts` own-property — including
   * `[]` and the legacy single-value shape — because _normalizeLlmPorts()
   * applies those too (empty/invalid -> [LLM_PORT], scalar -> [n]). The sync
   * runs against the POST-normalize ports on the stored spark, so it sees the
   * same rename the persisted record does, not the raw request body.
   * @param {string} id
   * @param {object} updates PATCH body
   * @returns {{ spark: object, llmPortsSynced: boolean }}
   */
  patchSpark(id, updates) {
    const body = updates || {};
    const armed = Object.prototype.hasOwnProperty.call(body, "llmPorts");
    let prevPorts = null;
    if (armed) {
      const existing = this.getSpark(id);
      if (!existing) throw new Error(`Spark ${id} not found`);
      prevPorts = Array.isArray(existing.llmPorts) ? [...existing.llmPorts] : [];
    }
    const updated = this.updateSpark(id, body);
    const llmPortsSynced = armed && Array.isArray(updated.llmPorts);
    if (llmPortsSynced) {
      this.syncLlmApiKeysToPorts(id, prevPorts, updated.llmPorts);
    }
    return { spark: llmPortsSynced ? this.getSpark(id) : updated, llmPortsSynced };
  }

  syncLlmApiKeysToPorts(id, prevPorts, nextPorts) {
    const prev = Array.isArray(prevPorts) ? prevPorts : [];
    const next = Array.isArray(nextPorts) ? nextPorts : [];
    const removed = prev.filter((p) => !next.includes(p));
    const added = next.filter((p) => !prev.includes(p));
    if (removed.length === 1 && added.length === 1) {
      this.moveLlmApiKey(id, removed[0], added[0]);
    }
    this.pruneLlmApiKeys(id, next);
  }

  _persistSecrets() {
    this._saveSecrets(this._passwords, this._llmApiKeys);
  }

  _saveSecrets(passwords, llmApiKeys) {
    try {
      saveSecrets(passwords, llmApiKeys);
    } catch (cause) {
      const err = new Error("Secrets persistence failed", { cause });
      err.status = 500;
      throw err;
    }
  }

  _withSecrets(spark) {
    if (!spark) return spark;
    const password = this._passwords.get(spark.id);
    const llmApiKeys = this._llmApiKeys.get(spark.id);
    const ssh = { ...(spark.ssh || {}) };
    if (password) ssh.password = password;
    const out = { ...spark, ssh };
    if (llmApiKeys && Object.keys(llmApiKeys).length > 0) {
      out.llmApiKeys = { ...llmApiKeys };
    }
    return out;
  }

  _normalizeConfig(config) {
    const sshIn = config.ssh || {};
    const ssh = {
      host: sshIn.host || "",
      user: sshIn.user || "root",
      auth: sshIn.auth === "pass" ? "pass" : "key",
      /** TCP port for SSH. Missing or invalid values fall back to 22. */
      port: normalizeSshPort(sshIn.port) ?? 22,
    };
    const llmPorts = this._normalizeLlmPorts(config.llmPorts ?? config.llmPort);
    const role = this._normalizeRole(config);
    const isWorker = role === "worker";
    // Never keep password on the persisted object
    return {
      id: config.id,
      name: config.name || config.id,
      /**
       * Unit type: spark (DGX Spark), host (dedicated GPU Linux box),
       * mac (Apple Silicon) or nas (GPU-less Linux NAS, read-only).
       */
      kind: config.kind === "mac" ? "mac" : config.kind === "nas" ? "nas" : config.kind === "host" || config.platform === "windows" ? "host" : "spark",
      agent: config.kind === "mac" ? normalizeMacAgent(config.agent) : null,
      /** NAS units only: survey cadence, smartctl/UPS switches and alert thresholds. */
      nas: config.kind === "nas" ? normalizeNasOptions(config.nas) : null,
      /**
       * Optional OS platform override for SSH-collected units: "darwin" for
       * macOS hosts (Mac Studio etc.). Absent/"linux" keeps the existing
       * /proc-based collectors. See SystemCollector isMac.
       */
      platform:
        config.kind === "nas"
          ? "linux"
          : config.kind === "mac" || config.platform === "darwin" ? "darwin" : config.platform === "windows" ? "windows" : "linux",
      lanIp: config.lanIp || "",
      /** Optional pinned HTTP target for LLM probes/actions; SSH still uses ssh.host. */
      llmHost:
        typeof config.llmHost === "string" && config.llmHost.trim()
          ? config.llmHost.trim()
          : null,
      cx7Ip: config.cx7Ip || null,
      /** Optional user override for Wake-on-LAN. Empty → use detectedMacAddress. */
      macAddress: config.macAddress || null,
      /** Last MAC seen on enP7s7 (auto; not set via public PATCH). */
      detectedMacAddress: config.detectedMacAddress || null,
      // A Windows PC is always reached over SSH (the local collectors read /proc).
      // A NAS is always read over SSH, like a Mac or a Windows PC.
      isLocal: config.kind !== "mac" && config.kind !== "nas" && config.platform !== "windows" && Boolean(config.isLocal),
      ssh,
      llmPorts,
      role,
      /** When true, this Spark is an LLM worker — no local API card / probe. */
      workerNode: isWorker,
      /** Optional cluster/model name for overview when role is worker. */
      workerLabel: isWorker ? this._normalizeWorkerLabel(config.workerLabel) : null,
      /** Optional head Spark id when role is worker. */
      workerHeadId: isWorker
        ? this._normalizeWorkerHeadId(config.workerHeadId, config.id)
        : null,
      /**
       * Standalone: probe/show local LLM (default true).
       * Head always on; worker always off.
       */
      llmMonitoring:
        role === "worker"
          ? false
          : role === "head"
            ? true
            // A NAS is a read-only monitor by default; probing an LLM API on it is opt-in.
            : config.kind === "nas" ? config.llmMonitoring === true : config.llmMonitoring !== false,
      /**
       * Probe local ComfyUI and show the ComfyUI card (default false; all roles).
       */
      comfyMonitoring: Boolean(config.comfyMonitoring),
      /** ComfyUI HTTP port (default 8188). */
      comfyPort: this._normalizeComfyPort(config.comfyPort),
      /**
       * Opt-in tailnet presence via `tailscale status --json` (default false).
       */
      // Hermes and Tailnet probes are bash scripts; Windows units do not run them.
      tailscaleMonitoring: config.platform !== "windows" && Boolean(config.tailscaleMonitoring),
      /**
       * Opt-in: Hermes Agent CLI is installed on this machine. When enabled,
       * the SparkMonitor checks for updates and allows one-click `hermes update`.
       */
      hermesMonitoring: config.platform !== "windows" && Boolean(config.hermesMonitoring),
      /**
       * Opt-in display-carveout card (default false): what spark-attic does
       * with a GB10's display carveout and how much of it is lent. The
       * carveout is a DGX Spark one, so Linux Sparks only.
       */
      atticMonitoring:
        config.kind !== "host" &&
        config.kind !== "mac" &&
        config.kind !== "nas" &&
        config.platform !== "windows" &&
        config.platform !== "darwin" &&
        Boolean(config.atticMonitoring),
      /**
       * Opt-in SparkBreeze fan-controller card & EC telemetry (default false):
       * EC 3.13.7 5-step curve, dual-blower RPM/duty %, NVMe/mlx5 escalation,
       * MokManager EC latch checks, and optional GB10 efficiency clock caps.
       * Linux DGX Sparks only.
       */
      sparkbreezeMonitoring:
        config.kind !== "host" &&
        config.kind !== "mac" &&
        config.kind !== "nas" &&
        config.platform !== "windows" &&
        config.platform !== "darwin" &&
        Boolean(config.sparkbreezeMonitoring),
      disabledDevices: Array.isArray(config.disabledDevices) ? config.disabledDevices : [],
      disabledInterfaces: Array.isArray(config.disabledInterfaces) ? config.disabledInterfaces : [],
      storagePollDisabled: Boolean(config.storagePollDisabled),
    };
  }

  /** Normalize ComfyUI port to 1–65535 (default 8188). */
  _normalizeComfyPort(value) {
    const n = typeof value === "string" ? parseInt(value, 10) : Number(value);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n;
    return 8188;
  }

  /** Normalize role; legacy workerNode=true → worker. */
  _normalizeRole(config) {
    // A NAS is never part of a Spark cluster.
    if (config?.kind === "nas") return "standalone";
    const coerced = this._coerceRole(config?.role);
    if (coerced) return coerced;
    return config?.workerNode ? "worker" : "standalone";
  }

  /** @param {unknown} value */
  _coerceRole(value) {
    if (typeof value !== "string") return null;
    const role = value.trim().toLowerCase();
    if (role === "head" || role === "worker" || role === "standalone") return role;
    return null;
  }

  /** Trim optional worker label; empty → null. */
  _normalizeWorkerLabel(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    return trimmed || null;
  }

  /** Normalize optional head Spark id; empty or self → null. */
  _normalizeWorkerHeadId(value, selfId) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed === selfId) return null;
    return trimmed;
  }

  /** Normalize LLM ports: accepts array or single value, validates 1–65535, deduplicates. */
  _normalizeLlmPorts(value) {
    if (Array.isArray(value)) {
      const ports = value
        .map((v) => (typeof v === "string" ? parseInt(v, 10) : Number(v)))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 65535);
      // Deduplicate while preserving order
      const seen = new Set();
      const unique = [];
      for (const p of ports) {
        if (!seen.has(p)) {
          seen.add(p);
          unique.push(p);
        }
      }
      return unique.length > 0 ? unique : [LLM_PORT];
    }
    // Legacy single port value
    const n = typeof value === "string" ? parseInt(value, 10) : Number(value);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return [n];
    return [LLM_PORT];
  }
}
