// The engine's copyable examples: listed by `threedog lib list --examples`, copied into this game as the game's own files by `threedog lib pull <name> --examples [--to dir] [--force]`
// (lib.mjs; this file holds what they run: listExamples, pullExample). The files go to <game>/techniques/<name>/ (or --to).
// The list lives in one place: the engine package's examples/pullable.json (name -> dir, files, the import line). A folder not named there is
// not pullable, so a demo page or test helper never lands in a game by accident.
// Why copy and not import from node_modules: a technique is learned and then adapted to the game's own picture (its DESIGN.md); the copy is the
// game's to change, and an engine update never changes it behind the game's back. There is no link back and no update command, on purpose.
// Why all-or-nothing: a file that exists with different content stops the whole pull (nothing is written) unless --force, so an edited copy is
// never half-overwritten. A file with the same content is skipped silently.
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { join, resolve, dirname, relative, isAbsolute, sep } from 'node:path';
import { outputStat, publishBatch } from './lib/atomic.mjs';
import { ENGINE } from './paths.mjs';
import { closest, nearest } from './lib/text.mjs';
import { gameRoot, importedPackages } from './art.mjs';

// Resolve from the caller-selected root, refusing links even in existing parent folders.
function child(root, name, directory = false) {
  const path = resolve(root, name), rel = relative(root, path);
  if (!rel || isAbsolute(name) || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep))
    throw new Error(`examples: lists files outside its folder: ${name} (fix examples/pullable.json)`);
  outputStat(root, true);
  let parent = root;
  for (const part of rel.split(sep).slice(0, -1)) outputStat(parent = join(parent, part), true);
  outputStat(path, directory);
  return path;
}

/** The manifest of an engine folder: { name: { dir, files, use } } */
export function pullable(engineDir = ENGINE) {
  const f = child(engineDir, 'examples/pullable.json');
  if (!existsSync(f)) throw new Error(`examples: ${f} is missing (the engine package ships it; reinstall threedog)`);
  return JSON.parse(readFileSync(f, 'utf8')).examples;
}

/** [{ name, summary, dir, related? }]: summary = the README's first line without the heading mark */
export function listExamples(engineDir = ENGINE, { topic } = {}) {
  const entries = Object.entries(pullable(engineDir)).filter(([, e]) => !topic || e.related?.topic === topic);
  return entries.map(([name, e]) => {
    const readme = child(child(join(engineDir, 'examples'), e.dir, true), 'README.md');
    const first = existsSync(readme) ? readFileSync(readme, 'utf8').split(/\r?\n/)[0] : '';
    return { name, summary: first.replace(/^#+\s*/, '').trim(), dir: `examples/${e.dir}`, ...(e.related && { related: e.related }) };
  });
}

/**
 * Copy one example's files. Returns { out, written, same, use, packages }; throws on an unknown name (with did-you-mean) or on a changed
 * existing file without force (nothing written).
 * @param {string} name
 * @param {{ out?: string, force?: boolean, dry?: boolean, cwd?: string, engineDir?: string }} [o]
 */
export function pullExample(name, { out, force = false, dry = false, cwd = process.cwd(), engineDir = ENGINE } = {}) {
  const all = pullable(engineDir), names = Object.keys(all);
  if (!name) throw new Error(`examples: name an example: ${names.join(', ')} (threedog lib list --examples)`);
  // own keys only: "constructor" / "__proto__" would otherwise find Object's members and fail with a TypeError instead of "no example"
  const e = Object.hasOwn(all, name) ? all[name] : null;
  if (!e) {
    const near = closest(name, names);
    throw new Error(`examples: no example "${name}"${near ? `; did you mean ${near}?` : `; close: ${nearest(name, names).join(', ')}`} (threedog lib list --examples)`);
  }
  const src = child(join(engineDir, 'examples'), e.dir, true);
  const dest = out ? resolve(cwd, out) : child(child(gameRoot(cwd) ?? resolve(cwd), 'techniques', true), name, true);
  const plan = e.files.map(f => ({ f, from: child(src, f), to: child(dest, f) }));
  const missing = plan.filter(p => !existsSync(p.from));
  if (missing.length) throw new Error(`examples: ${name} lists files the package does not have: ${missing.map(p => p.f).join(', ')}`);
  const same = [], conflicts = [];
  for (const p of plan) {
    p.text = readFileSync(p.from);
    if (!existsSync(p.to)) continue;
    if (readFileSync(p.to).equals(p.text)) same.push(p.f); else conflicts.push(p.f);
  }
  if (conflicts.length && !force) throw new Error(`examples: ${relative(cwd, dest) || '.'} already has a different ${conflicts.join(', ')}; nothing was written. --force overwrites, --to puts it elsewhere`);
  const changed = plan.filter(p => !same.includes(p.f)), written = changed.map(p => p.f);
  if (!dry) publishBatch(({ write }) => {
    for (const p of changed) {
      mkdirSync(dirname(p.to), { recursive: true });
      write(p.to, p.text, !force);
    }
  });
  const packages = [...new Set(plan.filter(p => /\.m?js$/.test(p.f)).flatMap(p => importedPackages(p.text.toString('utf8'))))];
  return { out: dest, written, same, use: e.use, packages };
}
