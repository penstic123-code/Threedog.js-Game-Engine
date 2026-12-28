// Shared JS SDK for controlling a running ThreeDog Native game over the dev bridge.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isPidAlive, readSessions } from './index.js';

export function listSessions(root = process.cwd()) {
  return readSessions(root);
}

export function resolveSession({ root = process.cwd(), pid, name, sessionId } = {}) {
  const abs = resolve(root);
  // Every supplied selector identifies the same session, including in the legacy file.
  const matches = s => (pid === undefined || s.pid === Number(pid))
    && (name === undefined || s.name === name) && (sessionId === undefined || s.sessionId === sessionId);
  let match = readSessions(abs).find(matches);
  if (!match) {
    try {
      const dev = JSON.parse(readFileSync(join(abs, '.threedog', 'dev.json'), 'utf8'));
      if (isPidAlive(dev.pid) && matches(dev)) match = dev;
    } catch { /* none */ }
  }
  if (!match) throw new Error(`no live native session found under ${abs}`);
  return match;
}

export async function waitForSession(opts = {}, { timeoutMs = 30000, pollMs = 150, child = null } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error(`game process exited early with code ${child.exitCode}`);
    try { return resolveSession(opts); } catch { /* retry */ }
    await new Promise(r => setTimeout(r, pollMs));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for native session under ${resolve(opts.root || process.cwd())}`);
}

export class NativeClient {
  constructor(session, { timeoutMs = 30000, root = process.cwd() } = {}) {
    this.session = session;
    this.timeoutMs = timeoutMs;
    this.root = resolve(root);
    this._nextId = 1;
  }

  get pid() { return this.session.pid; }
  get origin() { return this.session.origin; }

  reconnect(opts = {}) {
    this.session = resolveSession({ root: this.root, ...opts });
    return this.session;
  }

  async _post(body, timeoutMs = this.timeoutMs) {
    const id = body.id ?? `r${this._nextId++}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    let res, json;
    try {
      res = await fetch(`${this.session.origin}/__threedog/cmd`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-threedog-token': this.session.token },
        body: JSON.stringify({ ...body, id }),
        signal: ctrl.signal,
      });
      json = await res.json();
    } catch (e) {
      if (e?.name === 'AbortError') throw new Error(`RPC timeout after ${timeoutMs} ms (${body.method || body.op})`);
      if (res) throw new Error(`invalid JSON reply (HTTP ${res.status})`);
      throw new Error(`cannot reach native bridge at ${this.session.origin} (pid ${this.session.pid}): ${e?.message || e}`);
    } finally {
      clearTimeout(timer);
    }
    if (!json.ok) {
      const msg = typeof json.error === 'string' ? json.error : (json.error?.message || 'RPC failed');
      const err = new Error(msg);
      if (json.error && typeof json.error === 'object') Object.assign(err, json.error);
      throw err;
    }
    return json;
  }

  async call(method, params = {}, opts = {}) {
    const r = await this._post({ op: 'call', method, params, ...(opts.view ? { view: opts.view } : {}) }, opts.timeoutMs);
    return opts.meta ? r : r.value;
  }

  async batch(calls, opts = {}) {
    const r = await this._post({ op: 'batch', calls, stopOnError: opts.stopOnError ?? true }, opts.timeoutMs);
    return r.value;
  }

  async ping() { return (await this._post({ op: 'ping' })).value; }
}

export async function connect(opts = {}) {
  const session = resolveSession(opts);
  return new NativeClient(session, { timeoutMs: opts.timeoutMs, root: opts.root });
}
