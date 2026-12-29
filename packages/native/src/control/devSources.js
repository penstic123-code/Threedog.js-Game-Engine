// CLI --dev and --observe. Snapshot a local file at first resolution. A synchronous
// load hook breaks Node 22's CJS cycles (including sharp's semver dependency).
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import { dirname, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { bridgeAvailable, setHotImportObserver } from '../host/devBridge.js';

const digest = data => createHash('sha256').update(data).digest('hex');
const requireCache = createRequire(import.meta.url).cache;
const scope = 'Local .js/.mjs at first resolution under sourceRoot and applied hot systems/materials. Excludes packages, other query URLs, assets, options, runtime state and edits racing module load.';
function snapshot(path) {
  try { return digest(readFileSync(path)); } catch { return null; }
}
let project;

export function trackSources(entry, devRoot) {
  if (!bridgeAvailable() || project) return;
  const main = realpathSync(entry);
  const entryDir = dirname(main);
  const replay = process.env.THREEDOG_OBSERVE_REVISION ? new Map() : null;
  // Offline handoff evidence is entry-relative. Only a live project with a known
  // root may extend inspection to shared code outside an entry's subdirectory.
  const root = process.env.THREEDOG_DEV_ROOT || devRoot || (existsSync('.threedog/run.mjs') ? process.cwd() : null);
  let sourceRoot = entryDir;
  if (!replay && root && existsSync(root)) {
    const dir = realpathSync(root);
    if (main.startsWith(dir + sep)) sourceRoot = dir;
  }
  const prefix = pathToFileURL(sourceRoot + sep).href;
  const plain = new Map(), pending = new Map();
  project = { main, plain, replay, sourceRoot };
  setHotImportObserver(async url => {
    const receipt = {};
    pending.set(url, receipt);
    try {
      const mod = await import(url);
      if (receipt.file && requireCache[receipt.file]?.loaded) plain.set(receipt.file, receipt.digest);
      return { mod, source: receipt.digest };
    } finally { pending.delete(url); }
  });
  registerHooks({
    resolve(specifier, context, nextResolve) {
      const result = nextResolve(specifier, context);
      const { url } = result;
      const hot = pending.get(url);
      const local = url.startsWith(prefix) && /^[^?#]*\.m?js(?:[?#]|$)/.test(url) && !/\/(?:node_modules|\.threedog)\//.test(url);
      if (hot) {
        const file = fileURLToPath(url);
        hot.digest = snapshot(file);
        // CommonJS is cached by filename even with a fresh ESM URL. Do not evict
        // shared modules or claim that the cached exports came from the edited file.
        // A .js file with no package type may only be classified after loading.
        if (result.format !== 'module') {
          if (requireCache[file]?.loaded && plain.get(file) !== hot.digest)
            throw Error('Restart to load a changed CommonJS module: ' + file);
          hot.file = file;
        }
      } else if (local && !/[?#]/.test(url)) {
        const file = fileURLToPath(url);
        if (!plain.has(file)) plain.set(file, snapshot(file));
      }
      // A replay may load a local module through a cache-busting URL, including hot.loadModule.
      // Keep the first receipt separate from live status, where a replacement supersedes it.
      if (project.replay && local) {
        const path = fileURLToPath(url);
        if (!project.replay.has(path)) project.replay.set(path, hot?.digest ?? plain.get(path) ?? snapshot(path));
      }
      return result;
    },
  });
}

// Include first-resolution receipts in offline evidence without recording absolute paths.
export function observedSources() {
  if (!project?.replay?.has(project.main)) return undefined;
  const root = dirname(project.main);
  return [...project.replay].map(([path, digest]) => ({ file: relative(root, path).split(sep).join('/'), digest }));
}

// Only an explicit inspection reads the already known files, never a directory scan.
export function sourceStatus(hot, root = process.cwd()) {
  if (!project) return { status: 'unknown', plan: { action: 'inspect', reload: [], restartOnly: [] }, reason: 'No load history. Launch the project through threedog-native with --dev to enable it.' };
  const { main, plain } = project;
  const label = file => relative(root, file).split(sep).join('/');
  const differences = [], registered = [];
  let checked = 0;
  function compare(path, kind, source) {
    const file = label(path);
    let reason, action = 'inspect';
    if (!source) reason = 'unknown-source';
    else {
      try {
        const current = digest(readFileSync(path));
        checked++;
        if (current === source) return;
        reason = 'edited';
        action = kind === 'module' || kind === 'material' ? 'reload' : 'restart';
      } catch (err) { reason = err.code === 'ENOENT' ? 'missing' : 'unreadable'; }
    }
    differences.push({ file, kind, reason, action });
  }
  for (const [path, source] of plain) compare(path, path === main ? 'entry' : 'import', source);
  for (const path of hot?._failedInstalls ?? []) {
    differences.push({ file: label(path), kind: 'module', reason: 'install-failed', action: 'restart' });
  }
  for (const [kind, entries] of [['module', hot?._modules], ['material', hot?._materials]]) {
    for (const [path, entry] of entries ?? []) {
      registered.push({ file: label(path), kind, version: entry.version });
      if (kind === 'module' && hot?._failedInstalls?.has(path)) continue;
      if (plain.has(path) && requireCache[path]?.loaded) continue;
      compare(path, kind, entry.source);
    }
  }
  const status = differences.some(d => d.reason === 'edited' || d.reason === 'missing' || d.reason === 'install-failed')
    ? 'changed' : plain.has(main) && !differences.length ? 'match' : 'unknown';
  // An edited dependency, a mixed import or a failed install invalidates a
  // reload-only plan. Never suggest a partial sequence as a complete refresh.
  const restartOnly = new Set([...plain.keys()].map(label));
  for (const row of differences) if (row.action === 'restart') restartOnly.add(row.file);
  const action = differences.some(d => d.action === 'restart' || (d.action === 'reload' && restartOnly.has(d.file))) ? 'restart'
    : status === 'unknown' || differences.some(d => d.action !== 'reload') ? 'inspect'
    : differences.length ? 'reload' : 'none';
  const reload = action === 'reload' ? differences.map(d => ({ kind: d.kind, path: d.file })) : [];
  const plan = { action, reload, restartOnly: [...restartOnly].sort() };
  return { status, entry: label(main), checked, differences, hot: registered, scope, sourceRoot: label(project.sourceRoot) || '.', plan };
}
