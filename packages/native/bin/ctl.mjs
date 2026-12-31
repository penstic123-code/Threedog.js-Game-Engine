#!/usr/bin/env node
// Lightweight CLI for the ThreeDog Native unified runtime control protocol (shares src/control/client.js).
// Usage:
//   node bin/ctl.mjs sessions [--root dir]
//   node bin/ctl.mjs <method> [jsonParams] [--root dir] [--pid N] [--name str] [--view json] [--timeout ms]
import { connect, listSessions, waitForSession } from '../src/control/client.js';

const argv = process.argv.slice(2);
if (argv.includes('--report') || argv.includes('--before')) {
  // Handle saved reports before looking for sessions or opening a socket.
  try {
    const { benchSummary } = await import('./benchSummary.mjs');
    const output = JSON.stringify(benchSummary(argv), null, 2);
    await new Promise(resolve => process.stdout.write(output + '\n', resolve));
    process.exit(0);
  } catch (err) {
    console.error(JSON.stringify({ ok: false, kind: 'report', message: err.message }));
    process.exit(1);
  }
}
let root = process.cwd(), pid, name, view, timeoutMs = 30000;
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--root') root = argv[++i];
  else if (a === '--pid') pid = Number(argv[++i]);
  else if (a === '--name') name = argv[++i];
  else if (a === '--view') view = JSON.parse(argv[++i]);
  else if (a === '--timeout') timeoutMs = Number(argv[++i]);
  else if (a === '-h' || a === '--help') {
    console.log('Offline: node bin/ctl.mjs profiler.optimizations --report after.bench.json [--before before.bench.json]');
    console.log('Usage: node bin/ctl.mjs sessions | status | shot <file.png> [frames] | reload <material|module> <path> | <method> [jsonParams] [--root dir] [--pid N] [--name str] [--view json] [--timeout ms]');
    process.exit(0);
  } else pos.push(a);
}

const cmd = pos[0];
if (!cmd || cmd === 'sessions') {
  console.log(JSON.stringify(listSessions(root).map(({ pid, name, sessionId, startedAt }) => ({ pid, name, sessionId, startedAt })), null, 2));
  process.exit(0);
}

try {
  if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) throw Error('Expected --pid followed by a positive process ID');
  if (argv.includes('--name') && !name) throw Error('Expected --name followed by a session name');
  // Only an explicit status timeout waits through startup. Never queue a
  // mutation for a future session, or turn the default status into a wait.
  const wait = cmd === 'status' && argv.includes('--timeout');
  if (cmd === 'status' && pos.length !== 1) throw Error('Usage: status [--pid N] [--timeout ms]');
  if (wait && (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 120000))
    throw Error('status --timeout expects 50..120000 milliseconds');
  const deadline = Date.now() + timeoutMs;
  const remaining = () => {
    const ms = deadline - Date.now();
    if (ms <= 0) throw Error(`Timed out after ${timeoutMs} ms waiting for status`);
    return ms;
  };
  const found = wait && await waitForSession({ root, pid, name }, { timeoutMs, pollMs: Math.min(100, timeoutMs) });
  const sessions = listSessions(root);
  if (!sessions.length) throw Error('No live session. If starting, use live status --timeout 30000. Otherwise keep npm start -- --dev --headless running in the project.');
  if (pid === undefined && sessions.filter(s => !name || s.name === name).length > 1) throw Error('Multiple sessions. Use sessions and pass --pid N.');
  const client = await connect({ root, pid, name, sessionId: found?.sessionId, timeoutMs });
  let res;
  if (cmd === 'shot') {
    if (!pos[1] || pos.length > 3) throw Error('Usage: shot <file.png> [frames]');
    const frames = Number(pos[2] ?? 1);
    if (!Number.isInteger(frames) || frames < 1 || frames > 1800) throw Error('Expected 1..1800 frames');
    await client.call('engine.wait', { ready: true, frames });
    res = await client.call('capture.frame', { path: pos[1] }, { meta: true });
    res.pid = client.pid;
  } else if (cmd === 'status') {
    if (wait) {
      const ms = remaining();
      await client.call('engine.wait', { ready: true, timeoutMs: Math.max(50, ms) }, { timeoutMs: ms });
    }
    res = await client.call('engine.status', { sources: true }, { view, meta: true, timeoutMs: wait ? remaining() : timeoutMs });
  } else if (cmd === 'reload') {
    if (!['module', 'material'].includes(pos[1]) || !pos[2] || pos.length !== 3) throw Error('Usage: reload <material|module> <path>');
    res = await client.call('engine.reload', { kind: pos[1], path: pos[2] }, { meta: true });
  } else {
    res = await client.call(cmd, pos[1] ? JSON.parse(pos[1]) : {}, { view, meta: true });
  }
  console.log(JSON.stringify(res, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, kind: err.kind || 'failed', message: err.message, data: err.data }, null, 2));
  process.exit(1);
}
