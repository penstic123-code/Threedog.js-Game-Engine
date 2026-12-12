// Native dev bridge: speaks the exact same HTTP + .threedog/dev.json protocol as packages/tools/vite/vite-threedog-bridge.js
// so the existing threedog CLI and MCP server drive native games without changing packages/tools.
import http from 'node:http';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLocalRequest, readBody, orderedQueue, jsonReply } from '../../tools/vite/local.js';
import { localOrigin } from '../../tools/devinfo.mjs';
import { pngFromPixels } from '../../tools/lib/pngBuild.mjs';
import { codedError } from '../../engine/core/base/errorHints.js';

const MAX_BODY = 32 << 20;

export async function startDevBridge(engine, { root = process.cwd() } = {}) {
  const absRoot = resolve(root);
  const token = randomBytes(16).toString('hex');
  const file = resolve(absRoot, '.threedog/dev.json');
  const inOrder = orderedQueue();

  class NativeKeyboardEvent {
    constructor(type, init = {}) { this.type = type; this.code = init.code || ''; }
  }
  const dispatchToEngine = ev => {
    if (ev?.type === 'keydown' && ev.code) engine.input._keyDown(ev.code, 'keyboard');
    else if (ev?.type === 'keyup' && ev.code) engine.input._keyUp(ev.code);
    return true;
  };
  const had = k => Object.prototype.hasOwnProperty.call(globalThis, k);

  async function exec(cmd) {
    // Scope minimal browser globals strictly to each bridge command so Node/native module guards stay honest outside exec().
    const saved = [
      ['window', () => globalThis, false],
      ['location', () => ({ pathname: '/', search: '', href: 'native:///' }), false],
      ['KeyboardEvent', () => NativeKeyboardEvent, false],
      ['engine', () => engine, true],
      ['dispatchEvent', () => dispatchToEngine, true],
    ].map(([k, make, force]) => {
      const existed = had(k);
      const prev = globalThis[k];
      if (!existed || force) globalThis[k] = make();
      return [k, existed, prev];
    });
    try {
      if (cmd.op === 'eval') return await (0, eval)('(' + cmd.src + ')')(cmd.arg);
      if (cmd.op === 'shot') {
        await engine.ui.wait();
        engine._tools.render();
        const rgba = engine.renderer.readPixels();
        return pngFromPixels(engine.width, engine.height, rgba).toString('base64');
      }
      if (cmd.op === 'reload') return null;
      throw codedError('native-devbridge-op', `devBridge unknown op "${cmd.op}"`);
    } finally {
      for (const [k, existed, prev] of saved) {
        if (existed) globalThis[k] = prev;
        else delete globalThis[k];
      }
    }
  }

  const server = http.createServer((req, res) => {
    const url = (req.url || '').split('?')[0];
    if (url === '/__threedog/root') {
      if (!isLocalRequest(req)) { res.statusCode = 403; return res.end(); }
      return jsonReply(res)(200, { root: absRoot });
    }
    if (url === '/__threedog/cmd') {
      const reply = jsonReply(res);
      if (req.method !== 'POST' || !isLocalRequest(req)) {
        return reply(403, { ok: false, error: 'the bridge only accepts commands from the local command line' });
      }
      if (req.headers['x-threedog-token'] !== token) {
        return reply(401, { ok: false, error: 'wrong token · was the dev server restarted? just run the command again' });
      }
      readBody(req, MAX_BODY).then(async b => {
        try {
          const cmd = JSON.parse(String(b));
          if (cmd.op === 'ping') return reply(200, { ok: true, value: { live: !engine.dev.headless, headless: !!engine.dev.headless } });
          if (cmd.op === 'freeze-reload') return reply(200, { ok: true, value: true });
          if (cmd.op === 'close-headless') return reply(200, { ok: true, value: false });
          reply(200, { ok: true, value: (await inOrder(() => exec(cmd))) ?? null });
        } catch (e) {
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
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ port: addr.port, origin, token, pid: process.pid }));

  const cleanup = () => {
    try { if (JSON.parse(readFileSync(file, 'utf8')).token === token) rmSync(file); } catch { /* already gone */ }
  };
  server.on('close', cleanup);
  process.once('exit', cleanup);

  let closed = false;
  let closePromise = null;
  return {
    port: addr.port,
    origin,
    token,
    file,
    close() {
      if (closed) return closePromise;
      closed = true;
      // Remove exit listener and drop keep-alive sockets so repeated dispose cycles neither leak nor hang.
      process.off('exit', cleanup);
      cleanup();
      server.closeAllConnections?.();
      closePromise = new Promise(r => server.close(() => r()));
      return closePromise;
    },
  };
}
