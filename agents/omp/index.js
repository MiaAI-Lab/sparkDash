import { randomUUID } from 'node:crypto';
import { createOmpFileWriter } from './writer.js';

/**
 * oh-my-pi (omp) occupancy extension. It publishes a small, content-free
 * metadata file per session so a sparkDash occupancy helper can list the
 * session on the LLM card whose endpoint the session is actually calling.
 * It never reads prompts, responses, tool output or credentials.
 *
 * @typedef {{provider: string, model: string, baseUrl: string | null}} Selection
 * @typedef {Selection & {api: string}} Candidate
 * @typedef {'requesting' | 'receiving' | 'tools' | 'idle' | 'unknown'} Phase
 * @typedef {object} OmpRecord
 * @property {1} schemaVersion
 * @property {string} publisherId
 * @property {number} sequence
 * @property {string} sessionId
 * @property {string} title
 * @property {string} cwd Project folder name only, never the absolute path
 * @property {Selection | null} selection
 * @property {Selection | null} requestDestination
 * @property {'none' | 'provider-matched'} destinationEvidence
 * @property {Phase} phase
 * @property {boolean} requestOpen
 * @property {string} updatedAt
 * @property {number | null} lastDeltaAt
 */

const DELTAS = new Set(['text_delta', 'thinking_delta', 'toolcall_delta']);

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
function text(value, max) {
  return typeof value === 'string' ? value.slice(0, max).replace(/[\x00-\x1f\x7f]/g, '').trim() : '';
}
function id(value, max = 200) {
  return typeof value === 'string' && value.length <= max && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : '';
}
/**
 * A destination is an absolute http(s) URL with no credentials, query or
 * fragment. The trailing slash is dropped so one endpoint has one spelling.
 * The dashboard decides whether that endpoint is one of its cards.
 */
function baseUrl(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  try {
    const u = new URL(value);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.origin}${u.pathname.replace(/\/$/, '')}`;
  } catch { return null; }
}
function model(value) {
  const v = object(value);
  if (!v) return null;
  const provider = id(v.provider), name = id(v.model), api = id(v.api);
  return provider && name ? { provider, model: name, api, baseUrl: baseUrl(v.baseUrl) } : null;
}
function publicModel(value) {
  return value ? { provider: value.provider, model: value.model, baseUrl: value.baseUrl } : null;
}
function same(a, b) {
  return Boolean(a && b && a.provider === b.provider && a.model === b.model && a.api && a.api === b.api && a.baseUrl === b.baseUrl);
}

/**
 * Pure metadata state machine. Its caller supplies safe fields, never raw SDK
 * events.
 *
 * @param {{now?: () => number, publish: (record: OmpRecord | null) => unknown, publisherId?: string, initialSequence?: number}} options
 */
export function createOmpObserver({ now = Date.now, publish, publisherId = randomUUID(), initialSequence = 0 }) {
  let row = null;
  let sequence = initialSequence;
  let current = null;
  let candidate = null;
  let blocked = false;
  let providerHooked = false;
  let requestSource = null;
  let phase = 'idle';
  const tools = new Set();

  function snapshot() {
    return row ? {
      ...row,
      phase: tools.size ? 'tools' : phase,
      selection: row.selection ? { ...row.selection } : null,
      requestDestination: row.requestDestination ? { ...row.requestDestination } : null,
    } : null;
  }
  function notify(meaningful = true) {
    if (row) {
      if (meaningful) row.updatedAt = new Date(now()).toISOString();
      row.sequence = ++sequence;
    }
    try {
      const result = publish(snapshot());
      if (result instanceof Promise) void result.catch(() => {});
    } catch { /* No telemetry failure may escape into an omp turn. */ }
  }
  function revoke() {
    if (!row) return;
    row.requestDestination = null;
    row.destinationEvidence = 'none';
    row.lastDeltaAt = null;
  }
  function resetSession(meta) {
    const session = object(meta.session);
    const sessionId = session ? id(session.id, 100) : '';
    tools.clear();
    blocked = false;
    candidate = null;
    providerHooked = false;
    requestSource = null;
    phase = 'idle';
    current = model(meta.selection);
    row = sessionId ? {
      schemaVersion: 1, publisherId, sequence,
      sessionId, title: text(session.title, 200), cwd: text(session.cwd, 500),
      selection: publicModel(current), requestDestination: null, destinationEvidence: 'none',
      phase, requestOpen: false, updatedAt: new Date(now()).toISOString(), lastDeltaAt: null,
    } : null;
    notify();
  }
  function applyAgentDestination() {
    if (!row) return;
    if (!blocked && current) {
      row.requestDestination = publicModel(current);
      row.destinationEvidence = 'provider-matched';
    } else {
      revoke();
    }
  }
  function verifyDispatchedDestination(meta) {
    if (!row.requestOpen) return;
    const selected = model(meta.selection);
    const dispatched = { provider: id(meta.provider), model: id(meta.model), api: id(meta.api) };
    if (blocked || !same(candidate, selected) || dispatched.provider !== candidate?.provider || dispatched.model !== candidate?.model || !dispatched.api || dispatched.api !== candidate?.api) {
      blocked = true; revoke(); phase = 'unknown';
    } else {
      row.requestDestination = publicModel(candidate);
      row.destinationEvidence = 'provider-matched'; phase = 'receiving';
    }
    current = selected; row.selection = publicModel(current); notify();
  }
  function observe(kind, meta = {}) {
    try {
      if (kind === 'session_start' || kind === 'session_switch' || kind === 'session_branch') {
        resetSession(meta);
        return;
      }
      if (!row) return;
      if (kind === 'session_shutdown') {
        row = null; current = null; candidate = null; tools.clear();
        blocked = false; providerHooked = false; requestSource = null;
        notify(false); return;
      }
      if (kind === 'heartbeat') { notify(false); return; }
      if (kind === 'session_info_changed') {
        const s = object(meta.session);
        if (s && id(s.id, 100) === row.sessionId) {
          row.title = text(s.title, 200); row.cwd = text(s.cwd, 500); notify();
        } else {
          row = null; current = null; candidate = null; tools.clear();
          blocked = false; providerHooked = false; requestSource = null;
          notify(false);
        }
        return;
      }
      if (kind === 'model_select') {
        blocked ||= row.requestOpen;
        revoke(); current = model(meta.selection); row.selection = publicModel(current);
        candidate = null; row.requestOpen = false; providerHooked = false; requestSource = null;
        phase = 'unknown'; notify(); return;
      }
      if (kind === 'before_provider_request') {
        providerHooked = true;
        blocked ||= (row.requestOpen && requestSource === 'provider');
        requestSource = 'provider';
        revoke(); current = model(meta.selection); candidate = current;
        row.selection = publicModel(current); row.requestOpen = true; phase = 'requesting';
        notify(); return;
      }
      if (kind === 'provider_stream_event') {
        verifyDispatchedDestination(meta);
        return;
      }
      if (kind === 'after_provider_response') {
        if (typeof meta.status === 'number' && meta.status >= 400) {
          revoke(); blocked = true; row.requestOpen = false; requestSource = null; phase = 'unknown'; notify();
        }
        return;
      }
      if (kind === 'before_agent_start' || kind === 'agent_start' || kind === 'turn_start') {
        if (providerHooked || row.requestOpen) return;
        if (kind === 'before_agent_start' || kind === 'agent_start') blocked = false;
        requestSource = 'agent';
        current = model(meta.selection) ?? current;
        row.selection = publicModel(current);
        row.requestOpen = true;
        phase = 'requesting';
        applyAgentDestination();
        notify(); return;
      }
      if (kind === 'message_start') {
        if (meta.messageRole && meta.messageRole !== 'assistant') return;
        if (providerHooked) {
          if (meta.messageRole === 'assistant' && row.destinationEvidence !== 'provider-matched') {
            verifyDispatchedDestination(meta);
          }
          return;
        }
        if (blocked) return;
        requestSource ??= 'agent';
        current = model(meta.selection) ?? current;
        row.selection = publicModel(current);
        row.requestOpen = true;
        applyAgentDestination();
        phase = 'receiving';
        notify(); return;
      }
      if (kind === 'message_update') {
        if (!row.requestOpen || blocked) return;
        if (!providerHooked && row.destinationEvidence !== 'provider-matched' && current) {
          row.requestDestination = publicModel(current);
          row.destinationEvidence = 'provider-matched';
        }
        if (row.destinationEvidence !== 'provider-matched') return;
        if (typeof meta.tag !== 'string' || !DELTAS.has(meta.tag)) return;
        row.lastDeltaAt = now(); phase = 'receiving'; notify(); return;
      }
      if (kind === 'message_end') {
        if (meta.messageRole !== 'assistant') return;
        row.requestOpen = false; row.lastDeltaAt = null; requestSource = null; phase = 'unknown'; notify(); return;
      }
      if (kind === 'tool_execution_start') {
        const call = id(meta.toolCallId);
        if (call && (tools.has(call) || tools.size < 128)) tools.add(call);
        else { blocked = true; revoke(); phase = 'unknown'; }
        row.lastDeltaAt = null; notify(); return;
      }
      if (kind === 'tool_execution_end') {
        const call = id(meta.toolCallId);
        if (call) tools.delete(call);
        notify(); return;
      }
      if (kind === 'agent_end') {
        if (meta.willContinue === true) {
          row.requestOpen = false; row.lastDeltaAt = null; requestSource = null; phase = 'unknown';
          notify(); return;
        }
        tools.clear(); blocked = false; candidate = null; requestSource = null;
        row.requestOpen = false; row.lastDeltaAt = null; phase = 'idle'; notify(); return;
      }
      if (kind === 'agent_settled') {
        tools.clear(); blocked = false; candidate = null; requestSource = null;
        row.requestOpen = false; row.lastDeltaAt = null; phase = 'idle'; notify(); return;
      }
      if (kind === 'observer_error') {
        revoke(); row.requestOpen = false; blocked = true; requestSource = null; phase = 'unknown'; notify();
      }
    } catch {
      if (row) {
        revoke(); row.requestOpen = false; blocked = true; requestSource = null; phase = 'unknown';
        notify();
      }
    }
  }
  return { observe, snapshot };
}

/** @typedef {{write: (record: OmpRecord | null) => unknown}} Writer */
/** @typedef {{publisherId: string, sequence: number, pending: {writer: Writer, record: OmpRecord | null} | null, writing: Promise<void> | null, owner: object | null}} OmpPublisherState */

/** Shared I/O contains owned metadata only, never an omp API/context/event object. */
export function createOmpPublisherState() {
  return { publisherId: randomUUID(), sequence: 0, pending: null, writing: null, owner: null };
}
function globalPublisher() {
  const key = Symbol.for('sparkdash.omp.publisher.v1');
  const registry = globalThis;
  return registry[key] ??= createOmpPublisherState();
}
function schedule(fn, ms, repeat = false) {
  const timer = repeat ? setInterval(fn, ms) : setTimeout(fn, ms);
  timer.unref?.();
  return () => { if (repeat) clearInterval(timer); else clearTimeout(timer); };
}
function enqueue(shared, job) {
  shared.pending = job; // One latest snapshot, not one queued promise per token.
  if (shared.writing) return;
  shared.writing = Promise.resolve().then(async () => {
    while (shared.pending) {
      const next = shared.pending; shared.pending = null;
      try { await next.writer.write(next.record); } catch { /* File age fails closed downstream. */ }
    }
  }).finally(() => {
    shared.writing = null;
    if (shared.pending) enqueue(shared, shared.pending);
  });
}
function makeRuntime(shared, writer, now, clock, shutdownMs) {
  let latest;
  let cancelCoalescing = null;
  let cancelHeartbeat = null;
  const runtime = {
    active: true,
    core: createOmpObserver({ now, publisherId: shared.publisherId, initialSequence: shared.sequence, publish: record => {
      if (!runtime.active) return;
      if (record) shared.sequence = record.sequence;
      latest = record;
      if (!cancelCoalescing) cancelCoalescing = clock(drain, 250);
    } }),
    async flush() { drain(); await shared.writing; },
    async stop() {
      if (!runtime.active) return;
      runtime.active = false;
      cancelCoalescing?.(); cancelCoalescing = null;
      cancelHeartbeat?.(); cancelHeartbeat = null;
      latest = undefined;
      runtime.core.observe('session_shutdown');
      if (shared.owner === runtime) shared.owner = null;
      enqueue(shared, { writer, record: null });
      let cancel = () => {};
      const timeout = new Promise(resolve => { cancel = clock(resolve, Math.min(2000, Math.max(0, shutdownMs))); });
      try { await Promise.race([shared.writing, timeout]); } finally { cancel(); }
    },
  };
  function drain() {
    cancelCoalescing?.(); cancelCoalescing = null;
    if (!runtime.active || latest === undefined) return;
    const record = latest; latest = undefined;
    enqueue(shared, { writer, record });
  }
  cancelHeartbeat = clock(() => { if (runtime.active) runtime.core.observe('heartbeat'); }, 5000, true);
  return runtime;
}
function isSubagent(ctx) {
  return ctx?.agentKind === 'sub';
}
function sessionMetadata(ctx) {
  return {
    id: ctx?.sessionManager?.getSessionId?.(),
    title: ctx?.sessionManager?.getSessionName?.() ?? '',
    cwd: folderName(ctx?.cwd),
  };
}
/**
 * The project folder name only. The absolute path stays on this machine, so the
 * metadata file cannot leak a user's directory layout even if it is read.
 */
function folderName(value) {
  const parts = (typeof value === 'string' ? value : '').split(/[\\/]+/).filter(Boolean);
  const name = parts.length ? parts[parts.length - 1] : '';
  return name.length > 200 ? name.slice(0, 200) : name;
}
function modelMetadata(ctx, event) {
  const m = ctx?.model ?? event?.model;
  return m ? { provider: m.provider, model: m.id, api: m.api, baseUrl: m.baseUrl } : null;
}

/**
 * Registration is inert. All SDK access happens synchronously in a fresh hook.
 *
 * @param {{on: (name: string, handler: (...args: any[]) => unknown) => unknown}} omp
 * @param {{shared?: OmpPublisherState, writer?: Writer, now?: () => number, schedule?: (fn: () => void, ms: number, repeat?: boolean) => () => void, shutdownMs?: number, runtimeDir?: string}} [opts]
 */
export function registerOmpObserver(omp, opts = {}) {
  let current = null;
  let shared = opts.shared;
  function start(ctx) {
    if (isSubagent(ctx)) return;
    try {
      shared ??= globalPublisher();
      void shared.owner?.stop();
      const writer = opts.writer ?? createOmpFileWriter({ runtimeDir: opts.runtimeDir, publisherId: shared.publisherId });
      current = makeRuntime(shared, writer, opts.now ?? Date.now, opts.schedule ?? schedule, opts.shutdownMs ?? 2000);
      shared.owner = current;
      current.core.observe('session_start', { session: sessionMetadata(ctx), selection: modelMetadata(ctx) });
    } catch { void current?.stop(); }
  }
  function record(kind, ctx, fields = () => ({})) {
    if (isSubagent(ctx) || !current?.active) return;
    try { current.core.observe(kind, fields()); }
    catch { current.core.observe('observer_error'); }
  }
  omp.on('session_start', (_event, ctx) => { start(ctx); });
  omp.on('session_switch', (_event, ctx) => { record('session_switch', ctx, () => ({ session: sessionMetadata(ctx), selection: modelMetadata(ctx) })); });
  omp.on('session_branch', (_event, ctx) => { record('session_branch', ctx, () => ({ session: sessionMetadata(ctx), selection: modelMetadata(ctx) })); });
  omp.on('session_info_changed', (_event, ctx) => { record('session_info_changed', ctx, () => ({ session: sessionMetadata(ctx) })); });
  omp.on('model_select', (event, ctx) => { record('model_select', ctx, () => ({ selection: modelMetadata(ctx, event) })); });
  omp.on('before_agent_start', (_event, ctx) => { record('before_agent_start', ctx, () => ({ selection: modelMetadata(ctx) })); });
  omp.on('agent_start', (_event, ctx) => { record('agent_start', ctx, () => ({ selection: modelMetadata(ctx) })); });
  omp.on('turn_start', (_event, ctx) => { record('turn_start', ctx, () => ({ selection: modelMetadata(ctx) })); });
  omp.on('before_provider_request', (_event, ctx) => { record('before_provider_request', ctx, () => ({ selection: modelMetadata(ctx) })); });
  omp.on('provider_stream_event', (event, ctx) => { record('provider_stream_event', ctx, () => ({ selection: modelMetadata(ctx), provider: event?.provider, model: event?.model, api: event?.api })); });
  omp.on('after_provider_response', (event, ctx) => { record('after_provider_response', ctx, () => ({ status: event?.status })); });
  omp.on('message_start', (event, ctx) => { record('message_start', ctx, () => ({ messageRole: event?.message?.role, provider: event?.message?.provider, model: event?.message?.model, api: event?.message?.api, selection: modelMetadata(ctx) })); });
  omp.on('message_update', (event, ctx) => { record('message_update', ctx, () => ({ tag: event?.assistantMessageEvent?.type })); });
  omp.on('message_end', (event, ctx) => { record('message_end', ctx, () => ({ messageRole: event?.message?.role })); });
  omp.on('tool_execution_start', (event, ctx) => { record('tool_execution_start', ctx, () => ({ toolCallId: event?.toolCallId })); });
  omp.on('tool_execution_end', (event, ctx) => { record('tool_execution_end', ctx, () => ({ toolCallId: event?.toolCallId })); });
  omp.on('agent_end', (event, ctx) => { record('agent_end', ctx, () => ({ willContinue: event?.willContinue === true })); });
  omp.on('agent_settled', (_event, ctx) => { record('agent_settled', ctx); });
  omp.on('session_shutdown', (_event, ctx) => {
    if (isSubagent(ctx)) return;
    return current?.stop();
  });
  return { snapshot: () => current?.core.snapshot() ?? null, flush: async () => { await current?.flush(); }, stop: async () => { await current?.stop(); } };
}

/** @param {{on: (name: string, handler: (...args: any[]) => unknown) => unknown}} omp */
export default function ompObserver(omp) {
  registerOmpObserver(omp);
}
