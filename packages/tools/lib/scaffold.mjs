// Shared by init and its repo variant: read the flags, copy the template layers, fill the placeholders.
//   templates/game       the 3D blank base: a scene, a camera, a neutral lit picture/index.js (no gameplay, no genre, no empty content/ shells)
//   templates/2d         the 2D blank overlay (--2d): an unlit orthographic pixel view, grids(), neutral placeholder tile/sprite art (no base 3D picture/)
//   templates/blank      the zero-L3 blank overlay (--blank): threedog/core + renderProfile 'unlit-flat', no picture/, no content/, no @threedog/kits
//   engine/examples/*    starter examples (--example side2d | oblique2d): complete 2D tile-map starters copied into the new game without base 3D picture/
// Why blank by default: games differ too much (a puzzle, a card table, a side-scroller start from nothing), and a default that has
// to be deleted first steers every new game toward the same shape. Overlays are copied FIRST so their files win over the base.
// Which renderer: every new game starts on WebGPURenderer with TSL; without WebGPU the browser falls back to WebGL2 automatically.
// Placeholders in text files: __NAME__, __GAMEPLAY_NOTE__ and the ROUTE words below.
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { outputStat, writeAtomic } from './atomic.mjs';
import { join, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { TOOLS, ENGINE } from '../paths.mjs';
import { parseOptions } from './cli-args.mjs';

function mcpTargets(dir, bin) {
  outputStat(dir, true);
  const targets = [
    { file: join(dir, '.mcp.json'), key: 'mcpServers', entry: { command: 'node', args: [bin, 'mcp'] } },
    { file: join(dir, '.cursor', 'mcp.json'), key: 'mcpServers', entry: { command: 'node', args: [bin, 'mcp'] } },
    { file: join(dir, '.vscode', 'mcp.json'), key: 'servers', entry: { type: 'stdio', command: 'node', args: [bin, 'mcp'] } },
  ];
  for (const { file } of targets) {
    outputStat(dirname(file), true);
    outputStat(file);
  }
  return targets;
}

/** Validate every non-template destination before the first project edit. */
export function readInitPackage(dir) {
  mcpTargets(dir, '');
  outputStat(join(dir, 'GAMEMAP.md'));
  const file = join(dir, 'package.json');
  if (!outputStat(file)) return null;
  const pkg = JSON.parse(readFileSync(file, 'utf8'));
  const record = x => x && typeof x === 'object' && !Array.isArray(x);
  if (!record(pkg) || ['scripts', 'dependencies', 'devDependencies'].some(k => pkg[k] !== undefined && !record(pkg[k])))
    throw new Error(`Invalid package or dependency table in ${file}. Fix it and run init again.`);
  return pkg;
}

/**
 * Write or merge one MCP config file with the threedog stdio server, keeping any other servers already listed.
 * @param {string} file @param {string} bin @param {{ key?: 'mcpServers' | 'servers', entry?: Record<string, any>, force?: boolean }} [opts]
 * @returns {'made' | 'kept' | 'broken'}  broken: not JSON, left alone for its owner to read
 */
export function writeMcp(file, bin, { key = 'mcpServers', entry = { command: 'node', args: [bin, 'mcp'] }, force = false } = {}) {
  let mcp = {};
  outputStat(dirname(file), true);
  const prior = outputStat(file);
  if (prior) {
    const text = readFileSync(file, 'utf8');
    try { mcp = JSON.parse(text); } catch { return 'broken'; }
  }
  if (!mcp || typeof mcp !== 'object' || Array.isArray(mcp)) return 'broken';
  if (mcp[key] !== undefined && (!mcp[key] || typeof mcp[key] !== 'object' || Array.isArray(mcp[key]))) return 'broken';
  if (!force && mcp[key]?.threedog) return 'kept';
  mkdirSync(dirname(file), { recursive: true });
  writeAtomic(file, JSON.stringify({ ...mcp, [key]: { ...mcp[key], threedog: entry } }, null, 2) + '\n', undefined, { exclusive: !prior });
  return 'made';
}

/**
 * Write or merge MCP configs for Claude Code (.mcp.json), Cursor (.cursor/mcp.json) and VS Code Copilot (.vscode/mcp.json).
 * Preserves existing servers in each file; leaves invalid JSON untouched.
 * @param {string} dir @param {string} bin @param {{ force?: boolean }} [opts]
 * @returns {{ results: { file: string, state: 'made' | 'kept' | 'broken' }[], made: string[], kept: string[], broken: string[] }}
 */
export function writeMcpConfigs(dir, bin, { force = false } = {}) {
  const targets = mcpTargets(dir, bin);
  const results = [], made = [], kept = [], broken = [];
  for (const t of targets) {
    const state = writeMcp(t.file, bin, { key: t.key, entry: t.entry, force });
    results.push({ file: t.file, state });
    if (state === 'made') made.push(t.file);
    else if (state === 'kept') kept.push(t.file);
    else broken.push(t.file);
  }
  return { results, made, kept, broken };
}

/** A note when the game's folder path holds "#": Vite cannot serve or build such a root (its own warning, then "No matching HTML proxy module"), so say it at creation, not at the first run. null when the path is fine */
export function pathNote(dir) {
  return dir.includes('#') ? `! the folder path contains "#" (${dir}): Vite cannot build or serve a project there. Rename that folder (or a parent) without "#" before npm run dev` : null;
}

/**
 * A package name, and the saveKey of the game, from a folder name. Two games on one address share a browser's saves, so a folder whose letters are not ASCII gets a mark of
 * its own name: all of them used to become 'game', one save for every Chinese-named folder.
 * @param {string} folder
 */
export function gameName(folder) {
  const plain = folder.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '');
  if (!/[^\0-\x7f]/.test(folder)) return plain || 'game';
  return `${plain || 'game'}-${createHash('sha1').update(folder).digest('hex').slice(0, 6)}`;
}

const GAMEPLAY = {
  clean: 'This game starts blank (a scene, a camera, a start screen, autosave, an Esc menu) and has no gameplay yet. A walking player: recipe 01; generated ground: recipe 17.',
  twoD: 'This game starts blank in 2D (`--2d`): an unlit orthographic pixel view (`pixelSize: 2`), `grids()` ready for tile layers or Tiled maps, a start screen, autosave and an Esc menu, with no gameplay yet. Tile maps: recipe 16 section 13; pixel art: recipe 21 section 11.',
  blank: 'This game starts on `threedog/core` (`--blank`) with `renderProfile: \'unlit-flat\'`, no starter `picture/`, no `content/`, and no `@threedog/kits` presets.',
  side2d: 'This game starts from `--example side2d`: a side-scroller on a Tiled map (public/levels/level1.tmj), a platformer hero (game/platformer.js), parallax hills, pixel art with gray placeholder tiles (picture/tileArt.mjs). Tile maps: recipe 16 section 13; the start: recipe 01 section 14.',
  oblique2d: 'This game starts from `--example oblique2d`: a 2D game seen at an angle on a Tiled map (public/levels/), houses and trees that hide the hero, pixel art with gray placeholder tiles (picture/tileArt.mjs); game/style.js switches between an rpg town (45 degrees) and a brawler street (20 degrees). Tile maps: recipe 16 section 13; the start: recipe 01 section 14.',
};

// What fills renderer placeholders inside shared template files (all new games use WebGPURenderer with TSL).
const ROUTE = {
  __PICTURE_ROUTE__: 'Use node materials and TSL (recipe 22). GLSL ShaderMaterial and onBeforeCompile are unsupported. WebGPURenderer can fall back to WebGL2. Check `engine.describe().renderer`.',
  __OWN_SHADER__: '`new THREE.*Material`, a node material with TSL, recipe 22',
  __OWN_POST__: 'own TSL effect (`engine.gfx.post.add({ name, slot, node })`, recipe 22)',
};

/** Full-game starter examples under packages/engine/examples/<name> that `init --example <name>` scaffolds from */
export const EXAMPLES = ['side2d', 'oblique2d'];

/** Read flags: --2d, --blank, or --example side2d|oblique2d (mutually exclusive); the name is the first other argument. Unknown flags (and removed --webgl) are an error.
 *  env = process.env (npm eats flags: npm_config_* fallback) */
export function parseArgs(argv, env = {}) {
  let p;
  try { p = parseOptions(argv, { flags: ['2d', 'blank', 'webgl', 'native', 'web'], values: ['example'], positional: true }); } catch (e) { return { error: e.message }; }
  if (p.opt.webgl || env.npm_config_webgl === 'true') {
    return { error: '--webgl has been removed (classic WebGLRenderer is gone). Games now use WebGPURenderer with TSL, which falls back to WebGL2 automatically (see recipe 22).' };
  }
  if (p.rest.length > 1) {
    if (p.opt['2d'] && (p.rest[1] === 'side' || p.rest[1] === 'oblique')) {
      return { error: `--2d is a blank 2D start and takes no value; use --example ${p.rest[1]}2d instead` };
    }
    return { error: `one name or folder only, got ${p.rest.join(' ')}` };
  }
  const twoD = !!p.opt['2d'] || env.npm_config_2d === 'true';
  const blank = !!p.opt.blank || env.npm_config_blank === 'true';
  const native = !!p.opt.native || env.npm_config_native === 'true';
  const web = !!p.opt.web || env.npm_config_web === 'true';
  const example = p.opt.example ?? env.npm_config_example;
  if (native && web) return { error: '--native and --web cannot be combined: pick one target' };
  if (example !== undefined && !EXAMPLES.includes(example)) {
    return { error: `--example takes ${EXAMPLES.join(' or ')}, got ${example}: use 'threedog lib list --examples' for technique snippets` };
  }
  const starts = [native && '--native', twoD && '--2d', blank && '--blank', example && '--example'].filter(Boolean);
  if (starts.length > 1) return { error: `${starts.join(' and ')} are different starts: pick one` };
  return { name: p.rest[0], twoD, blank, native, web, example };
}

/** Fill the placeholders of one text file */
export function render(text, { name, twoD, blank, example }) {
  const noteKey = example ?? (blank ? 'blank' : twoD ? 'twoD' : 'clean');
  let out = text.replaceAll('__NAME__', name).replaceAll('__GAMEPLAY_NOTE__', GAMEPLAY[noteKey]);
  // the table markers belong to the engine repository (npm run map writes between them); a game's file keeps only the table
  out = out.replace(/<!-- table:(?:begin|end)[^>]*-->\r?\n/g, '');
  for (const [word, value] of Object.entries(ROUTE)) out = out.replaceAll(word, value);
  return out;
}

/** Copy the template layers (overlay first, base after) into dir. Existing files are kept (so the overlay wins and init never overwrites).
 *  skipPackage: leave package.json to the caller. Returns { made, kept }. */
export function copyTemplates(dir, opts, { skipPackage = false, engineDir = ENGINE } = {}) {
  const overlay = opts.example ? join(engineDir, 'examples', opts.example) : opts.blank ? join(TOOLS, 'templates', 'blank') : opts.twoD ? join(TOOLS, 'templates', '2d') : null;
  const layers = [...(overlay ? [{ root: overlay, base: false, example: !!opts.example }] : []), { root: join(TOOLS, 'templates', 'game'), base: true, example: false }];
  const made = [], kept = [], dirs = new Set(), files = new Map();
  // --2d, --blank and --example leave out the base's lit 3D picture/
  const skipBase = e => (opts.twoD || opts.blank || opts.example) && e.isDirectory() && e.name === 'picture';
  const walk = (from, to, top, base, isExample) => {
    outputStat(to, true);
    dirs.add(to);
    for (const e of readdirSync(from, { withFileTypes: true })) {
      // gitignore is stored without its dot: npm leaves a .gitignore out of a published package
      if (top && base && skipBase(e)) continue;   // only the base is cut: an overlay's own picture/ is the one to keep
      if (top && isExample && e.name === 'GAMEMAP.md') continue;   // generated fresh for the scaffolded game
      const src = join(from, e.name), dst = join(to, top && e.name === 'gitignore' ? '.gitignore' : e.name);
      if (e.isDirectory()) { walk(src, dst, false, base, isExample); continue; }
      if (skipPackage && top && e.name === 'package.json') continue;
      if (!files.has(dst)) files.set(dst, { src, existing: !!outputStat(dst) });  // first layer wins
    }
  };
  for (const l of layers) walk(l.root, dir, true, l.base, l.example);
  for (const folder of dirs) mkdirSync(folder, { recursive: true });
  for (const [dst, { src, existing }] of files) {
    if (existing) {
      if (dst === join(dir, '.gitignore')) {
        const bytes = readFileSync(dst);
        if (!/^\/?\.threedog\/?\s*$/m.test(bytes.toString('utf8'))) {
          const line = bytes.at(-1) === 10 ? '.threedog/\n' : '\n.threedog/\n';
          writeAtomic(dst, Buffer.concat([bytes, Buffer.from(line)]));
        }
      }
      kept.push(dst);
    } else {
      const data = src.endsWith('.png') ? readFileSync(src) : render(readFileSync(src, 'utf8'), opts);
      writeAtomic(dst, data, undefined, { exclusive: true });
      made.push(dst);
    }
  }
  return { made, kept };
}
