#!/usr/bin/env node
// Maintainer script: give a git worktree a working node_modules without running the main checkout's code.
//   node packages/tools/worktree-link.mjs link     junction every main-repo item, this worktree's own packages stay local; copy the main checkout's native reference pictures that are missing here
//   node packages/tools/worktree-link.mjs unlink   remove those junctions (never their targets)
//   node packages/tools/worktree-link.mjs check    print where each workspace package resolves; exit 1 if it leaves the worktree
// Never run npm install in a linked worktree: it writes through the junctions into the main checkout's node_modules.
// Run it from inside the worktree. Which names are local is read from the worktree's package.json, so a package
// that was removed or added on a branch needs no change here.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Build caches are per checkout: sharing them would let one branch's bundles serve another's.
const SKIP = new Set(['.vite', '.vite-temp', '.cache']);

const lstat = (p) => fs.lstatSync(p, { throwIfNoEntry: false });

// Links live at package names only. A redirected node_modules or @scope would send writes into the other checkout.
// Check the entire destination before changing even the first package.
function localModules(worktree) {
  const root = path.join(worktree, 'node_modules');
  const folder = p => {
    const st = lstat(p);
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error(`Expected a local directory at ${p}`);
    return !!st;
  };
  if (folder(root)) for (const name of fs.readdirSync(root)) if (name.startsWith('@')) folder(path.join(root, name));
  return root;
}

// Node 20 bootstrap: this repository uses explicit directories and one-level globs.
// Reject unknown patterns instead of silently linking a local workspace to main.
function workspaceDirs(root, pattern) {
  const parts = pattern.replace(/^\.\//, '').replace(/\/$/, '').split('/');
  const wildcard = parts.at(-1) === '*';
  if (wildcard) parts.pop();
  let dir = root;
  for (const part of parts) {
    if (!part || part === '..' || part === '.' || /[\\:*?![\]{}]/.test(part)) throw new Error('Unsupported workspace: ' + pattern);
    dir = path.join(dir, part);
    const st = lstat(dir);
    if (!st) return [];
    if (!st.isDirectory()) throw new Error('Expected a local workspace directory: ' + dir);
  }
  if (!wildcard) return [dir];
  const dirs = [];
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name === 'node_modules') continue;
    if (item.isSymbolicLink()) throw new Error('Redirected workspace: ' + path.join(dir, item.name));
    if (item.isDirectory()) dirs.push(path.join(dir, item.name));
  }
  return dirs;
}

// Derive the same package destinations for both link and check.
function localPackages(worktree) {
  const out = new Map();
  const { workspaces } = JSON.parse(fs.readFileSync(path.join(worktree, 'package.json'), 'utf8'));
  for (const pattern of workspaces.packages ?? workspaces) for (const dir of workspaceDirs(worktree, pattern)) {
    const file = path.join(dir, 'package.json');
    const st = lstat(file);
    if (!st) continue;
    if (!st.isFile()) throw new Error('Expected a local manifest: ' + file);
    const { name } = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof name !== 'string' || !/^(?:@[^/\\:]+\/)?[^.@/\\:][^/\\:]*$/.test(name)) throw new Error('Invalid package name in ' + file);
    if (out.has(name) && out.get(name) !== dir) throw new Error('Duplicate workspace: ' + name);
    out.set(name, dir);
  }
  return out;
}

function junction(target, at) {
  if (lstat(at)) return false; // already linked by an earlier run
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
  return true;
}

/** Link `worktree/node_modules` to `main/node_modules`, item by item. Returns the number of new links. */
export function link(worktree, main) {
  const local = localPackages(worktree);
  const from = path.join(main, 'node_modules');
  const to = localModules(worktree);
  let made = 0;
  const each = (name) => {
    const target = path.join(from, name);
    // A dangling link is a leftover of a removed package: statSync follows it and finds nothing.
    if (local.has(name) || !fs.statSync(target, { throwIfNoEntry: false })?.isDirectory()) return;
    if (junction(target, path.join(to, name))) made++;
  };
  for (const item of fs.readdirSync(from)) {
    if (SKIP.has(item)) continue;
    if (item.startsWith('@')) for (const sub of fs.readdirSync(path.join(from, item))) each(`${item}/${sub}`);
    else each(item);
  }
  for (const [name, dir] of local) if (junction(dir, path.join(to, name))) made++;
  return made;
}

/** Native reference pictures are gitignored and cost minutes of GPU to make; copy the ones this worktree lacks from the main checkout (never overwrite, never regenerate). Returns the number copied. */
export function copyReferences(worktree, main) {
  let copied = 0;
  const copy = (rel) => {
    const from = path.join(main, 'packages', 'native', 'out', rel), to = path.join(worktree, 'packages', 'native', 'out', rel);
    if (!lstat(from) || lstat(to)) return;
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.copyFileSync(from, to);
    copied++;
  };
  copy('ref-textured.png');
  const dir = path.join(main, 'packages', 'native', 'out', 'scoreboard', 'ref');
  if (lstat(dir)) for (const f of fs.readdirSync(dir)) copy(path.join('scoreboard', 'ref', f));
  return copied;
}

/** Remove the links only: anything that is not a link is left alone and reported. Returns those leftovers. */
export function unlink(worktree) {
  const kept = [];
  const walk = (dir) => {
    for (const item of fs.readdirSync(dir)) {
      const p = path.join(dir, item);
      const s = lstat(p);
      if (s.isSymbolicLink()) fs.unlinkSync(p); // removes the junction itself, the target stays
      else if (s.isDirectory() && item.startsWith('@')) walk(p);
      else kept.push(p);
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
  };
  const root = localModules(worktree);
  if (lstat(root)) walk(root);
  return kept;
}

/** Where each local package resolves from the worktree: [{ name, file, ok }]. */
export function check(worktree) {
  // A workspace may deliberately omit package.json from exports. Check the actual
  // link here, without falling back to a package in an ancestor node_modules.
  const modules = localModules(worktree);
  return [...localPackages(worktree)].map(([name, dir]) => {
    const manifest = path.join(modules, name, 'package.json');
    const file = fs.existsSync(manifest) ? fs.realpathSync(manifest) : null;
    return { name, file: file ?? manifest, ok: file === fs.realpathSync(path.join(dir, 'package.json')) };
  });
}

function main() {
  const git = (arg) => path.resolve(execFileSync('git', ['rev-parse', arg], { encoding: 'utf8' }).trim());
  const worktree = git('--show-toplevel');
  const common = git('--git-common-dir');
  // In the main checkout node_modules is real: "unlink" there would break it, and "link" has nothing to do.
  if (common === git('--absolute-git-dir')) {
    console.error('✗ this is the main checkout, not a worktree; nothing done');
    process.exit(1);
  }
  const command = process.argv[2];
  if (command === 'link') {
    console.log(`linked ${link(worktree, path.dirname(common))} items`);
    console.log(`copied ${copyReferences(worktree, path.dirname(common))} native reference pictures from the main checkout (existing ones kept)`);
    console.log('warning: never run npm install here: it writes through the junctions into the main checkout\'s node_modules');
  }
  if (command === 'unlink') {
    const kept = unlink(worktree);
    console.log(kept.length ? `links removed; not links, left in place:\n  ${kept.join('\n  ')}` : 'links removed');
  }
  if (command === 'link' || command === 'check') {
    const rows = check(worktree);
    for (const r of rows) console.log(`${r.ok ? '✓' : '✗'} ${r.name} -> ${r.file}`);
    if (rows.some((r) => !r.ok)) process.exit(1);
  }
  if (!['link', 'unlink', 'check'].includes(command)) {
    console.error('usage: node packages/tools/worktree-link.mjs link|unlink|check');
    process.exit(1);
  }
}

// node: imports only: this runs in a worktree before node_modules exists (lib/cli-args.mjs imports threedog, which this script is what links)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
