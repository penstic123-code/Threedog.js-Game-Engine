// Text helpers for the game map generator (used by packages/tools/gamemap.mjs): table cells, truncation, row caps. The source helpers
// (summary, bracket pairing, argument splitting) come from lib/text.mjs.
import { dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { read, uniq, balanced, splitTop, noComments } from '../lib/text.mjs';
import { ENGINE } from '../paths.mjs';
export { read, uniq, summary, balanced, balancedAll, splitTop, noComments } from '../lib/text.mjs';

const require = createRequire(import.meta.url);
export const MAX_ROWS = 12;
export const cell = s => String(s ?? '').replace(/\|/g, '/').replace(/\n/g, ' ');
export const cut = (s, n = 90) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
// If a list is too long, truncate it and say so
export const capped = (rows, file) => rows.length > MAX_ROWS ? [...rows.slice(0, MAX_ROWS), `- …${rows.length - MAX_ROWS} more, see ${file}`] : rows;

/** Module names in openWorld's return list: part('colliders') entries and direct calls; the camera is a variable (cam), so it is not listed */
const presetParts = body => [...(balanced(body, 'return [') || '').matchAll(/part\('(\w+)'\)|(\w+)\(/g)].map(x => x[1] ?? x[2]).filter(x => !['part', 'filter',
  'on'].includes(x));
/** The modules an openWorld(args) call installs: the preset's list without the ones args turn off */
export const openWorldModules = args => {
  const src = noComments(read(join(ENGINE, 'kits-open-world-internal.js'))), start = src.indexOf('export function openWorld(');
  if (start < 0) return [];
  // Both the game map (arguments) and how (a whole call) read the same outer object. A nested option cannot turn off a module.
  const obj = noComments(args).trim().replace(/^openWorld\s*\(\s*/, ''), off = new Set();
  if (obj.startsWith('{')) for (const entry of splitTop(obj.slice(1))) {
    const m = entry.match(/^(['"]?)(\w+)\1\s*:\s*([\s\S]+)$/);
    if (m) { if (m[3] === 'false') off.add(m[2]); else off.delete(m[2]); }
  }
  return uniq(presetParts(src.slice(start))).filter(x => !off.has(x));
};
/** The module functions a game's code installs: each engine.use argument, openWorld opened into its parts. The game map and threedog how both read this list */
export function installedCalls(code, file = 'main.js') {
  if (!code.includes('engine') || !code.includes('use')) return [];
  // Parse only candidate files, without executing a game. Bind imports per file
  // so the same local alias in a different script cannot claim another module.
  const ts = require('typescript');
  const src = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true), calls = [];
  // Resolve lexical bindings only. Never walk the game's dependencies or run a loader.
  let checker;
  function factoryName(callee) {
    const member = ts.isPropertyAccessExpression(callee);
    const local = member ? callee.expression : callee;
    if (!ts.isIdentifier(local)) return;
    if (!checker) {
      const options = { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
      const host = { ...ts.createCompilerHost(options), getSourceFile: name => name === src.fileName ? src : undefined,
        fileExists: () => false, readFile: () => undefined, resolveModuleNames: names => names.map(() => undefined) };
      checker = ts.createProgram([src.fileName], options, host).getTypeChecker();
    }
    const decl = checker.getSymbolAtLocation(local)?.declarations?.[0];
    if (!decl) return member ? undefined : local.text; // unbound calls in snippets
    if (member ? !ts.isNamespaceImport(decl) : !ts.isImportSpecifier(decl) || decl.isTypeOnly) return;
    const clause = member ? decl.parent : decl.parent.parent;
    const spec = clause.parent.moduleSpecifier.text;
    // Engine examples import the entry directly. A game's own index.js is unrelated.
    if (clause.isTypeOnly || !spec || (!/^(?:threedog(?:\/|$)|@threedog\/)/.test(spec)
      && !(spec.startsWith('.') && resolve(dirname(file), spec) === join(ENGINE, 'index.js')))) return;
    return member ? callee.name.text : (decl.propertyName ?? decl.name).text;
  }
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'engine' && node.expression.name.text === 'use') {
      for (const arg of node.arguments) {
        if (!ts.isCallExpression(arg)) continue;
        const fn = factoryName(arg.expression);
        if (fn) calls.push(fn);
        if (fn === 'openWorld') calls.push(...openWorldModules(arg.arguments[0]?.getText(src) ?? ''));
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  return uniq(calls);
}
