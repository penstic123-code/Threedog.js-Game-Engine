// Web only. Exercise the actual relay middleware without opening a browser or a port.
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as wait } from 'node:timers/promises';
import { TOKEN_COOKIE, devToken } from '../vite/local.js';
import errorRelay, { cutLog } from '../vite/vite-error-relay.js';
import { errorCount, errorMark, errorsSince } from '../threedog/errorlog.mjs';

export const name = 'Web error relay: repeated messages from different sources, log rotation and dev restart';

export async function run({ check }) {
  const root = mkdtempSync(join(tmpdir(), 'td-relay-')), log = join(root, '.threedog/errors.log');
  const httpServer = new EventEmitter(), logger = { error() {}, warn() {} };
  let report;
  const start = () => errorRelay().configureServer({
    config: { root, logger }, httpServer, middlewares: { use(path, handler) { report = handler; } },
  });
  const send = async (...items) => {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(items))]), {
      method: 'POST', headers: { host: 'localhost', cookie: TOKEN_COOKIE + '=' + devToken }, socket: { remoteAddress: '127.0.0.1' },
    });
    const res = { end() {} };
    await report(req, res);
    check('local page accepted', res.statusCode === 204);
  };
  try {
    start();
    const a = { type: 'error', msg: 'failed', src: 'a.js:2' }, b = { ...a, src: 'b.js:3' };
    await send({ type: 'warn', msg: 'malformed time', t: 1e30 });
    await send(a, b);
    const mark = errorMark(root), count = errorCount(root);
    check('a malformed client timestamp cannot hide a record or offset ids', mark.id === 3 && count === 2);
    await send(a);
    await wait(2100); // the relay flushes repeated errors every two seconds
    for (const cursor of [mark, count]) {
      const seen = errorsSince(root, cursor);
      check('the repeat belongs to the first call site', seen.length === 1 && seen[0].id === 2 && seen[0].source === a.src, JSON.stringify(seen));
    }
    const text = readFileSync(log, 'utf8');
    writeFileSync(log, cutLog(text, text.length - text.lastIndexOf('\n[browser ')));
    check('the retained repeat keeps its original id', errorsSince(root, mark).map(r => r.id).join() === '2');
    const before = errorMark(root);
    check('a read repeat is not new', !errorsSince(root, before).length);
    check('the relay registers a one-time cleanup on server close', httpServer.emit('close') && !httpServer.listenerCount('close'));
    start();
    await send({ ...a, msg: 'startup error' }, { type: 'warn', msg: 'warning' });
    check('a restarted dev server reports new errors even when ids restart', errorsSince(root, before).map(r => r.message).join() === 'startup error');
  } finally {
    httpServer.emit('close');
    rmSync(root, { recursive: true, force: true });
  }
}
