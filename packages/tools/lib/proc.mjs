// Run npm without a shell. Under `npm run` / `npm test`, npm_execpath points at npm's JavaScript entry, which node runs directly (no shell joining
// arguments unquoted, paths with spaces are safe). Outside npm, the npm-cli.js next to the node binary is used; a shell is the last resort.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, join, dirname, resolve } from 'node:path';

function npmCli() {
  const e = process.env.npm_execpath;
  if (e && basename(e) === 'npm-cli.js' && existsSync(e)) return e;
  for (const p of [join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')])
    if (existsSync(p)) return p;
  return null;
}

/** spawnSync for npm with args; opts as spawnSync (encoding defaults to utf8) */
export function npm(args, opts = {}) {
  const cli = npmCli(), o = { encoding: 'utf8', ...opts };
  if (cli) return spawnSync(process.execPath, [cli, ...args], o);
  const q = a => /[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a;
  return spawnSync('npm', process.platform === 'win32' ? args.map(q) : args, { ...o, shell: process.platform === 'win32' });
}

/** End a process and everything it started (npm runs through a shell on Windows, check spawns tsc): taskkill /T there, the process group elsewhere */
export function killTree(pid) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else try { process.kill(-pid, 'SIGTERM'); } catch { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
}

function probeExecutable(binPath, versionFlag) {
  const scriptMode = /\.(mjs|cjs|js)$/i.test(binPath);
  if ((binPath.includes('/') || binPath.includes('\\') || scriptMode) && !existsSync(binPath)) return null;
  const proc = spawnSync(
    scriptMode ? process.execPath : binPath,
    scriptMode ? [binPath, versionFlag] : [versionFlag],
    { encoding: 'utf8', shell: false, timeout: 15000 }
  );
  if (proc.error || proc.status !== 0) return null;
  const verLine = (proc.stdout || proc.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
  return { bin: binPath, version: verLine, isScript: scriptMode };
}

// An explicit setting takes precedence, even if the configured program is missing.
export function findExecutable(name, versionFlag, configured) {
  const probe = bin => probeExecutable(bin, versionFlag);
  if (configured) {
    const raw = String(configured);
    const resolvedPath = resolve(raw);
    const match = probe(existsSync(resolvedPath) ? resolvedPath : raw);
    return match || { missing: true, explicit: raw };
  }
  const locator = process.platform === 'win32' ? 'where' : 'which';
  const lookup = spawnSync(locator, [name], { encoding: 'utf8', shell: false, timeout: 10000 });
  if (lookup.status === 0 && lookup.stdout.trim()) {
    const candidate = lookup.stdout.trim().split(/\r?\n/)[0].trim();
    const match = probe(candidate);
    if (match) return match;
  }
  return probe(name);
}
