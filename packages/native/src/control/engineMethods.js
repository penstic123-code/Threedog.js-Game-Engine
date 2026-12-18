// engine.* control methods: lifecycle, stepping, waiting, capabilities, logs, errors, sessions, reload.
import { STEP } from '../../../engine/core/time/time.js';
import { PROTOCOL_VERSION, RpcError, frameMeta, readSessions } from './index.js';

const MAX_LOGS = 512;

export function registerEngineMethods(reg, engine, ctx) {
  const logs = [];
  let nextLogId = 1;
  let aiHalt = null;

  // Lightweight console tap while dev bridge is active; restored on close.
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error };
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

  async function stepOne() {
    if (!engine.ready) throw new RpcError('state', 'engine is still starting (ready=false); call engine.wait({ ready: true }) before stepping');
    const flight = engine.dev.step(STEP, { describe: false });
    if (flight) await flight;
    const stop = engine.faults?.describe().stopped;
    if (stop) throw new RpcError('state', `engine stopped: ${stop}`);
  }

  reg.register('engine.status', {
    summary: 'Concise runtime status (pass detail=true for fuller info).',
    params: { detail: { type: 'boolean' } },
    handler({ detail = false }) {
      const faults = engine.faults?.describe();
      const base = {
        protocolVersion: PROTOCOL_VERSION,
        backend: engine._backend?.backend ?? 'native-d3d12',
        pid: process.pid,
        sessionId: ctx.sessionId,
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
      };
      if (!detail) return base;
      return {
        ...base,
        root: ctx.root,
        nodeVersion: process.version,
        raytracing: !!engine.renderer?.raytracing,
        method: engine._backend?.method ?? null,
        vram: engine.describe?.().vram ?? null,
        quality: engine.quality?.describe?.() ?? null,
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
    summary: 'Discover registered control methods and optional schema.',
    params: { prefix: { type: 'string' }, detail: { type: 'boolean' } },
    handler({ prefix = '', detail = false }) {
      const list = reg.listMethods(prefix);
      return {
        protocolVersion: PROTOCOL_VERSION,
        count: list.length,
        methods: detail ? list : list.map(m => ({ name: m.name, summary: m.summary })),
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
    summary: 'Advance the simulation by N fixed frames (1/60 s each).',
    mutates: true,
    advances: true,
    params: {
      frames: { type: 'number', integer: true, min: 1, max: 3600 },
      seconds: { type: 'number', min: 0.001, max: 60 },
      render: { type: 'boolean' },
    },
    async handler({ frames, seconds, render = true }) {
      const count = frames ?? (seconds !== undefined ? Math.max(1, Math.round(seconds / STEP)) : 1);
      const tempHalt = engine.dev.halted ? null : engine.dev.halt('ai-step');
      const before = frameMeta(engine);
      try {
        for (let i = 0; i < count && engine.phase !== 'disposed'; i++) await stepOne();
        if (render && count === 0) engine._tools.render();
      } finally {
        tempHalt?.remove();
      }
      return { stepped: count, before, after: frameMeta(engine) };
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
      const deadline = Date.now() + timeoutMs;
      if (ready) {
        while (!engine.ready && engine.phase !== 'disposed') {
          if (Date.now() > deadline) throw new RpcError('timeout', `engine.wait({ ready: true }) timed out after ${timeoutMs} ms`);
          await new Promise(r => setTimeout(r, 25));
        }
        if (frames === undefined && ms === undefined) return { ready: !!engine.ready, ...frameMeta(engine) };
      }
      if (ms !== undefined && frames === undefined) {
        await new Promise(r => setTimeout(r, ms));
        return { waitedMs: ms, ...frameMeta(engine) };
      }
      const need = frames ?? 1;
      if (engine.dev.halted || engine.dev.headless) {
        for (let i = 0; i < need && engine.phase !== 'disposed'; i++) await stepOne();
        return { waitedFrames: need, mode: 'step', ...frameMeta(engine) };
      }
      const target = (engine.renderCount ?? 0) + need;
      while ((engine.renderCount ?? 0) < target && engine.phase !== 'disposed') {
        if (Date.now() > deadline) throw new RpcError('timeout', `engine.wait timed out waiting for ${need} frames`);
        await new Promise(r => setTimeout(r, 8));
      }
      return { waitedFrames: need, mode: 'live', ...frameMeta(engine) };
    },
  });

  reg.register('engine.reload', {
    summary: 'Trigger asset/module/material hot reload if supported.',
    mutates: true,
    params: {
      kind: { type: 'string', enum: ['assets', 'module', 'material', 'all'] },
      path: { type: 'string' },
    },
    async handler({ kind = 'assets', path }) {
      if (kind === 'module') {
        if (!path) throw new RpcError('arg.missing', 'engine.reload kind=module requires path');
        await engine.hot.loadModule(path);
        return { reloaded: true, kind, path };
      }
      if (kind === 'material') {
        if (!path) throw new RpcError('arg.missing', 'engine.reload kind=material requires path');
        await engine.hot.loadMaterial(path);
        return { reloaded: true, kind, path };
      }
      if (path) {
        const ok = await engine.assets.reload(path);
        return { reloaded: !!ok, kind: 'assets', path };
      }
      if (typeof engine.dev.reloadAssets === 'function') {
        await engine.dev.reloadAssets();
        return { reloaded: true, kind };
      }
      return { reloaded: false, kind, reason: 'pass path for a specific asset/module/material reload' };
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
    summary: 'Read deduplicated runtime faults and gameplay error.',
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
    summary: 'List live native dev sessions registered under devRoot.',
    handler() {
      return { root: ctx.root, currentPid: process.pid, sessions: readSessions(ctx.root) };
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
  try { return JSON.stringify(v); } catch { return String(v); }
}
