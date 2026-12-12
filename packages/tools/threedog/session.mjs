// Persistent session: `threedog play` starts ONE small node process per workspace (and `play --stop` ends it) so later bridge commands skip node-side module
// loading and the cold first request (measured: ~0.3 s of a ~0.6 s command). It is only a cache: every command works identically without it.
//   .threedog/session.json { port, token, pid }   written by the session, deleted when it exits (idle timeout, `play --stop`, signal)
// The session listens on 127.0.0.1 only, with a random token (same model as the dev bridge). Requests run one at a time, in arrival order,
// because step / press are order-dependent. Each request carries the caller's cwd (relative --file paths resolve against it).
import http from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, mkdirSync, rmSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry } from '../lib/cli-args.mjs';
import { writeAtomic } from '../lib/atomic.mjs';
import { readBody, jsonReply, orderedQueue, sameToken } from '../vite/local.js';

const file = dir => join(dir, '.threedog/session.json');
const DEFAULT_MINUTES = 30;   // as long as a dev server that play started keeps running idle (THREEDOG_AUTOSTOP_MIN): the session ends that server with itself
const CALL_MS = 600000;   // a long verify may run minutes: a shorter client wait would give up on a command that is still running, and the retry would run it twice
const MAX_BODY = 1 << 20;

/** { port, token, pid } of the live session of this workspace, or null (a file left by a dead process is deleted here) */
function readSession(dir) {
  if (!existsSync(file(dir))) return null;
  let s;
  try { s = JSON.parse(readFileSync(file(dir), 'utf8')); process.kill(s.pid, 0); return s; }
  catch (e) {
    if (s && e.code === 'EPERM') return s;   // alive, owned by another user: still a session
    // a file that does not parse may be mid-write: only a stale one is removed; a dead pid in a complete file is removed at once
    if (!s) { try { if (Date.now() - statSync(file(dir)).mtimeMs < 5000) return null; } catch { return null; } }
    try { rmSync(file(dir), { force: true }); } catch { /* another caller removed it */ }
    return null;
  }
}

/** Run one command through the session: its execute() result, or null when there is no (reachable) session so the caller runs it directly */
export async function viaSession(dir, cmd, args, page) {
  const s = readSession(dir);
  if (!s) return null;
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${s.port}/run`, { method: 'POST', headers: { 'x-threedog-token': s.token }, signal: AbortSignal.timeout(CALL_MS),
      body: JSON.stringify({ cmd, args, page, cwd: process.cwd() }) });
  } catch (e) {
    // a timeout means the command ran (and is stuck): re-running it directly could repeat a step, so say so instead of falling back
    if (e.name === 'TimeoutError') return { ok: false, code: 'command-error', summary: 'session timeout', runtime: null, data: null, text: `✗ the session did not answer for ${CALL_MS / 1000} s (threedog play --stop, then threedog play and retry)` };
    // only a refused connection proves the command never started; a reset in the middle may have run it already, so say that instead of running it again
    if ((e.cause?.code ?? e.code) === 'ECONNREFUSED') return null;
    return { ok: false, code: 'command-error', summary: 'session connection lost', runtime: null, data: null, text: `✗ the session connection broke while the command ran (${e.cause?.code ?? e.message}); it may have run: check with threedog status, then retry` };
  }
  return res.ok ? res.json() : null;
}

/** The long-lived side (run as `node session.mjs --serve <dir> <minutes>`): serves until idle for `minutes` */
async function serve(dir, minutes) {
  const { execute } = await import('./dispatch.mjs');
  const token = randomBytes(16).toString('hex');
  const inOrder = orderedQueue();
  let last = Date.now(), busy = 0, exiting = false, idle = null;   // busy: commands accepted and not finished (never exit under one)
  // the dev server that threedog play started belongs to this working run: it goes down with the session (play.json exists only for servers play started)
  const cleanup = async () => {
    if (exiting) return;
    exiting = true;
    clearInterval(idle);
    try { if (existsSync(join(dir, '.threedog/play.json'))) await (await import('./play.mjs')).stopServer(dir, { session: false }); } catch { /* best effort */ }
    try { if (JSON.parse(readFileSync(file(dir), 'utf8')).token === token) rmSync(file(dir), { force: true }); } catch { /* already gone */ }
  };
  const bye = async () => { await cleanup(); process.exit(0); };
  const server = http.createServer((req, res) => {
    const reply = jsonReply(res);
    if (!sameToken(req.headers['x-threedog-token'], token)) { res.writeHead(403).end(); return; }
    readBody(req, MAX_BODY).then(buf => {
      last = Date.now();
      if (req.url === '/stop') { cleanup().finally(() => { res.end('bye', () => process.exit(0)); }); return; }
      busy++;
      inOrder(async () => {
        let out;
        try {
          const { cmd, args, page, cwd } = JSON.parse(String(buf));
          try { process.chdir(cwd); } catch { /* caller's directory is gone: keep ours */ }
          out = await execute(dir, cmd, args, { page });
        } catch (e) { out = { ok: false, code: 'command-error', summary: e.message, runtime: null, data: null, text: '✗ ' + e.message }; }
        last = Date.now(); busy--;
        reply(200, out);
      });
    }, e => reply(413, { ok: false, error: String(e.message) }));
  });
  server.listen(0, '127.0.0.1', () => {
    mkdirSync(join(dir, '.threedog'), { recursive: true });
    writeAtomic(file(dir), JSON.stringify({ port: server.address().port, token, pid: process.pid, minutes }));
  });
  idle = setInterval(() => { if (!busy && Date.now() - last > minutes * 60000) bye(); }, 5000);
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, bye);
}

/** Start the session of this workspace unless one runs (`threedog play` calls this; there is no command of its own). Does not wait for it: a command sent before it listens just runs directly */
export function startSession(dir, minutes = DEFAULT_MINUTES) {
  if (readSession(dir)) return false;
  try { spawn(process.execPath, [fileURLToPath(import.meta.url), '--serve', dir, String(minutes)], { detached: true, stdio: 'ignore', windowsHide: true }).unref(); return true; }
  catch { return false; }
}

/** Stop the session of this workspace if one runs (`threedog play --stop` calls this) → whether there was one */
export async function stopSession(dir) {
  const s = readSession(dir);
  if (!s) return false;
  try { await fetch(`http://127.0.0.1:${s.port}/stop`, { method: 'POST', headers: { 'x-threedog-token': s.token } }); }
  catch { try { process.kill(s.pid); } catch { /* already gone */ } }
  rmSync(file(dir), { force: true });
  return true;
}

if (process.argv[2] === '--serve' && isEntry(import.meta.url)) serve(process.argv[3], +process.argv[4] || DEFAULT_MINUTES);
