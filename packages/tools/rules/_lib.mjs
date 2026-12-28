// Shared helpers for rules: project paths, file walking, syntax trees (TypeScript parses JS / d.ts), line numbers, allowlist comments.
// One file per rule, packages/tools/rules/Rxx-name.mjs, exporting default { id, title, run(ctx) }; run returns [{ level: 'error'|'warn', file, line, msg, fix }].
// packages/tools/check.mjs calls them all and prints the results grouped by rule.
import { readFileSync, statSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';
import * as P from '../paths.mjs';
import { ROOT, rel, abs } from '../paths.mjs';
import { walk as walkFiles } from '../lib/text.mjs';

// The game folders once per run: R18 asks for every code span of every doc, and each P.gameDirs() lists the folders again (about half of a whole check)
let gameRels = null;
/** How hard a doc finding lands: a game's own docs (a plan names files that do not exist yet, docs cannot break a game) warn, engine docs fail */
export const docLevel = doc => P.MODE === 'game' || /^games\//.test(doc) || (gameRels ??= P.gameDirs().map(d => `${rel(d)}/`)).some(d => doc.startsWith(d)) ? 'warn' : 'error';

export { ts, ROOT, rel, abs, P };

// The engine names R16 and R50 recognize in source code.
export const isEngineReceiver = node => /^(?:this\.)?(?:e|engine)$/.test(node.getText());
export function initializer(obj, name) {
  const p = obj.properties.find(x => x.name?.text === name);
  return p && (ts.isShorthandPropertyAssignment(p) ? p.name : p.initializer);
}

/** Does this object literal node have a property of that name */
export const hasProp = (obj, name) => obj.properties.some(p => (p.name?.text ?? p.name?.getText()) === name);
/** The parameter names a module factory takes its options under */
const OPT_NAMES = new Set(['opts', 'options', 'all']);
/** The function around node n (the module factory of a module definition), methods skipped */
function factoryOf(n) { for (let p = n.parent; p; p = p.parent) if (ts.isFunctionLike(p) && !ts.isMethodDeclaration(p)) return p; return null; }
/** Every module definition (object literal with string `name` and `install`) inside a factory that takes an options parameter (R37, R38) */
export function moduleOptionDefs() {
  const out = [];
  for (const { file, node, name } of moduleDefs()) {
    if (!hasProp(node, 'install')) continue;
    const fn = factoryOf(node);
    if (fn?.parameters.some(p => ts.isIdentifier(p.name) && OPT_NAMES.has(p.name.text)))
      out.push({ file, node, name, hasParams: hasProp(node, 'params') });
  }
  return out;
}

// One interpretation of literal module definitions for the name, dependency, option, type and describe checks.
// The parse cache owns source-file lifetime. A fresh run gets new trees.
const defsBySource = new WeakMap();
export function moduleDefsIn(sf) {
  if (defsBySource.has(sf)) return defsBySource.get(sf);
  const out = [];
  visit(sf, n => {
    if (!ts.isObjectLiteralExpression(n)) return;
    const name = strValue(initializer(n, 'name'));
    if (!name || !(hasProp(n, 'label') || hasProp(n, 'install') || hasProp(n, 'provides'))) return;
    const list = key => {
      const v = initializer(n, key);
      if (!v) return [];
      if (strValue(v)) return [strValue(v)];
      const result = stringArray(sf, v);
      return result.complete || result.vals.length ? result.vals : objectKeys(sf, v).keys;
    };
    out.push({ name, node: n, type: strValue(initializer(n, 'type')), provides: list('provides'),
      requires: list('requires'), optional: list('optional'), line: lineOf(n) });
  });
  defsBySource.set(sf, out);
  return out;
}
export const moduleDefsOf = file => moduleDefsIn(parse(file));
export const moduleFolder = f => f.slice(P.MODULES_REL.length + 1).split('/')[0];
export function moduleFolders() {
  const folders = new Map();
  for (const f of walk(P.MODULES_REL)) {
    const key = moduleFolder(f);
    if (!folders.has(key)) folders.set(key, { files: [], defs: [] });
    const group = folders.get(key);
    group.files.push(f);
    for (const d of moduleDefsOf(f)) group.defs.push({ ...d, file: f });
  }
  return folders;
}
export const moduleDefs = () => walk(P.MODULES_REL).flatMap(file => moduleDefsOf(file).map(d => ({ ...d, file })));

/** Keys from literal zh-CN and en tables in these files, including references to local constants. */
export function localeKeys(files) {
  const zh = new Set(), en = new Set();
  for (const f of files) {
    const sf = parse(f);
    visit(sf, n => {
      if (!ts.isObjectLiteralExpression(n)) return;
      const z = initializer(n, 'zh-CN'), e = initializer(n, 'en');
      if (z) for (const k of objectKeys(sf, z).keys) zh.add(k);
      if (e) for (const k of objectKeys(sf, e).keys) en.add(k);
    });
  }
  return { zh, en };
}

const walked = new Map();
/** Recursively list files (paths relative to ROOT); exts is an array of suffixes. Listed once per run, since the rules ask for the same folders again and again: treat the list as read-only */
export function walk(dir, exts = ['.js']) {
  const key = `${dir}|${exts}`;
  if (!walked.has(key)) walked.set(key, walkFiles(abs(dir), { exts: { test: p => exts.some(e => p.endsWith(e)) } }).map(rel));
  return walked.get(key);
}

const textCache = new Map();
export function read(file) {
  if (!textCache.has(file)) textCache.set(file, readFileSync(abs(file), 'utf8'));
  return textCache.get(file);
}
// CRLF too: with a trailing \r every `//(.*)$` comment match failed (. does not cross \r), so comment switches such as R40's hint-off were ignored in Windows files
export const lines = file => read(file).split(/\r?\n/);

const sfCache = new Map();
/** Syntax tree (.js is parsed as JS, .d.ts/.ts as TS) */
export function parse(file, { cache = true } = {}) {
  if (!sfCache.has(file)) {
    const kind = /\.(m?js)$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
    const ast = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true, kind);
    if (!cache) return ast;
    sfCache.set(file, ast);
  }
  return sfCache.get(file);
}
/** Line number of a node (1-based) */
export const lineOf = node => node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;

/** Depth-first walk over all nodes */
export function visit(node, fn) { (function go(n) { fn(n); ts.forEachChild(n, go); })(node); }

/** Engine source: entry files (index.js, core-entry.js, kits-*-internal.js) + the .js files under core modules render ui (directories in paths.mjs) */
export const engineFiles = () => [...P.ENGINE_ENTRY_FILES_REL.filter(f => existsSync(abs(f))), ...P.ENGINE_CODE_DIRS_REL.flatMap(d => walk(d, ['.js']))];
/** API declarations (packages/engine/index.d.ts + packages/engine/types/*.d.ts) */
export const dtsFiles = () => [P.INDEX_DTS_REL, ...walk(P.TYPES_REL, ['.d.ts'])].filter(f => existsSync(abs(f)));
/** All project source: engine, add-ons, examples, engine tests, tools, games/* (picture/ folders included) (scope: SOURCE_DIRS_REL in paths.mjs) */
export const projectFiles = (exts = ['.js', '.mjs']) => [...(exts.some(e => P.INDEX_JS_REL.endsWith(e)) ? P.ENGINE_ENTRY_FILES_REL.filter(f => existsSync(abs(f))) : []), ...P.SOURCE_DIRS_REL.flatMap(d => walk(d, exts))];

export const REAL_TIME_TAGS = ['presentation', 'measure', 'debug', 'wall-clock', 'main-loop'];

/**
 * Allowlist comment: a // comment on this line or the previous one that names one of the tags (e.g. // presentation, // measure) lets the line through.
 * tags is an array of strings; returns the matched tag or null.
 */
export function lineTag(file, line, tags) {
  const L = lines(file);
  for (const n of [line, line - 1]) {
    const s = L[n - 1] || '';
    const c = s.match(/\/\/(.*)$/)?.[1] || s.match(/\/\*(.*?)\*\//)?.[1];
    if (!c) continue;
    if (n === line - 1 && !/^\s*(\/\/|\/\*)/.test(s)) continue;   // the previous line only counts if it is a whole-line comment
    const hit = tags.find(t => c.includes(t));
    if (hit) return hit;
  }
  return null;
}

/** Strip the // comment and string contents of a line (keeping the quotes), for matching code with regexes */
const CODE_TOKEN = /(['"`])(?:\\.|(?!\1).)*\1|((?<=[=(\[,:!&|?{};]|^|\breturn)\s*)\/(?![/*])(?:\\.|\[(?:\\.|[^\]])*\]|[^/\\])+\/[gimsuvy]*|\/\*.*?\*\/|\/\/.*$/g;

export function codeOnly(line) {
  return line.replace(CODE_TOKEN, (m, q, pre) => q ? q + q : pre !== undefined ? pre + '/r/' : '');
}

/** Value of a string literal ('x', "x", a template without substitutions), else null */
export function strValue(n) {
  if (!n) return null;
  if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  return null;
}

/** The initializer node of const NAME = <init> in the same file */
export function constInit(sf, name) {
  let found = null;
  visit(sf, n => { if (!found && ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) found = n.initializer; });
  return found;
}

/** Property names (strings) of an object literal; follows ...X by resolving X in the same file */
export function objectKeys(sf, node, depth = 0) {
  const keys = [];
  if (!node || depth > 5) return { keys, complete: false };
  if (ts.isIdentifier(node)) return objectKeys(sf, constInit(sf, node.text), depth + 1);
  if (!ts.isObjectLiteralExpression(node)) return { keys, complete: false };
  let complete = true;
  for (const p of node.properties) {
    if (ts.isSpreadAssignment(p)) { const r = objectKeys(sf, p.expression, depth + 1); keys.push(...r.keys); complete &&= r.complete; continue; }
    const k = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name)) ? p.name.text : null;
    if (k != null) keys.push(k); else complete = false;
  }
  return { keys, complete };
}

/** Values of a string array literal: supports ...X, ...Object.keys(X) and same-file constants */
export function stringArray(sf, node, depth = 0) {
  const vals = [];
  if (!node || depth > 5) return { vals, complete: false };
  if (ts.isIdentifier(node)) return stringArray(sf, constInit(sf, node.text), depth + 1);
  if (ts.isCallExpression(node) && node.expression.getText() === 'Object.keys') { const r = objectKeys(sf, node.arguments[0], depth + 1); return { vals: r.keys, complete: r.complete }; }
  if (ts.isPropertyAccessExpression(node)) {   // STEP_KEYS.step
    const base = constInit(sf, node.expression.getText());
    if (base && ts.isObjectLiteralExpression(base)) {
      const p = base.properties.find(p => p.name?.getText() === node.name.text);
      if (p && ts.isPropertyAssignment(p)) return stringArray(sf, p.initializer, depth + 1);
    }
    return { vals, complete: false };
  }
  if (!ts.isArrayLiteralExpression(node)) return { vals, complete: false };
  let complete = true;
  for (const el of node.elements) {
    if (ts.isSpreadElement(el)) { const r = stringArray(sf, el.expression, depth + 1); vals.push(...r.vals); complete &&= r.complete; continue; }
    const v = strValue(el);
    if (v != null) vals.push(v); else complete = false;
  }
  return { vals, complete };
}

let exportsMap = null;
const engineExports = () => exportsMap ??= JSON.parse(readFileSync(join(P.ENGINE, 'package.json'), 'utf8')).exports;
const resolveCache = new Map();
const statCache = new Map();
let knownRelFiles = null;
const knownFiles = () => (knownRelFiles ??= new Set([...projectFiles(['.js', '.mjs', '.ts', '.d.ts', '.json']), P.INDEX_DTS_REL]));
function isFileCached(cand) {
  if (statCache.has(cand)) return statCache.get(cand);
  const ok = existsSync(cand) && statSync(cand).isFile();
  statCache.set(cand, ok);
  return ok;
}
/** Resolve an import path to a project file (relative paths and site paths starting with /); null if it cannot be resolved */
export function resolveImport(fromFile, spec) {
  const dir = dirname(abs(fromFile));
  const key = `${dir}|${spec}`;
  if (resolveCache.has(key)) return resolveCache.get(key);
  let p;
  if (spec.startsWith('.')) p = resolve(dir, spec);
  else if (spec.startsWith('/')) p = join(P.workspaceOf(dir) ?? ROOT, spec);   // site path: relative to the workspace root
  else if (spec === P.ENGINE_PKG) p = abs(P.INDEX_JS_REL);
  else if (P.optionalEntry(spec)) p = P.optionalEntry(spec);   // an add-on package (@threedog/terrain-noise)
  else if (spec.startsWith(P.ENGINE_PKG + '/')) {
    const exp = engineExports()['.' + spec.slice(P.ENGINE_PKG.length)];
    const target = typeof exp === 'string' ? exp : exp?.default;
    if (target) p = join(P.ENGINE, target);   // fixed subpaths of package.json exports (threedog/core, threedog/error-hints)
    else { resolveCache.set(key, null); return null; }
  } else {
    resolveCache.set(key, null);
    return null;
  }
  const known = knownFiles();
  let hit = null;
  for (const cand of [p, p + '.js', join(p, 'index.js')]) {
    const r = rel(cand);
    if (known.has(r) || isFileCached(cand)) {
      hit = r;
      break;
    }
  }
  resolveCache.set(key, hit);
  return hit;
}

/** The paths one line imports: static (`from '...'`, `import '...'`) and dynamic (`import('...')`); comment lines and the // comment are skipped */
export const importSpecs = raw => {
  if (/^\s*(\*|\/\*|\/\/)/.test(raw)) return [];
  const clean = raw.replace(CODE_TOKEN, (m, q, pre) => q ? m : pre !== undefined ? pre + '/r/' : '');
  return [...clean.matchAll(/(?:\bfrom\s+|\bimport\s*\(\s*|(?:^|;\s*)import\s+)['"]([^'"]+)['"]/g)].map(m => m[1]);
};

/** Extract static ImportDeclaration, re-export ExportDeclaration, and dynamic import('...') CallExpression string literals from a file AST */
export function fileImports(file) {
  const out = [];
  visit(parse(file), n => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteralLike(n.moduleSpecifier)) {
      out.push({ spec: n.moduleSpecifier.text, line: lineOf(n) });
    } else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments.length && ts.isStringLiteralLike(n.arguments[0])) {
      out.push({ spec: n.arguments[0].text, line: lineOf(n) });
    }
  });
  return out;
}
/** Where a relative import from a file lands in modules/: { folder, path } (path inside modules/: '<folder>/x.js'), null when it lands outside
 *  modules/ or is not relative. Resolved as a path, so '../../modules/nav/x.js' lands in nav like '../nav/x.js' (R16, R25) */
export function moduleTarget(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const to = rel(resolve(dirname(abs(fromFile)), spec));
  if (!to.startsWith(P.MODULES_REL + '/')) return null;
  const path = to.slice(P.MODULES_REL.length + 1);
  return { folder: path.split('/')[0], path };
}

/** Read d.ts with the TypeScript type checker (shared by R6 and R7) */
let program = null;
export function dtsProgram() {
  if (!program) program = ts.createProgram(dtsFiles().map(abs), { noEmit: true, skipLibCheck: true, moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, types: [] });
  return program;
}

/**
 * The public engine surface read from the d.ts program above (shared by R18 and R22): { checker, engine (the Engine type),
 * exports (names exported by index.d.ts), namespaces ([{ name, type }]: Engine properties whose type is declared by the engine and has methods) }
 */
let api = null;
const PRIMITIVE = ts.TypeFlags.BooleanLike | ts.TypeFlags.NumberLike | ts.TypeFlags.StringLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined;
export function engineApi() {
  if (api) return api;
  const prog = dtsProgram(), checker = prog.getTypeChecker(), sf = prog.getSourceFile(abs(P.INDEX_DTS_REL));
  const mod = sf && checker.getSymbolAtLocation(sf);
  const exp = mod ? checker.getExportsOfModule(mod) : [];
  const sym = exp.find(s => s.name === 'Engine');
  const engine = sym && checker.getDeclaredTypeOfSymbol(sym.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(sym) : sym);
  const typeOf = s => { const d = s.declarations?.[0]; return d ? checker.getNonNullableType(checker.getTypeOfSymbolAtLocation(s, d)) : null; };
  const ownType = t => { const parts = t.isUnion() ? t.types : [t]; return parts.every(x => { if (x.flags & PRIMITIVE) return false; const f = x.getSymbol()?.declarations?.[0]?.getSourceFile().fileName; return !f || !/node_modules\/(?!threedog\/)/.test(f.replace(/\\/g, '/')); }); };
  const isMethod = (s, t) => { const d = s.declarations?.[0]; return d && (ts.isMethodSignature(d) || ts.isMethodDeclaration(d) || checker.getTypeOfSymbolAtLocation(s, d).getCallSignatures().length > 0); };
  const namespaces = [];
  for (const s of engine ? checker.getPropertiesOfType(engine) : []) {
    const d = s.declarations?.[0];
    if (!d || s.name.startsWith('_') || s.getJsDocTags(checker).some(t => t.name === 'internal') || ts.isMethodSignature(d) || ts.isMethodDeclaration(d)) continue;
    const t = typeOf(s);
    if (t && ownType(t) && checker.getPropertiesOfType(t).some(m => isMethod(m, t))) namespaces.push({ name: s.name, type: t });
  }
  return (api = { checker, engine, typeOf, exports: new Set(exp.map(s => s.name)), namespaces });
}

/** Generated docs (not edited by hand, exempt from size checks etc.) */
export const GENERATED = P.GENERATED;
/** A generated source file (layer-scan and R10 both leave these out) */
export const isGeneratedFile = f => /[.]generated[.]js$/.test(f);

/** Path inside the engine package (relative to the repo root): E('modules/x.js') → 'packages/engine/modules/x.js' */
export const E = sub => `${P.ENGINE_REL}/${sub}`;
/** Regex for a path inside the engine package (source is the part after packages/engine/): reE('modules\\/debug\\/') */
export const reE = source => new RegExp(`^${P.ENGINE_REL.replace(/\//g, '\\/')}\\/${source}`);
/** Is this engine source (entry files, or under core modules render ui) */
export const isEngineCode = f => P.ENGINE_ENTRY_FILES_REL.includes(f) || P.ENGINE_CODE_DIRS_REL.some(d => P.under(f, d));
/** Shared duplicate-rule exclusion (generated files, tests, templates) */
export const isDupSkip = f => isGeneratedFile(f) || /\/tests\//.test(f) || P.under(f, `${P.TOOLS_REL}/templates`);
/** Native check, bench and spike scripts (packages/native/{examples,tools}): each is run on its own (node examples/x-check.mjs) and read top to bottom, so its few lines of setup and print helpers
 *  (check, sleep, flag) stay in the file; sharing them would tie ~140 independent scripts to one import and each differs a little in how it counts failures. The duplicate rules do not compare them. */
export const isStandaloneScript = f => P.under(f, `${P.NATIVE_REL}/examples`) || P.under(f, `${P.NATIVE_REL}/tools`);
/** Files the duplicate rules (R10, R31) compare: engine + tools + native {src, bin} (build output, vendored thirdparty, generated files and standalone scripts left out), so a copy in native of engine code is seen too */
export const dupFiles = () => [...engineFiles(), ...walk(P.TOOLS_REL, ['.js', '.mjs']), ...P.DUP_EXTRA_DIRS_REL.flatMap(d => walk(d, ['.js', '.mjs']))]
  .filter(f => !isDupSkip(f) && !isStandaloneScript(f) && !/\/(build[^/]*|out|thirdparty)\//.test(f));
/** Whether a module file is a contract definition */
export const isContractFile = f => /(^|[/.])contract\.js$/.test(f);
/** Dynamically import a repo-relative module path */
export const loadRepoModule = f => import(pathToFileURL(abs(f)).href);
/** Walk non-comment lines of engine files outside `allow` ([regex, reason][]), invoking `fn(f, raw, lineNo)` */
export function scanEngineLines(allow, fn) {
  const out = [];
  for (const f of engineFiles()) {
    if (allow.some(([r]) => r.test(f))) continue;
    lines(f).forEach((raw, i) => {
      if (!/^\s*(\*|\/\*|\/\/)/.test(raw)) fn(out, f, raw, i + 1);
    });
  }
  return out;
}

/**
 * Start a run: forget what the last one read. The caches above are "once per run"; without this a second run in the same process (the tool tests run every
 * check in one) saw the files of the first, so a game added between two runs was never scanned. runRules calls it; a test that calls one rule's run() calls it first
 */
export function freshRun() {
  for (const m of [walked, textCache, sfCache, resolveCache, statCache]) m.clear();
  gameRels = exportsMap = knownRelFiles = program = api = null;
}
