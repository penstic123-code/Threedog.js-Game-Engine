// Native dev bridge: speaks the same HTTP + .threedog/dev.json protocol as packages/tools/vite/vite-threedog-bridge.js
// plus structured RPC (`op: 'call' | 'batch'`), multi-process sessions, and error-log mirroring.
import http from 'node:http';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLocalRequest, jsonReply, orderedQueue, readBody, sameToken } from '../../tools/vite/local.js';
import { localOrigin } from '../../tools/devinfo.mjs';
import { codedError } from '../../engine/core/base/errorHints.js';
import { PROTOCOL_VERSION, createControlRegistry, formatError, frameMeta, writeSessionFile } from './control/index.js';
import { registerEngineMethods } from './control/engineMethods.js';
import { registerSceneMethods } from './control/sceneMethods.js';
import { encodePng, readRawPixels, registerCaptureMethods } from './control/captureMethods.js';
import { registerInputUiGameMethods } from './control/inputUiGameMethods.js';
import { registerProfilerMethods } from './control/profilerMethods.js';

const MAX_BODY = 32 << 20;

function formatClock(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function startDevBridge(engine, { root = process.cwd(), sdl = null, name = 'threedog-native' } = {}) {
  const absRoot = resolve(root);
  const token = randomBytes(16).toString('hex');
  const sessionId = randomBytes(8).toString('hex');
  const file = resolve(absRoot, '.threedog/dev.json');
  const errorLogFile = resolve(absRoot, '.threedog/errors.log');
  const inOrder = orderedQueue();
  const allowEval = process.env.THREEDOG_DEV_NO_EVAL !== '1';
  const startedAt = Date.now();

  mkdirSync(dirname(file), { recursive: true });
  try { writeFileSync(errorLogFile, `# threedog native dev ${new Date(startedAt).toISOString()} pid ${process.pid}\n`); } catch { /* best effort */ }

  function recordFault(entry) {
    try {
      const tick = engine.time?.ticks ?? 0;
      const msg = `[${entry.code || 'native-error'}] ${String(entry.message || '').replace(/\r?\n/g, ' ')}`;
      const block = `[browser ${entry.level || 'error'}] ${formatClock()} tick ${tick}\npage| native:///\npage| ${msg}\npage| at ${entry.where || 'native'}\n\n`;
      appendFileSync(errorLogFile, block);
    } catch { /* never throw from error mirror */ }
  }

  const ctx = { root: absRoot, sdl, name, sessionId, lastCapture: null };
  const registry = createControlRegistry(engine, ctx);
  registerEngineMethods(registry, engine, ctx);
  registerSceneMethods(registry, engine, ctx);
  registerCaptureMethods(registry, engine, ctx);
  registerInputUiGameMethods(registry, engine, ctx);
  registerProfilerMethods(registry, engine, ctx);

  class NativeKeyboardEvent {
    constructor(type, init = {}) { this.type = type; this.code = init.code || ''; }
  }
  const dispatchToEngine = ev => {
    if (ev?.type === 'keydown' && ev.code) {
      if (sdl) sdl.handle({ type: 'keydown', code: ev.code });
      else engine.input._keyDown(ev.code, 'keyboard');
    } else if (ev?.type === 'keyup' && ev.code) {
      if (sdl) sdl.handle({ type: 'keyup', code: ev.code });
      else engine.input._keyUp(ev.code);
    }
    return true;
  };
  const had = k => Object.prototype.hasOwnProperty.call(globalThis, k);

  async function exec(cmd) {
    if (cmd.op === 'call') {
      const r = await registry.invoke(cmd.method, cmd.params, { view: cmd.view, requestId: cmd.id });
      return { __rpc: true, id: cmd.id ?? null, value: r.value, frame: r.frame, startedFrame: r.startedFrame };
    }
    if (cmd.op === 'batch') {
      const r = await registry.invokeBatch(cmd.calls, { stopOnError: cmd.stopOnError ?? true });
      return { __rpc: true, id: cmd.id ?? null, value: r.results, frame: r.frame };
    }
    if (cmd.op === 'shot') {
      let raw;
      if (cmd.cached && ctx.lastCapture) {
        raw = ctx.lastCapture;
      } else {
        const withUI = cmd.withUI !== false;
        if (withUI) await engine.ui.wait();
        engine._tools.render();
        raw = readRawPixels(engine, withUI);
        ctx.lastCapture = raw;
      }
      const outWidth = typeof cmd.width === 'number' && cmd.width > 0 ? cmd.width : null;
      const { png } = await encodePng(raw.rgba, raw.width, raw.height, { outWidth });
      return png.toString('base64');
    }
    if (cmd.op === 'reload') {
      return (await registry.invoke('engine.reload', { kind: cmd.kind || 'assets', path: cmd.path })).value;
    }

    // Legacy CLI/MCP eval path (disable via THREEDOG_DEV_NO_EVAL=1).
    if (cmd.op === 'eval') {
      if (!allowEval) throw codedError('native-devbridge-op', 'devBridge eval is disabled by THREEDOG_DEV_NO_EVAL=1; use structured op "call"');
      const saved = [
        ['window', () => globalThis, false],
        ['location', () => ({ pathname: '/', search: '', href: 'native:///' }), false],
        ['KeyboardEvent', () => NativeKeyboardEvent, false],
        ['engine', () => engine, true],
        ['dispatchEvent', () => dispatchToEngine, true],
        ['__threedogErrorCount', () => engine.faults?.describe().count ?? 0, true],
      ].map(([k, make, force]) => {
        const existed = had(k);
        const prev = globalThis[k];
        if (!existed || force) globalThis[k] = make();
        return [k, existed, prev];
      });
      try {
        return await (0, eval)('(' + cmd.src + ')')(cmd.arg);
      } finally {
        for (const [k, existed, prev] of saved) {
          if (existed) globalThis[k] = prev;
          else delete globalThis[k];
        }
      }
    }
    throw codedError('native-devbridge-op', `devBridge unknown op "${cmd.op}"`);
  }

  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/__threedog/root') {
      if (!isLocalRequest(req)) { res.statusCode = 403; return res.end(); }
      return jsonReply(res)(200, { root: absRoot, backend: 'native-d3d12', protocolVersion: PROTOCOL_VERSION });
    }
    if (url === '/__threedog/cmd') {
      const reply = jsonReply(res);
      if (req.method !== 'POST' || !isLocalRequest(req)) {
        return reply(403, { ok: false, error: 'the bridge only accepts commands from the local command line' });
      }
      if (!sameToken(req.headers['x-threedog-token'], token)) {
        return reply(401, { ok: false, error: 'wrong token · was the dev server restarted? just run the command again' });
      }
      readBody(req, MAX_BODY).then(async b => {
        let cmd;
        try { cmd = JSON.parse(String(b)); }
        catch (e) { return reply(400, { ok: false, error: `invalid JSON: ${e.message}` }); }
        try {
          if (cmd.op === 'ping') {
            return reply(200, { ok: true, id: cmd.id ?? null, value: { live: !engine.dev.headless, headless: !!engine.dev.headless, backend: 'native-d3d12', protocolVersion: PROTOCOL_VERSION, pid: process.pid, sessionId, ...frameMeta(engine) } });
          }
          if (cmd.op === 'freeze-reload') return reply(200, { ok: true, value: true });
          if (cmd.op === 'close-headless') return reply(200, { ok: true, value: false });
          const out = await inOrder(() => exec(cmd));
          if (out && out.__rpc) {
            return reply(200, { ok: true, id: out.id, value: out.value ?? null, frame: out.frame, ...(out.startedFrame !== undefined ? { startedFrame: out.startedFrame } : {}) });
          }
          reply(200, { ok: true, value: out ?? null });
        } catch (e) {
          if (cmd.op === 'call' || cmd.op === 'batch') {
            return reply(200, { ok: false, id: cmd.id ?? null, error: formatError(e) });
          }
          reply(200, { ok: false, error: String(e?.message || e) });
        }
      }, e => reply(413, { ok: false, error: String(e.message) }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => { server.off('error', rej); res(); });
  });

  const addr = server.address();
  const origin = localOrigin(addr);
  const sessionInfo = { port: addr.port, origin, token, pid: process.pid, sessionId, name, backend: 'native-d3d12', protocolVersion: PROTOCOL_VERSION, startedAt };
  writeFileSync(file, JSON.stringify(sessionInfo));
  const sessionFile = writeSessionFile(absRoot, sessionInfo);

  const cleanup = () => {
    try { if (JSON.parse(readFileSync(file, 'utf8')).token === token) rmSync(file, { force: true }); } catch { /* already gone */ }
    try { if (JSON.parse(readFileSync(sessionFile, 'utf8')).token === token) rmSync(sessionFile, { force: true }); } catch { /* already gone */ }
  };
  server.on('close', cleanup);
  process.once('exit', cleanup);

  let closed = false;
  let closePromise = null;
  return {
    port: addr.port,
    origin,
    token,
    sessionId,
    file,
    sessionFile,
    registry,
    recordFault,
    close() {
      if (closed) return closePromise;
      closed = true;
      registry.dispose();
      process.off('exit', cleanup);
      cleanup();
      server.closeAllConnections?.();
      closePromise = new Promise(r => server.close(() => r()));
      return closePromise;
    },
  };
}
