// Unified structured runtime control core: registry, validation, view projection, session files, and batch dispatch.
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const PROTOCOL_VERSION = 1;

export class RpcError extends Error {
  constructor(kind, message, data = undefined) {
    super(message);
    this.name = 'RpcError';
    this.kind = kind;
    this.data = data;
  }
}

export function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return e?.code === 'EPERM'; }
}

/** Write session file under <root>/.threedog/sessions/<pid>.json and prune dead PIDs. */
export function writeSessionFile(root, info) {
  const dir = resolve(root, '.threedog', 'sessions');
  mkdirSync(dir, { recursive: true });
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const pid = Number(name.slice(0, -5));
    if (pid !== info.pid && !isPidAlive(pid)) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* ignore */ }
    }
  }
  const file = join(dir, `${info.pid}.json`);
  writeFileSync(file, JSON.stringify(info, null, 2));
  return file;
}

/** List live sessions recorded under <root>/.threedog/sessions/ (falls back to dev.json). */
export function readSessions(root) {
  const abs = resolve(root);
  const dir = join(abs, '.threedog', 'sessions');
  const out = [];
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      try {
        const info = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        if (isPidAlive(info.pid)) out.push(info);
      } catch { /* half-written or corrupt */ }
    }
  } catch { /* no sessions dir */ }
  if (!out.length) {
    try {
      const dev = JSON.parse(readFileSync(join(abs, '.threedog', 'dev.json'), 'utf8'));
      if (isPidAlive(dev.pid)) out.push(dev);
    } catch { /* none */ }
  }
  return out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
}

function editDistance(a, b) {
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, (_, i) => i);
  for (let j = 1; j <= n; j++) {
    let prev = dp[0];
    dp[0] = j;
    for (let i = 1; i <= m; i++) {
      const tmp = dp[i];
      dp[i] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[i], dp[i - 1]);
      prev = tmp;
    }
  }
  return dp[m];
}

export function didYouMean(target, candidates, limit = 3) {
  return [...candidates]
    .map(c => ({ c, d: editDistance(target, c) }))
    .filter(x => x.d <= Math.max(3, Math.floor(target.length / 2)))
    .sort((a, b) => a.d - b.d)
    .slice(0, limit)
    .map(x => x.c);
}

/** Validate fields first, then the registered JSON Schema subset for alternative argument sets. */
export function validateParams(method, params, schema, anyOf) {
  if (params === undefined || params === null) params = {};
  if (!isPlainObject(params)) throw new RpcError('arg.type', `${method}: params must be a JSON object`);
  if (!schema) return params;
  const keys = Object.keys(schema);
  for (const k of Object.keys(params)) {
    if (!Object.hasOwn(schema, k)) {
      const hints = didYouMean(k, keys);
      throw new RpcError('arg.unknown_key', `${method}: unknown parameter "${k}"`, hints.length ? { didYouMean: hints } : undefined);
    }
  }
  for (const [k, spec] of Object.entries(schema)) {
    const v = params[k];
    if (v === undefined) {
      if (spec.required) throw new RpcError('arg.missing', `${method}: missing required parameter "${k}"`);
      continue;
    }
    if (v === null && spec.nullable) continue;
    if (spec.type === 'array') {
      if (!Array.isArray(v)) throw new RpcError('arg.type', `${method}: "${k}" must be an array`);
    } else if (spec.type === 'object') {
      if (!isPlainObject(v)) throw new RpcError('arg.type', `${method}: "${k}" must be an object`);
    } else if (spec.type === 'vec3') {
      if (!Array.isArray(v) || v.length !== 3 || !v.every(n => typeof n === 'number' && Number.isFinite(n))) {
        throw new RpcError('arg.type', `${method}: "${k}" must be [x, y, z] finite numbers`);
      }
    } else if (spec.type === 'number') {
      if (typeof v !== 'number' || !Number.isFinite(v)) throw new RpcError('arg.type', `${method}: "${k}" must be a finite number`);
      if (spec.integer && !Number.isInteger(v)) throw new RpcError('arg.type', `${method}: "${k}" must be an integer`);
      if (spec.min !== undefined && v < spec.min) throw new RpcError('arg.range', `${method}: "${k}" must be >= ${spec.min} (got ${v})`);
      if (spec.max !== undefined && v > spec.max) throw new RpcError('arg.range', `${method}: "${k}" must be <= ${spec.max} (got ${v})`);
    } else if (spec.type && typeof v !== spec.type) {
      throw new RpcError('arg.type', `${method}: "${k}" must be a ${spec.type}`);
    }
    if (spec.enum && !spec.enum.includes(v)) {
      throw new RpcError('arg.invalid', `${method}: "${k}" must be one of ${spec.enum.join(', ')}`);
    }
  }
  if (anyOf) {
    const alternatives = [];
    for (const { properties = {}, required = [] } of anyOf) {
      // Optional discriminators retain the handler's default when absent.
      const fields = Object.entries(properties);
      if (fields.some(([k, spec]) => spec.enum && params[k] !== undefined && !spec.enum.includes(params[k]))) continue;
      const missing = required.filter(k => params[k] === undefined);
      for (const [k, spec] of fields) {
        if (spec.minLength && params[k]?.length < spec.minLength) missing.push('non-empty ' + k);
      }
      if (!missing.length) return params;
      alternatives.push(missing.join(' and '));
    }
    if (!alternatives.length) throw new RpcError('arg.invalid', method + ': no matching argument set');
    throw new RpcError('arg.missing', method + ': requires ' + alternatives.join(' or '));
  }
  return params;
}

/** Token-saving response projection: { fields, omit, limit, offset, round, maxDepth, maxString }. */
export function applyView(value, view, depth = 0) {
  if (!view || value === null || value === undefined) return value;
  const maxDepth = view.maxDepth ?? 8;
  const maxString = view.maxString ?? 0;
  const round = view.round;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    if (typeof round === 'number' && round >= 0) {
      const f = Math.pow(10, round);
      return Math.round(value * f) / f;
    }
    return value;
  }
  if (typeof value === 'string') {
    return maxString > 0 && value.length > maxString ? value.slice(0, maxString) + `…(+${value.length - maxString})` : value;
  }
  if (typeof value !== 'object') return value;
  if (depth >= maxDepth) return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  if (Array.isArray(value)) {
    let slice = value;
    if (depth === 0 && (view.offset || view.limit !== undefined)) {
      const off = Math.max(0, view.offset || 0);
      slice = view.limit !== undefined ? value.slice(off, off + Math.max(0, view.limit)) : value.slice(off);
    }
    return slice.map(item => applyView(item, view, depth + 1));
  }
  const fields = depth === 0 && Array.isArray(view.fields) ? new Set(view.fields) : null;
  const omit = depth === 0 && Array.isArray(view.omit) ? new Set(view.omit) : null;
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (fields && !fields.has(k)) continue;
    if (omit && omit.has(k)) continue;
    out[k] = applyView(v, view, depth + 1);
  }
  return out;
}

export function frameMeta(engine) {
  return {
    frame: engine.renderCount ?? 0,
    rendererFrame: engine.renderer?.info?.frame ?? 0,
    simTick: engine.time?.tick ?? 0,
    ...(engine._lastScreen && { drawTick: engine._lastScreen.tick }),
    simTime: Number((engine.time?.now?.('world') ?? 0).toFixed(4)),
  };
}

// Check before readback, never on async completion. A matching tick and pose
// do not prove that arbitrary game code has left the scene unchanged.
export function requireScreen(engine) {
  const screen = engine._lastScreen, b = engine.renderer?.backend, f = b?._frame;
  const meta = frameMeta(engine);
  const stale = reason => {
    throw new RpcError('state', reason + '. Draw once with capture.frame({render:true}) before reading pixels', meta);
  };
  if (!f || !meta.frame || engine.phase === 'disposed' || b._passDepth) stale('No completed framebuffer available');
  if (f.width !== engine.width || f.height !== engine.height) stale('Framebuffer resized');
  if (screen && (screen.tick !== meta.simTick || screen.frame !== meta.frame)) stale('Framebuffer is behind the scene, simulation or last render');
  const view = screen?.view, c = engine.camera;
  if (view && (view.scene !== engine.scene || view.camera !== c || view.mask !== c.layers.mask || !view.world.equals(c.matrixWorld) ||
      !view.position.equals(c.position) || !view.rotation.equals(c.quaternion) || !view.projection.equals(c.projectionMatrix))) stale('Scene or camera changed since the last draw');
  return meta;
}

export function createControlRegistry(engine, ctx = {}) {
  const methods = new Map();
  const cleanups = [];
  const tasks = new Map();
  let nextTaskId = 1;

  function register(name, def) {
    if (methods.has(name)) throw new Error(`duplicate control method: ${name}`);
    methods.set(name, def);
  }

  function onDispose(fn) { cleanups.push(fn); }

  // The same capability check drives discovery and execution. Absence of a
  // guard makes no promise about the scene, arguments or device at call time.
  function availability(def) {
    if (ctx.schemaOnly || !def.unavailable) return {};
    const reason = def.unavailable(engine, ctx);
    return reason ? { available: false, reason } : { available: true };
  }

  function startTask(label, fn) {
    const id = `t${nextTaskId++}`;
    const task = { id, label, status: 'running', startedAt: Date.now(), result: null, error: null };
    tasks.set(id, task);
    if (tasks.size > 64) tasks.delete(tasks.keys().next().value);
    Promise.resolve().then(fn).then(
      res => { task.status = 'done'; task.finishedAt = Date.now(); task.result = res; },
      err => { task.status = 'failed'; task.finishedAt = Date.now(); task.error = String(err?.message ?? err); },
    );
    return { pending: true, taskId: id, status: 'running' };
  }

  async function invoke(method, params = {}, opts = {}) {
    if (typeof method !== 'string' || !method) throw new RpcError('arg.type', 'method must be a non-empty string');
    const def = methods.get(method);
    if (!def) {
      const hints = didYouMean(method, methods.keys());
      throw new RpcError('not_found', `unknown method "${method}"`, hints.length ? { didYouMean: hints } : undefined);
    }
    const clean = validateParams(method, params, def.params, def.anyOf);
    const { reason } = availability(def);
    if (reason) throw new RpcError('unavailable', `${method}: ${reason}`);
    const metaBefore = frameMeta(engine);
    const raw = await def.handler(clean, { ...ctx, engine, opts, registry: api });
    const value = opts.view ? applyView(raw, opts.view) : raw;
    return { value, frame: frameMeta(engine), startedFrame: metaBefore.frame };
  }

  async function invokeBatch(calls, { stopOnError = true } = {}) {
    if (!Array.isArray(calls)) throw new RpcError('arg.type', 'batch calls must be an array');
    if (calls.length > 256) throw new RpcError('arg.range', 'batch supports at most 256 calls');
    const results = [];
    for (let i = 0; i < calls.length; i++) {
      const c = calls[i];
      try {
        const r = await invoke(c?.method, c?.params, { view: c?.view, requestId: c?.id });
        results.push({ ok: true, id: c?.id ?? i, value: r.value, frame: r.frame.frame });
      } catch (e) {
        results.push({ ok: false, id: c?.id ?? i, error: formatError(e) });
        if (stopOnError) break;
      }
    }
    return { results, frame: frameMeta(engine) };
  }

  const api = {
    register,
    onDispose,
    startTask,
    getTask: id => tasks.get(id) ?? null,
    listTasks: () => [...tasks.values()],
    listMethods: (prefix = '') => [...methods.entries()]
      .filter(([k]) => !prefix || k.startsWith(prefix))
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([name, def]) => ({ name, summary: def.summary || '', mutates: !!def.mutates,
        advances: !!def.advances, params: def.params || {}, ...(def.anyOf && { anyOf: def.anyOf }), ...availability(def) })),
    invoke,
    invokeBatch,
    dispose() {
      for (const fn of cleanups.splice(0).reverse()) {
        try { fn(); } catch { /* best effort */ }
      }
    },
  };
  return api;
}

export function formatError(err) {
  return {
    kind: err?.kind || (err?.code ? String(err.code) : 'failed'),
    code: err?.code || undefined,
    message: String(err?.message ?? err),
    ...(err?.data !== undefined ? { data: err.data } : {}),
  };
}
