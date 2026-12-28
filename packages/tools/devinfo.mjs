// The one place that reads <workspace>/.threedog/dev.json (written by vite/vite-threedog-bridge.js) and decides whether the server in it is alive.
// Before this, connect / diagnose / play / doctor / how / paths each read the file themselves with three different "is it alive" tests.
// No imports from the rest of the tools (paths.mjs itself uses it), so it is safe to import from anywhere.
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const devFile = dir => join(dir, '.threedog/dev.json');

/**
 * What the record says about this workspace's dev server:
 *   { state: 'none' }                                   no dev.json
 *   { state: 'unreadable', file }                       the file exists but is not valid JSON (usually being written right now: retry)
 *   { state: 'stale', port, token, pid, file }          the recorded process is gone (a port it had may belong to ANOTHER game's server now)
 *   { state: 'live', port, token, pid, file }           the process exists (or the record has no pid); still not proof the port is the bridge: diagnose.probe asks it
 */
export function devServerInfo(dir) {
  const file = devFile(dir);
  if (!existsSync(file)) return { state: 'none', file };
  let dev;
  try { dev = JSON.parse(readFileSync(file, 'utf8')); } catch { return { state: 'unreadable', file }; }
  if (!dev || !dev.port) return { state: 'unreadable', file };
  return { state: dev.pid && !pidAlive(dev.pid) ? 'stale' : 'live', origin: `http://127.0.0.1:${dev.port}`, ...dev, file };
}

/**
 * Where a client on this machine reaches a server, from its httpServer.address(); the bridge writes it into dev.json as `origin`. Why not 'localhost':
 * the server binds 127.0.0.1 (vite/gameConfig.js) and a client's 'localhost' may try ::1, which some machines refuse (a TUN proxy, a security suite)
 * @param {{ address: string, port: number }} a
 */
export function localOrigin({ address, port }) {
  const host = !address || address === '0.0.0.0' || address === '::' ? '127.0.0.1' : address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${port}`;
}

/** Check the bridge without opening a page. A reused port may return an ordinary web page with HTTP 200. */
export async function bridgePing(dev) {
  const res = await fetch(`${dev.origin}/__threedog/cmd`, {
    method: 'POST', headers: { 'x-threedog-token': dev.token ?? '' }, body: '{"op":"ping"}',
    signal: AbortSignal.timeout(1500), redirect: 'manual',
  });
  if (res.status !== 200) {
    await res.body?.cancel();
    return { status: res.status, bridge: false, attached: false };
  }
  const data = await res.json().catch(e => { if (e instanceof SyntaxError) return null; throw e; });
  const v = data?.value;
  const bridge = data?.ok === true && (typeof v === 'boolean' ||   // older bridge
    typeof v?.live === 'boolean' && typeof v?.headless === 'boolean');
  return { status: res.status, bridge, attached: bridge && (v === true || v.live === true || v.headless === true) };
}

/** Is a page attached right now? Asked before a command that only wants to read one. */
export async function pageAttached(dir) {
  const dev = devServerInfo(dir);
  return dev.state === 'live' && await bridgePing(dev).then(r => r.attached, () => false);
}

/** Is a process with this pid running (EPERM counts: it exists, it is just not ours) */
export function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
