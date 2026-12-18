#!/usr/bin/env node
// Lightweight CLI for the ThreeDog Native unified runtime control protocol (shares src/control/client.js).
// Usage:
//   node bin/ctl.mjs sessions [--root dir]
//   node bin/ctl.mjs <method> [jsonParams] [--root dir] [--pid N] [--name str] [--view json] [--timeout ms]
import { connect, listSessions } from '../src/control/client.js';

const argv = process.argv.slice(2);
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
    console.log('Usage: node bin/ctl.mjs sessions | <method> [jsonParams] [--root dir] [--pid N] [--name str] [--view json] [--timeout ms]');
    process.exit(0);
  } else pos.push(a);
}

const cmd = pos[0];
if (!cmd || cmd === 'sessions') {
  console.log(JSON.stringify(listSessions(root), null, 2));
  process.exit(0);
}

const params = pos[1] ? JSON.parse(pos[1]) : {};
try {
  const client = await connect({ root, pid, name, timeoutMs });
  const res = await client.call(cmd, params, { view, meta: true });
  console.log(JSON.stringify(res, null, 2));
} catch (err) {
  console.error(JSON.stringify({ ok: false, kind: err.kind || 'failed', message: err.message, data: err.data }, null, 2));
  process.exit(1);
}
