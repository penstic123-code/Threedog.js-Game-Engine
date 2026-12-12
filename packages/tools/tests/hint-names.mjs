// A name printed to a game author must be a real public name: a hint that says engine.hud.counter(...) when the call is engine.hud.add(...)
// sends the author to a call that does not exist. Every `engine.x.y` in these places must be listed in docs/api-surface.txt:
//   source texts   a handRolled hint, a thrown / coded error, a `fix:` / `use:` line (engine), the check rules' messages and the how tool's text (tools)
//   hint data      the generated metadata.hints `use` strings
//   documents      AI.md, API.md, every recipe and every generated api page, prose and code blocks alike
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ENGINE, ROOT, TOOLS } from '../paths.mjs';
import { walk, read } from '../lib/text.mjs';
import { metadata } from 'threedog/metadata';

export const name = 'hint names exist';

const SKIP = new Set(['tests', 'docs', 'node_modules', 'dist']);

/**
 * What the surface file knows: names (`x.y`: sub-objects and module APIs, engine.x.y is valid when x.y is listed), roots (the engine members) and
 * listed (roots that have members listed by name). A root with none is opaque (a three.js object like scene / camera / renderer, a function like
 * mod / describe, or an interface the file does not expand), so its members are not compared.
 */
export function surface(text) {
  const col = kind => text.split('\n').filter(l => l.startsWith(kind + ' |')).map(l => l.split(' | ')[1]);
  const names = new Set([...col('engine sub-objects'), ...col('module APIs')]);
  return { names, roots: new Set(col('engine members')), listed: new Set([...names].map(n => n.split('.')[0])) };
}

/** Lines of a source file that talk to the author: a handRolled block, a thrown / coded error, a `fix:` / `use:` text. Comments are left out. */
export function hintLines(src) {
  const out = [];
  let inHand = false;
  src.split('\n').forEach((l, i) => {
    if (/^\s*(\/\/|\*|\/\*)/.test(l)) return;
    if (/export const handRolled\b/.test(l)) inHand = true;
    if (inHand || /codedError\(|throw new|\b(?:fix|use):/.test(l)) out.push([i + 1, l]);
    if (inHand && /^\];?\s*$|\}\s*\];?\s*$/.test(l)) inHand = false;
  });
  return out;
}

/**
 * The lines of a tools file that tell the author what to do or what was seen: a rule's `msg:` / `fix:` and a `use:` text. The other lines of a rule (its tables of
 * exemptions, its own code) name engine internals and example modules on purpose, so they are not read.
 */
export const codeLines = src => src.split('\n').map((l, i) => [i + 1, l]).filter(([, l]) => !/^\s*(\/\/|\*|\/\*)/.test(l) && /\b(?:msg|fix|use):/.test(l));

/** Every line of a markdown document, code blocks included */
export const docLines = text => text.split('\n').map((l, i) => [i + 1, l]);

/** Bare `world.x(` texts that are not engine.world: the data world's own methods (core/data/world.js), and definePart, the module author's @internal call that error texts name on purpose */
const OTHER_WORLD = new Set(['setGpu', 'sync', 'system', 'snapshot', 'definePart']);

/** A placeholder (engine.xxx), a file (engine.md, engine.js) or a private name (engine._tools, kept private on purpose): not a public name of the engine object */
const NOT_A_NAME = /^(?:xxx|name|foo|bar)$|(?:^|\.)(?:md|js|mjs|json|ts)$|(?:^|\.)_/;

/**
 * The names in text that are not public: `engine.x.y`, and the short form of a hint's use text, `engine.x: a(id, opts), b(id, opts)`, read as x.a and x.b.
 * `local` holds the roots a document introduces itself (a game module its example defines, see localRoots): engine.stamina.value is the example's own.
 */
export const wrongNames = (lines, { names, roots, listed }, local = new Set()) => lines.flatMap(([n, l]) => {
  const found = [...l.matchAll(/\bengine\.(\w+(?:\.\w+)?)/g)].map(m => m[1]);
  for (const m of l.matchAll(/\bengine\.(\w+): ([^'"`]*)/g)) found.push(...[...m[2].matchAll(/(?:^|, )(\w+)\(/g)].map(c => m[1] + '.' + c[1]));
  // the short form a text uses when `engine.` was left off: world.present('x') for a call that does not exist is as misleading as engine.world.present
  for (const m of l.matchAll(/(?<![.\w])world\.(\w+)\(/g)) if (!OTHER_WORLD.has(m[1])) found.push('world.' + m[1]);
  return found.filter(x => {
    const root = x.split('.')[0];
    if (names.has(x) || local.has(root) || NOT_A_NAME.test(x)) return false;
    if (x === root) return !roots.has(root);   // engine.x alone: x must be an engine member
    return !roots.has(root) || listed.has(root);
  }).map(x => n + ': ' + (x.startsWith('world.') && !l.includes('engine.' + x) ? '' : 'engine.') + x);
});

/** Roots a document introduces by registering them with a quoted name (`mod('stamina', ...)`): a quoted word that is not an engine member. */
export const localRoots = (text, { roots }) => new Set([...text.matchAll(/['"](\w+)['"]/g)].map(m => m[1]).filter(w => !roots.has(w)));

const lines = (kind, texts) => texts.map(([w, t]) => [w, kind(t)]);

export async function run({ check }) {
  const surf = surface(read(join(ROOT, 'docs/api-surface.txt')));
  const { names } = surf;
  check('api-surface lists engine.hud.add (the scan has names to compare with)', names.has('hud.add'));
  check('[guard] a hint naming engine.hud.counter is caught, one naming engine.hud.add is not',
    wrongNames([[1, "use: 'engine.hud.counter(id)'"]], surf).length === 1 && wrongNames([[1, "use: 'engine.hud.add({ kind })'"]], surf).length === 0);
  check('[guard] the short form `engine.hud: add(..), counter(..)` is read name by name', wrongNames([[1, "use: 'engine.hud: add(spec), counter(id, o)'"]], surf).join() === '1: engine.hud.counter');
  check('[guard] a made-up root (engine.clock.now) is caught; the members of a three.js object (engine.scene.add) and of a function (engine.mod.define) are not compared',
    wrongNames([[1, 'engine.clock.now()']], surf).length === 1 && wrongNames([[1, 'engine.scene.add(x) engine.mod.define(y)']], surf).length === 0);
  check('[guard] a bare world.present(...) is caught, world.define(...) and engine.world.add are not',
    wrongNames([[1, "world.present('crate', { build })"]], surf).length === 1 && wrongNames([[1, 'world.define(kind, {}) engine.world.add(x)']], surf).length === 0);
  check('[guard] a root the document registers by name is its own (engine.stamina.value), one it does not is caught',
    wrongNames([[1, 'engine.stamina.value']], surf, localRoots("mod('stamina', {})", surf)).length === 0 && wrongNames([[1, 'engine.stamina.value']], surf).length === 1);

  const bad = [];
  const add = (where, ws) => ws.forEach(w => bad.push(`${where}:${w}`));
  const rel = (f, base) => f.slice(base.length + 1);

  for (const f of walk(ENGINE, { skipDir: n => SKIP.has(n) })) {
    if (/metadata\.generated/.test(f)) continue;
    add(rel(f, ENGINE), wrongNames(hintLines(read(f)), surf));
  }
  // The check rules and the how tool: messages, fix texts, task and route words.
  const tools = [...readdirSync(join(TOOLS, 'rules')).filter(f => f.endsWith('.mjs')).map(f => join(TOOLS, 'rules', f)),
    ...readdirSync(TOOLS).filter(f => /^how.*\.mjs$/.test(f)).map(f => join(TOOLS, f))];
  for (const f of tools) add(rel(f, ROOT), wrongNames(codeLines(read(f)), surf));
  // The generated hint data: the `use` of every handRolled hint, read as the author sees it.
  const hints = Object.values(metadata.hints ?? {}).flat();
  check('the generated metadata carries the hints (the scan has texts to read)', hints.length > 0, `found ${hints.length}`);
  add('metadata.hints', wrongNames(hints.map((h, i) => [i + 1, String(h.use ?? '')]), surf));
  // The documents: AI.md, API.md, the recipes and the generated api pages, prose and code blocks. Names a document registers itself are its own (localRoots).
  const docs = join(ENGINE, 'docs');
  const md = d => readdirSync(join(docs, d)).filter(f => f.endsWith('.md')).map(f => join(docs, d, f));
  for (const f of [join(docs, 'AI.md'), join(docs, 'API.md'), ...md('recipes'), ...md('api')]) {
    const t = read(f);
    add(rel(f, ENGINE), wrongNames(docLines(t), surf, localRoots(t, surf)));
  }
  check('every engine.x.y in a hint, an error text, a check message, how text or a document is a public name', bad.length === 0, bad.slice(0, 20).join('; '));
}
