// threedog play | status | play --stop: start the game for the AI and answer "is it up, is it ready" in one call.
//   play     finds the workspace (cwd or -w), starts the dev server if none runs (detached, output in .threedog/dev.log), waits until the dev bridge
//            answers and the engine is ready, then says the page address and whether a headless or a live browser page is connected
//   status   ready / loading / page errors / halted state in two lines, and while loading waits or an asset failed, what it waits for (status --task <name>: one task);
//            when it cannot answer, which of five causes it is (diagnose.mjs)
//   play --stop   stops the server that play started (a server started by hand is closed in its own terminal) and the command session play started
// play also starts the command session (session.mjs): one small process that keeps the later bridge commands from loading the tools again
import { spawn } from 'node:child_process';
import { killTree } from '../lib/proc.mjs';
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { TOOLS } from '../paths.mjs';
import { bridgeDriver } from './connect.mjs';
import { probe, diagnose } from './diagnose.mjs';
import { readRuntime } from './runtime.mjs';
import { currentErrors, isError } from './errorlog.mjs';
import { oneLine } from '../lib/oneline.mjs';
import { pathProblem } from '../lib/node-version.mjs';
import { devServerInfo, pidAlive } from '../devinfo.mjs';
import { startSession, stopSession } from './session.mjs';
import { loadingText, loadingTask } from './commands.mjs';
import { evAttached } from './pageFns.mjs';

const BIN = join(TOOLS, 'bin/threedog.mjs'), wait = ms => new Promise(r => setTimeout(r, ms));
const playFile = dir => join(dir, '.threedog/play.json');
const tail = (file, n = 6) => { try { return readFileSync(file, 'utf8').split('\n').filter(l => l.trim()).slice(-n).join('\n'); } catch { return ''; } };

/** Start the dev server of this workspace in the background → { exited: () => code | null, log } */
function startServer(dir) {
  mkdirSync(join(dir, '.threedog'), { recursive: true });
  const log = join(dir, '.threedog/dev.log'), fd = openSync(log, 'w');
  const child = spawn(process.execPath, [BIN, 'dev'], { cwd: dir, detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
    env: { ...process.env, THREEDOG_AUTOSTOP_MIN: process.env.THREEDOG_AUTOSTOP_MIN || '30' } });   // a server play started exits by itself after 30 idle min (the bridge reads this)
  closeSync(fd);
  let code = null;
  child.on('exit', c => { code = c ?? 1; });
  child.unref();
  writeFileSync(playFile(dir), JSON.stringify({ pid: child.pid }));
  return { exited: () => code, log };
}

// Only poll a page that answered. Status needs the loading view as soon as the engine attaches.
export async function waitRuntime(driver, ms, field) {
  const until = Date.now() + ms;
  for (;;) {
    const result = await readRuntime(driver, Math.max(0, until - Date.now()));
    const { raw } = result;
    if (!raw || raw[field] || raw.error || raw.loading?.blocked || Date.now() >= until) return result;
    await wait(Math.min(100, Math.max(0, until - Date.now())));
    if (Date.now() >= until) return result;
  }
}

async function unavailable(dir, result) {
  const reason = result.raw?.error ? new Error('the page threw before the engine existed: ' + result.raw.error)
    : result.error ?? new Error('timed out waiting for the engine');
  return { ok: false, ...await diagnose(dir, reason) ?? { kind: 'command-error', text: '✗ ' + reason.message } };
}

export async function play(dir, { page, stop, timeout = 90000 } = {}) {
  if (stop) return stopServer(dir);
  if (pathProblem(dir)) return { ok: false, kind: 'no-server', text: `✗ ${pathProblem(dir)}` };
  let p = await probe(dir), started = false;
  // a default-port server found by scanning may be another project's: it does not stop this workspace from starting its own; one named in dev.json does
  if (p.state === 'missing' && !p.scanned) return { ok: false, ...await diagnose(dir, null, p) };
  if (p.busy) return { ok: false, ...await diagnose(dir, null, p) };   // alive but slow: a second server on top of it helps nobody
  if (p.scanned) p = { state: 'none' };
  if (p.state === 'none') {
    const srv = startServer(dir);
    started = true;
    const until = Date.now() + timeout;
    while (p.state !== 'ok' && Date.now() < until && srv.exited() === null) { await wait(500); p = await probe(dir); }
    if (p.state !== 'ok') {
      const out = tail(srv.log), code = srv.exited();
      return { ok: false, kind: code === null ? 'starting' : 'no-server', text: code === null
        ? `✗ The dev server was started but is not up after ${Math.round(timeout / 1000)} s (vite is still compiling or waiting).\nNext: wait, then threedog status.`
        : `✗ The dev server exited while starting (code ${code}).\n${out}\nNext: fix what the output above says, then threedog play again.` };
    }
  }
  const driver = bridgeDriver(dir, { page }), r = await waitRuntime(driver, timeout, 'ready');
  if (!r.raw?.attached) return unavailable(dir, r);
  startSession(dir);   // best effort: a failure only costs the speed-up, every command works without it
  const url = `${p.origin}${page ?? '/'}`;
  const how = r.raw.headless ? 'headless page connected (open the address in a browser for a live one)' : 'live browser page connected';
  return { ok: r.runtime.ready, runtime: r.runtime, data: { url, port: p.port, startedHere: started, headless: r.raw.headless },
    text: `${r.runtime.ready ? '✓' : '…'} Game at ${url} · dev server ${started ? 'started now' : 'already running'} · bridge connected · ${how}` };
}

export async function status(dir, { page, task } = {}) {
  const p = await probe(dir);
  if (p.state !== 'ok') return { ok: false, ...await diagnose(dir, null, p) };
  const driver = bridgeDriver(dir, { page }), result = await waitRuntime(driver, 25000, 'attached');
  const { runtime, raw } = result;
  if (!raw?.attached) return unavailable(dir, result);
  if (task) return { ...await loadingTask(driver, task), runtime };
  const errs = currentErrors(dir).filter(isError), last = errs.at(-1), lv = raw.loading;
  const loading = !lv ? 'no loading info' : lv.blocked ? 'startup BLOCKED by a failed asset' : lv.done ? `loading done${lv.failed ? `, ${lv.failed} asset${lv.failed === 1 ? '' : 's'} fell back` : ''}`
    : `still loading (waiting: ${lv.waiting})`;
  const bad = !runtime.ready || lv?.blocked || lv?.failed > 0 || errs.length > 0;   // an asset that fell back is a problem found, as the old loading command said
  const head = `${bad ? '✗' : '✓'} ${runtime.ready ? 'Ready' : 'Not ready'}: ${loading}, ${errs.length ? `${errs.length} page error${errs.length === 1 ? '' : 's'}` : 'no page errors'}`;
  const rs = raw.run, run = rs ? `
Run state: ${rs.state === 'frozen' ? `frozen(by ${rs.owners.join(', ')})` : rs.state}` : '';
  const stuck = raw.blockedModules ?? [], blocked = stuck.length ? `\nBlocked modules: ${stuck.join(', ')} (why: threedog catalog ${stuck[0]})` : '';
  // while loading waits or an asset failed: what it waits for and which asset failed (the old `loading` command; works while start() is stuck)
  const why = lv && (!lv.done || lv.failed || lv.blocked) ? '\n' + loadingText(await evAttached(driver, 'loading', {})).text : '';
  return { ok: !bad, runtime, data: { port: p.port, loading: lv, run: rs, errors: { count: errs.length, latest: last ?? null } },
    text: `${head}${last ? ` (latest E${last.id}: ${oneLine(last.message)}; threedog errors latest)` : ''}${run}${blocked}${why}` };
}

/** Ends the processes (on Windows with their children) and returns the pids still alive after a short wait; kill/alive can be replaced by a test. */
export async function endProcesses(pids, { kill = killTree, alive = pidAlive, tries = 10 } = {}) {
  for (const pid of pids) kill(pid);
  for (let i = 0; i < tries && pids.some(alive); i++) await wait(300);
  return pids.filter(alive);
}

/** Stop the dev server play started, then the command session (it only exists to speed up commands on that server) */
export async function stopServer(dir, { session = true } = {}) {
  const r = await stopDevServer(dir);
  if (session && await stopSession(dir)) r.text += '\nThe command session stopped too.';
  return r;
}

async function stopDevServer(dir) {
  const own = (() => { try { return JSON.parse(readFileSync(playFile(dir), 'utf8')).pid; } catch { return null; } })();
  if (!own || !pidAlive(own)) {
    // play's server is gone (it stops itself when idle and leaves play.json behind), so whatever answers now was started by hand
    rmSync(playFile(dir), { force: true });
    // a server started by hand stays up, but the headless browser its bridge opened (e.g. for threedog status) is closed: that one burns CPU
    // Only a dead recorded process proves this file stale. Never unlink after an async ping:
    // a manual server can be busy, starting, or replaced while the probe is in flight.
    const info = devServerInfo(dir);
    if (info.state === 'stale' || info.state === 'none') {
      if (info.state === 'stale') rmSync(join(dir, '.threedog/dev.json'), { force: true });
      return { ok: true, text: '✓ No recorded dev server is running; stale records were cleared.' };
    }
    const ping = info.state === 'live' ? await probe(dir, info) : null;
    if (!ping || ping.state !== 'ok') {
      return { ok: false, kind: ping?.refused ? 'unreachable' : ping?.busy ? 'busy' : 'stop-failed',
        text: '✗ Could not confirm the manually started dev server. Its record was kept. Retry later or check the terminal that started it.' };
    }
    const closed = await bridgeDriver(dir).closeHeadless().catch(() => false);
    return { ok: true, text: `✓ ${closed ? 'Closed the headless browser the dev bridge had opened' : 'No headless browser was open'}; `
      + 'the dev server was not started by threedog play, so it keeps running.\nNext: to stop it, close the terminal where you ran npm run dev.' };
  }
  // Kill only a process the dev bridge itself vouches for (it answers with the token in dev.json): a recorded pid alone may have been reused by an unrelated program
  // A busy server (page load, software rendering) can miss one probe: ask again before calling it gone. Still silent but dev.json names a live pid
  // (the server wrote that file itself, so it is this workspace's server, not a reused pid): it is stuck, not stopped, so stop it anyway.
  let live = (await probe(dir)).state === 'ok';
  for (let i = 0; !live && i < 2; i++) { await wait(1500); live = (await probe(dir)).state === 'ok'; }
  const devPid = devServerInfo(dir).pid, stuck = !live && !!devPid && pidAlive(devPid);
  if (!live && !stuck) {
    for (const f of [playFile(dir), join(dir, '.threedog/dev.json')]) rmSync(f, { force: true });
    return { ok: true, text: `✓ No dev server of this workspace answers any more (the record was removed${pidAlive(own) ? `; pid ${own} is alive but is not confirmed as the dev server, so it was left alone` : ''}).` };
  }
  const left = await endProcesses([...new Set([own, devPid].filter(Boolean))]);
  // the records are the only way to find the server again: keep them when a process is still there
  if (left.length) return { ok: false, kind: 'stop-failed', text: `✗ The dev server (pid ${left.join(', ')}) is still running; its record was kept.\nNext: end that process by hand (Task Manager, or ${process.platform === 'win32' ? 'taskkill /PID <pid> /T /F' : 'kill -9 <pid>'} in a terminal with the same rights), then run threedog play --stop again.` };
  for (const f of [playFile(dir), join(dir, '.threedog/dev.json')]) rmSync(f, { force: true });
  return { ok: true, text: '✓ Dev server stopped (the headless browser it opened closes with it).' };
}
