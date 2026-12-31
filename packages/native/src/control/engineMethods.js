// engine.* control methods: lifecycle, stepping, waiting, capabilities, logs, errors, sessions, reload.
import { isNativeError } from 'node:util/types';
import { relative, resolve } from 'node:path';
import { STEP } from '../../../engine/core/time/time.js';
import { PROTOCOL_VERSION, RpcError, frameMeta, readSessions } from './index.js';
import { invalidateScreen } from '../host/devBridge.js';
import { describeCapabilities } from '../capabilities.js';
import { sourceStatus } from './devSources.js';
import { startupTimings } from '../frameMeter.js';
import { inspectOptimizations } from '../scene/optimizationReport.js';

const MAX_LOGS = 512;

export function registerEngineMethods(reg, engine, ctx) {
  const logs = [];
  let nextLogId = 1;
  let aiHalt = null;

  // Lightweight console tap while dev bridge is active; restored on close.
  const orig = ctx.schemaOnly ? {} : { log: console.log, info: console.info, warn: console.warn, error: console.error };
  for (const level of Object.keys(orig)) {
    console[level] = (...args) => {
      logs.push({ id: nextLogId++, level, time: Date.now(), text: args.map(a => typeof a === 'string' ? a : safeJson(a)).join(' ') });
      if (logs.length > MAX_LOGS) logs.shift();
      return orig[level](...args);
    };
  }
  reg.onDispose(() => {
    Object.assign(console, orig);
    aiHalt?.remove();
    aiHalt = null;
  });

  function assertRunning() {
    if (engine.phase === 'disposed' || engine._runtime?.closed) throw new RpcError('state', 'engine disposed during control operation');
    const stop = engine.faults?.describe().stopped;
    if (stop) throw new RpcError('state', `engine stopped: ${stop}`);
  }

  // One fixed step per call preserves input polling and frame hooks even without drawing.
  async function advance(count, render, remaining) {
    assertRunning();
    if (!engine.ready) throw new RpcError('state', 'engine is still starting (ready=false); call engine.wait({ ready: true }) before stepping');
    const tempHalt = engine.dev.halted ? null : engine.dev.halt('ai-step');
    const before = frameMeta(engine);
    try {
      for (let i = 0; i < count; i++) {
        const flight = engine.dev.step(STEP, { render, describe: false });
        if (flight) await flight;
        assertRunning();
        remaining?.();
      }
      const after = frameMeta(engine);
      const result = { stepped: after.simTick - before.simTick, rendered: after.frame - before.frame, before, after };
      if (result.stepped !== count) throw new RpcError('state', `expected ${count} fixed steps, observed ${result.stepped}; check session changes`, result);
      return result;
    } finally {
      tempHalt?.remove();
    }
  }

  reg.register('engine.status', {
    summary: 'Check live session status and loaded code for a mismatch between runtime and disk, including which changes require a restart. Pass sources:true for sources.plan or detail:true for full diagnostics. Omit both for a lightweight heartbeat.',
    params: { detail: { type: 'boolean' }, sources: { type: 'boolean' } },
    handler({ detail = false, sources = false }) {
      const faults = engine.faults?.describe();
      const swap = engine.hot?.lastSwap;
      const base = {
        protocolVersion: PROTOCOL_VERSION,
        backend: engine._backend?.backend ?? 'native-d3d12',
        pid: process.pid,
        sessionId: ctx.sessionId,
        ...(sources || detail ? { root: ctx.root, sources: sourceStatus(engine.hot, ctx.root), startup: startupTimings(engine) } : {}),
        name: ctx.name,
        phase: engine.phase,
        ready: !!engine.ready,
        headless: !!engine.dev.headless,
        halted: !!engine.dev.halted,
        aiPaused: !!aiHalt,
        width: engine.width,
        height: engine.height,
        ...frameMeta(engine),
        errors: faults?.count ?? 0,
        lastError: faults?.last?.at(-1)?.message ?? null,
        stopped: faults?.stopped ?? null,
        lastInstallFailure: engine.hot?._lastInstallFailure ?? null,
        lastSwap: swap ? { kind: swap.kind, file: swap.file, ms: swap.ms, version: swap.version, replaced: swap.replaced } : null,
      };
      if ((sources || detail) && engine.ready && engine.renderer?._nativeDrawing)
        base.optimizations = inspectOptimizations(engine, true);
      if (!detail) return base;
      const quality = engine.quality?.describe?.() ?? null;
      return {
        ...base,
        nodeVersion: process.version,
        raytracing: quality?.path?.path ? ['rays','pathtrace'].includes(quality.path.path) : null,
        rayUse: quality?.path?.rayUse ?? 'unknown',
        method: engine._backend?.method ?? null,
        vram: engine.describe?.('vram')?.vram ?? null,
        quality,
        memoryMB: {
          rss: +(process.memoryUsage().rss / 1048576).toFixed(1),
          heapUsed: +(process.memoryUsage().heapUsed / 1048576).toFixed(1),
          heapTotal: +(process.memoryUsage().heapTotal / 1048576).toFixed(1),
        },
        uptimeSec: +process.uptime().toFixed(2),
      };
    },
  });

  reg.register('engine.capabilities', {
    summary: 'Discover registered control methods, active engine capabilities, chainable APIs, and live hints.',
    params: { prefix: { type: 'string' }, detail: { type: 'boolean' } },
    handler({ prefix = '', detail = false }) {
      const list = reg.listMethods(prefix);
      return {
        protocolVersion: PROTOCOL_VERSION,
        count: list.length,
        methods: detail ? list : list.map(({ name, summary, available, reason }) => ({ name, summary, available, reason })),
        engine: describeCapabilities(engine),
      };
    },
  });

  reg.register('engine.pause', {
    summary: 'Hold the real-time engine loop so stepping is deterministic.',
    mutates: true,
    params: { reason: { type: 'string' } },
    handler({ reason = 'ai-control' }) {
      if (!aiHalt) aiHalt = engine.dev.halt(reason);
      return { halted: !!engine.dev.halted, aiPaused: true, ...frameMeta(engine) };
    },
  });

  reg.register('engine.resume', {
    summary: 'Release the AI pause hold and resume real-time loop.',
    mutates: true,
    handler() {
      aiHalt?.remove();
      aiHalt = null;
      return { halted: !!engine.dev.halted, aiPaused: false, ...frameMeta(engine) };
    },
  });

  reg.register('engine.step', {
    summary: 'Advance simulation by fixed steps (1/60 s), using render:false to simulate without drawing. Input and frame hooks still run. Check stepped and rendered counts.',
    mutates: true,
    advances: true,
    params: {
      frames: { type: 'number', integer: true, min: 1, max: 3600 },
      seconds: { type: 'number', min: 0.001, max: 60 },
      render: { type: 'boolean' },
    },
    async handler({ frames, seconds, render = true }) {
      const count = frames ?? (seconds !== undefined ? Math.max(1, Math.round(seconds / STEP)) : 1);
      return advance(count, render);
    },
  });

  reg.register('engine.wait', {
    summary: 'Wait for engine ready, N render frames (steps when halted/headless), or timeout.',
    advances: true,
    params: {
      ready: { type: 'boolean' },
      frames: { type: 'number', integer: true, min: 1, max: 1800 },
      ms: { type: 'number', integer: true, min: 1, max: 30000 },
      timeoutMs: { type: 'number', integer: true, min: 50, max: 120000 },
    },
    async handler({ ready = false, frames, ms, timeoutMs = 15000 }) {
      assertRunning();
      const deadline = Date.now() + timeoutMs;
      const remaining = () => {
        const left = deadline - Date.now();
        if (left <= 0) throw new RpcError('timeout', `engine.wait timed out after ${timeoutMs} ms`);
        return left;
      };
      const pause = async duration => {
        const end = Date.now() + duration;
        do {
          const delay = Math.min(end - Date.now(), remaining());
          await new Promise(r => setTimeout(r, delay));
          assertRunning();
          remaining();
        } while (Date.now() < end);
      };
      if (ready) {
        while (!engine.ready && engine.phase !== 'disposed') {
          await pause(25);
        }
        assertRunning();
        if (frames === undefined && ms === undefined) return { ready: !!engine.ready, ...frameMeta(engine) };
      }
      if (ms !== undefined && frames === undefined) {
        await pause(ms);
        return { waitedMs: ms, ...frameMeta(engine) };
      }
      const need = frames ?? 1;
      if (engine.dev.halted || engine.dev.headless) {
        const { rendered, after } = await advance(need, true, remaining);
        if (rendered < need) throw new RpcError('state', `expected ${need} rendered frames, observed ${rendered}`);
        return { waitedFrames: rendered, mode: 'step', ...after };
      }
      const target = (engine.renderCount ?? 0) + need;
      while ((engine.renderCount ?? 0) < target && engine.phase !== 'disposed') {
        await pause(8);
      }
      assertRunning();
      return { waitedFrames: need, mode: 'live', ...frameMeta(engine) };
    },
  });

  reg.register('engine.reload', {
    summary: 'Hot reload a loaded model by path or swap a registered material or system module. Without a path, assets and all return reloaded:false. Check engine.status with sources:true for edits needing a restart.',
    mutates: true,
    params: {
      kind: { type: 'string', enum: ['assets', 'module', 'material', 'all'] },
      path: { type: 'string' },
    },
    anyOf: [
      { properties: { kind: { enum: ['assets', 'all'] } } },
      { required: ['path'], properties: { path: { minLength: 1 } } },
    ],
    async handler({ kind = 'assets', path }) {
      if (kind === 'module') {
        const file = engine.hot._scriptPath(resolve(ctx.root, path));
        if (ctx.entry && !relative(engine.hot._scriptPath(ctx.entry), file)) throw new RpcError('state', 'Restart for entry edits. Only reload modules exporting install(engine).');
        if (engine.hot._modules.has(file)) await engine.hot._reloadSystemModule(file);
        else await engine.hot.loadModule(file);
        return { reloaded: true, kind, path };
      }
      if (kind === 'material') {
        const result = await engine.hot._reloadMaterial(engine.hot._scriptPath(resolve(ctx.root, path)));
        if (!result.applied) throw new RpcError('state', 'Material was not replaced: ' + result.reason + (result.detail ? '. ' + result.detail : ''), result);
        return { reloaded: true, kind, path, replaced: result.replaced, version: result.version };
      }
      if (path) {
        const ok = await engine.assets.reload(path);
        if (ok) invalidateScreen(engine);
        return { reloaded: !!ok, kind: 'assets', path };
      }
      // dev.reloadAssets expects a replacement manifest from Vite. Native owns file-backed models.
      return { reloaded: false, kind, reason: 'Pass the path of a loaded model. Native does not bulk reload assets.' };
    },
  });

  reg.register('engine.quit', {
    summary: 'Dispose the engine and exit cleanly after replying.',
    mutates: true,
    params: { delayMs: { type: 'number', integer: true, min: 0, max: 5000 } },
    handler({ delayMs = 20 }) {
      setTimeout(() => { engine.dispose().catch(() => {}); }, delayMs).unref?.();
      return { quitting: true, delayMs };
    },
  });

  reg.register('engine.errors', {
    summary: 'Inspect runtime errors and gameplay faults. Repeated entries are deduplicated.',
    params: { limit: { type: 'number', integer: true, min: 1, max: 200 } },
    handler({ limit = 20 }) {
      const f = engine.faults?.describe() ?? { count: 0, last: [], stopped: null, log: null };
      const devErr = engine.dev.error ? { where: engine.dev.error.where, message: engine.dev.error.message, code: engine.dev.error.code } : null;
      return { count: f.count, stopped: f.stopped, log: f.log, devError: devErr, items: (f.last || []).slice(-limit) };
    },
  });

  reg.register('engine.logs', {
    summary: 'Read buffered console logs captured while the bridge is running.',
    params: {
      since: { type: 'number', integer: true, min: 0 },
      level: { type: 'string', enum: ['log', 'info', 'warn', 'error'] },
      limit: { type: 'number', integer: true, min: 1, max: 512 },
    },
    handler({ since = 0, level, limit = 50 }) {
      let items = logs.filter(l => l.id > since);
      if (level) items = items.filter(l => l.level === level);
      const total = items.length;
      return { total, cursor: logs.at(-1)?.id ?? 0, items: items.slice(-limit) };
    },
  });

  reg.register('engine.sessions', {
    summary: 'List live Native dev sessions and process IDs registered under devRoot.',
    handler() {
      return { root: ctx.root, currentPid: process.pid, sessions: readSessions(ctx.root).map(({ token, ...session }) => session) };
    },
  });

  reg.register('engine.tasks', {
    summary: 'Check async task status (all or by id).',
    params: { id: { type: 'string' } },
    handler({ id }) {
      if (id) {
        const t = reg.getTask(id);
        if (!t) throw new RpcError('not_found', `unknown task "${id}"`);
        return t;
      }
      return { tasks: reg.listTasks() };
    },
  });
}

function safeJson(v) {
  try {
    if (isNativeError(v)) return v.stack || String(v);
    return JSON.stringify(v);
  } catch { return String(v); }
}
