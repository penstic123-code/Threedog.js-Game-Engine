// `threedog init games/<name>` inside this repository: the game becomes an npm workspace of the repo (init.mjs sends a folder under games/ here).
// Copies the template layers to the folder, replacing __NAME__ in files with the name; links node_modules/<name>, generates GAMEMAP and runs check (scoped to the new game).
// It does not build or touch package-lock.json: a smoke test built a ~10 MB dist/ into the new folder, and `npm install --package-lock-only` rewrote the
// whole root lock for an entry nothing needs yet. npm install runs only when a dependency is not installed.
// Why not the standalone path of init.mjs: a game in the repo runs on the workspace copies of the engine (dependency "*"), is found by -w name through
// the node_modules link, and its first map / check are scoped to it.
import { writeAtomic } from './atomic.mjs';
import { existsSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, dirname, relative, basename, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { npm } from './proc.mjs';
import { copyTemplates, writeMcpConfigs, pathNote } from './scaffold.mjs';
import { ROOT, TOOLS, rel, workspaces } from '../paths.mjs';

/** @param {string} dir the game folder (absolute, under games/) @param {{ twoD?: boolean, blank?: boolean, example?: string }} parsed @returns {number} exit code */
export function initInRepo(dir, parsed) {
  const name = basename(dir);
  if (!/^[a-z0-9-]+$/.test(name)) { console.error(`name "${name}" is not allowed: only lowercase letters, digits and hyphens (a-z 0-9 -), e.g. games/my-farm`); return 1; }
  if (existsSync(dir) || existsSync(join(ROOT, 'node_modules', name)) || workspaces().some(d => basename(d) === name)) {
    console.error(`${rel(dir)} already exists or collides with a package in node_modules, pick another name`); return 1;
  }
  // Blank template (templates/game) = a scene and a camera, neutral lit picture/index.js
  copyTemplates(dir, { ...parsed, name });
  const pkgPath = join(dir, 'package.json'), pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  // A game inside the repo always uses the workspace copies: "*" matches whatever version they have now (a ^0.x range stops at the next minor, and then
  // npm fails with ETARGET or quietly installs a second, old engine from the registry). `threedog doctor --fix` repairs games that still carry a range.
  for (const field of ['dependencies', 'devDependencies']) if (pkg[field])
    for (const n of Object.keys(pkg[field])) if (n === 'threedog' || n.startsWith('@threedog/')) pkg[field][n] = '*';
  writeAtomic(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
  // MCP for Claude Code, Cursor and VS Code opened in the game folder: plain node on this repo's tools (npx costs ~2.5 s and needs `cmd /c` on Windows); the path is relative so the repo can move
  writeMcpConfigs(dir, relative(dir, join(TOOLS, 'bin', 'threedog.mjs')).split(sep).join('/'));
  console.log(`✓ created ${rel(dir)} (${parsed.example ? `example ${parsed.example}` : parsed.blank ? 'zero-L3 blank' : parsed.twoD ? '2D blank' : '3D blank'}, WebGPU, TSL shaders)`);
  { const note = pathNote(dir); if (note) console.log(note); }

  // Workspace link node_modules/<name> → the game directory: the path npm itself gives a workspace whose package.json name is <name> (the template's
  // name is the plain game name, see templates/game/package.json). A junction needs no administrator rights on Windows, and non-ASCII paths are fine.
  // This way the game can be found by -w name without running npm install (which reinstalls and is slow)
  const link = join(ROOT, 'node_modules', name);
  if (!existsSync(link)) {
    try { mkdirSync(dirname(link), { recursive: true }); symlinkSync(dir, link, 'junction'); }
    catch (err) { console.warn(`! could not create the workspace link (${err.message}), run npm install in the repo root later`); }
  }

  const threedog = join(TOOLS, 'bin', 'threedog.mjs');
  const run = (cmd, args, label) => {
    console.log(`… ${label}`);
    const r = cmd === 'npm' ? npm(args, { cwd: ROOT, stdio: 'inherit' }) : spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
    return r.status === 0;
  };
  // Install only when a dependency is missing from node_modules (a template dependency not installed yet); otherwise the lock stays as it is
  const missing = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter(d => !existsSync(join(ROOT, 'node_modules', d)));
  if (missing.length) {
    if (!run('npm', ['install', '--no-audit', '--no-fund'], `npm install (not installed yet: ${missing.join(', ')}; this also records the game in package-lock.json)`))
      console.warn(`! npm install failed: install ${missing.join(', ')} by hand (npm install in the repo root)`);
  } else console.log('– package-lock.json not touched: every dependency is installed and the game runs through the link; the next npm install in the repo root records it in the lock');
  // Scoped to the new game (-w): another game's errors do not fail this one (check.mjs, lib/scope.mjs)
  const ws = `games/${name}`;
  for (const [args, label] of [[['map', '-w', ws], 'generate GAMEMAP.md'], [['check', '-w', ws], 'rule checks']]) {
    if (!run(process.execPath, [threedog, ...args], label)) {
      console.error(`✗ "${label}" failed (see the errors printed just above, e.g. type errors or rule violations). The game files ARE generated at ${rel(dir)}. Next: fix the first error shown, then re-run \`threedog ${args.join(' ')}\`; or delete the directory if you do not want it`);
      return 1;
    }
  }
  console.log(`\n✓ Done. Play: npm run dev -- ${name}  Web: start with ${rel(dir)}/AGENTS.md and main.js  (smoke test, which builds: threedog test -w ${ws})`);
  return 0;
}
