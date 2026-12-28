// The measured layer data: which layer imports which, who reads whose private members, which names core, render and ui hold, which member one module reads on
// another. Read from the syntax tree of every source file, once per process. Two users: R25 (the gate, with the one allowlist) and layer-scan.mjs (the report).
// A private member is `x._name` with `x` not `this`. Its owner is the folder that assigns or declares `_name`; a name declared in several folders counts as
// "own" when the reader is one of them, so a reach between two same-named privates is missed. Written limit, not a proof of absence.
import { bindingOf } from './rules/R33-authored-placement.mjs';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ts, parse, visit, isEngineReceiver, lineOf, walk, abs, resolveImport, isGeneratedFile, P } from './rules/_lib.mjs';

export const E = P.ENGINE_REL, short = f => f.replace(`${E}/`, '');
const { metadata } = await import(pathToFileURL(abs(P.METADATA_REL)).href);

/** The layer a file belongs to; core splits by folder because the inventory asks about each part of it */
export function layerOf(f) {
  const s = short(f);
  if (s === 'index.js' || s === 'presets.js') return 'entry';
  let m;
  if ((m = /^core\/([^/]+)\//.exec(s))) return `core/${m[1]}`;
  if (s.startsWith('render/')) return 'render';
  if (s.startsWith('ui/')) return 'ui';
  if ((m = /^modules\/([^/]+)\//.exec(s))) return `modules/${m[1]}`;
  if (s.startsWith('examples/')) return 'examples';
  if (f.startsWith(`${P.TOOLS_REL}/templates/`)) return 'templates';
  if (f.startsWith(`${P.TOOLS_REL}/`)) return 'tools';
  if ((m = /^packages\/([^/]+)\//.exec(f))) return `pkg/${m[1]}`;
  return 'other';
}
export const band = l => l.startsWith('modules/') ? 'modules' : l.startsWith('core/') ? 'core' : l.startsWith('pkg/') ? 'addons' : l;

const engineCode = [`${E}/index.js`, `${E}/presets.js`, ...P.ENGINE_CODE_DIRS_REL.flatMap(d => walk(d))];
const outside = [...walk(`${E}/examples`, ['.js', '.mjs']), ...walk(P.TOOLS_REL, ['.js', '.mjs']).filter(f => !f.includes('/tests/') && !f.includes('/node_modules/')),
  ...['post-effects', 'terrain-noise'].flatMap(p => walk(`packages/${p}`, ['.js', '.mjs']).filter(f => !f.includes('/node_modules/')))];
const files = [...new Set([...engineCode, ...outside])].filter(f => !isGeneratedFile(f));
const trees = new Map(files.map(f => [f, parse(f)]));

// 1. Imports. One edge per import statement; `import type` and JSDoc imports are not dependencies at run time and are not counted
const edges = [], external = new Map();
for (const [f, sf] of trees) visit(sf, n => {
  let spec = null;
  if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) spec = n.moduleSpecifier.text;
  else if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) spec = n.arguments[0].text;
  if (!spec) return;
  const to = resolveImport(f, spec), from = layerOf(f);
  if (to) { const target = layerOf(to); if (target !== from) edges.push({ from, to: target, file: f, line: lineOf(n), spec, target: to }); return; }
  if (!spec.startsWith('.') && !spec.startsWith('node:')) {
    const pkg = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
    const key = `${band(from)} -> ${pkg}`;
    external.set(key, (external.get(key) ?? 0) + 1);
    if (spec.startsWith(`${P.ENGINE_PKG}/`)) edges.push({ from, to: 'engine-subpath', file: f, line: lineOf(n), spec, target: spec });
  }
});

// 2. Who declares each private name. Factories also initialize private state on
// local records, but a module writing into the engine cannot become its owner.
export function writesEngine(node, follow = true) {
  while (ts.isPropertyAccessExpression(node)) {
    if (isEngineReceiver(node)) return true;
    node = node.expression;
  }
  if (isEngineReceiver(node)) return true;
  const init = follow && ts.isIdentifier(node) && bindingOf(node);
  return !!init && writesEngine(init, false);
}
const declared = new Map();
const note = (name, f) => { const k = layerOf(f); if (!declared.has(name)) declared.set(name, new Set()); declared.get(name).add(k); };
for (const [f, sf] of trees) visit(sf, n => {
  if ((ts.isMethodDeclaration(n) || ts.isPropertyDeclaration(n) || ts.isGetAccessor(n) || ts.isSetAccessor(n)) && n.name?.getText().startsWith('_')) note(n.name.getText(), f);
  if (ts.isPropertyAssignment(n) && n.name?.getText().startsWith('_')) note(n.name.getText(), f);
  if (ts.isBinaryExpression(n) && [ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken].includes(n.operatorToken.kind) &&
      ts.isPropertyAccessExpression(n.left) && n.left.name.text.startsWith('_')) {
    if (layerOf(f).startsWith('modules/') && writesEngine(n.left.expression)) return;
    note(n.left.name.text, f);
  }
});
const reaches = [], foreign = [], innerReach = [];
/** core, render and ui are one layer: they may reach each other, no module */
export const inner = l => /^(core|render|ui)\b/.test(l);
for (const [f, sf] of trees) visit(sf, n => {
  if (!ts.isPropertyAccessExpression(n) || !n.name.text.startsWith('_') || n.expression.kind === ts.SyntaxKind.ThisKeyword) return;
  const name = n.name.text, from = layerOf(f), owners = declared.get(name);
  const row = { from, name, file: f, line: lineOf(n), text: n.getText().slice(0, 48).replace(/\s+/g, ' ') };
  if (!owners) foreign.push(row);   // nobody in the repo declares it: three.js, Rapier, the browser, or a name made by a computed write
  else if (owners.has(from)) return;
  else if ([...owners].some(inner) && inner(from)) innerReach.push({ ...row, owner: [...owners].join('+') });   // core, render and ui are one layer by design: counted apart
  else reaches.push({ ...row, owner: [...owners].join('+') });
});

// 3. Core, render and ui naming a module. Every spelling, not only the three receivers R27 reads: strings too, because engine.has('terrain') and a table key are the same knowledge
const moduleNames = new Set(Object.keys(metadata.modules ?? {}));
const capNames = new Set(Object.values(metadata.modules ?? {}).flatMap(m => m.provides ?? []));
const names = new Set([...moduleNames, ...capNames]);
const WORDS_THAT_ARE_ALSO_ENGLISH = new Set(['content', 'camera', 'level', 'world', 'ground', 'picture', 'lights', 'debug', 'tone']);
const known = [];
for (const [f, sf] of trees) {
  if (!/^(core|render|ui)\b/.test(layerOf(f))) continue;
  visit(sf, n => {
    if (ts.isPropertyAccessExpression(n) && names.has(n.name.text) && /^(?:e|engine|this\.e|this\.engine|this\._engine|this\.engine\?|ctx\.engine)$/.test(n.expression.getText()))
      known.push({ file: f, line: lineOf(n), how: 'prop', name: n.name.text, text: n.getText() });
    if (ts.isStringLiteralLike(n) && names.has(n.text)) {
      const p = n.parent;
      if (ts.isImportDeclaration(p)) return;
      // call: engine.has('terrain') / engine._modules.get('weather') is the same dependency as e.terrain (R25 fails it; a table key is only reported)
      known.push({ file: f, line: lineOf(n), how: 'string', name: n.text, call: ts.isCallExpression(p) && /(^|\.)has$|modules\.get$/.test(p.expression.getText()), text: p.getText().slice(0, 70).replace(/\s+/g, ' ') });
    }
    // a module's display name ('module.terrain') is the module's own text, registered with its other strings: core/base/I18n.js holds none
    if (ts.isStringLiteralLike(n) && f.endsWith('core/base/I18n.js') && moduleNames.has(/^module\.(\w+)$/.exec(n.text)?.[1]))
      known.push({ file: f, line: lineOf(n), how: 'i18n', name: n.text.slice(7), text: n.text });
  });
}

// 4. One module reading another: which members, and whether a game could see them too. A member that is not in the public surface is a contract only by habit
const surface = readFileSync(abs('docs/api-surface.txt'), 'utf8');
const inSurface = (mod, member) => new RegExp(`\\b${mod}\\.${member}\\b`).test(surface) || new RegExp(`\\.${member}\\b`).test(surface);
const decl = new Map(Object.entries(metadata.modules ?? {}).map(([k, m]) => [k, m]));
const folderOfModule = new Map();
for (const [f, sf] of trees) {
  const l = layerOf(f);
  if (!l.startsWith('modules/')) continue;
  const folder = l.slice(8);
  visit(sf, n => { if (ts.isPropertyAssignment(n) && n.name?.getText() === 'name' && ts.isStringLiteralLike(n.initializer) && decl.has(n.initializer.text)) folderOfModule.set(n.initializer.text, folder); });
}
const ownFolder = name => folderOfModule.get(name) ?? [...decl].find(([, m]) => (m.provides ?? []).includes(name))?.[0];
const cross = new Map(), undeclared = new Map();
for (const [f, sf] of trees) {
  const l = layerOf(f);
  if (!l.startsWith('modules/')) continue;
  const folder = l.slice(8);
  const mine = [...decl].filter(([k]) => folderOfModule.get(k) === folder).map(([, m]) => m);
  const listed = new Set(mine.flatMap(m => [...(m.requires ?? []), ...(m.optional ?? []), ...(m.provides ?? [])]));
  visit(sf, n => {
    if (!ts.isPropertyAccessExpression(n) || !/^(?:e|engine|this\.e|this\.engine)$/.test(n.expression.getText().replace(/\?$/, '')) || !names.has(n.name.text)) return;
    const owner = folderOfModule.get(ownFolder(n.name.text)) ?? ownFolder(n.name.text) ?? n.name.text;
    if (owner === folder) return;
    if (!listed.has(n.name.text) && mine.length) { const k = `${folder} -> ${n.name.text}`; if (!undeclared.has(k)) undeclared.set(k, `${short(f)}:${lineOf(n)}`); }
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.expression === n) {
      const member = p.name.text, k = `${n.name.text}.${member}`;
      if (!cross.has(k)) cross.set(k, { readers: new Set(), site: `${short(f)}:${lineOf(p)}`, pub: inSurface(n.name.text, member) });
      cross.get(k).readers.add(folder);
    }
  });
}

// Where a member read across folders is stated when no public page has it: its contract, or @internal on its definition (a method, a getter, a this.x = line)
function stated(mod, member) {
  const c = metadata.contracts?.[mod];
  if (c && [...c.api, ...c.fields].includes(member)) return 'contract';
  const folder = folderOfModule.get(ownFolder(mod)) ?? ownFolder(mod) ?? mod;
  const named = n => (ts.isExpressionStatement(n) && ts.isBinaryExpression(n.expression) && ts.isPropertyAccessExpression(n.expression.left) ? n.expression.left.name.text : n.name?.getText());
  let hit = null;
  for (const [f, sf] of trees) if (layerOf(f) === `modules/${folder}`) visit(sf, n => { if ((n.jsDoc ?? []).some(d => /@internal\b/.test(d.getText())) && named(n) === member) hit = '@internal'; });
  return hit;
}
const hidden = [...cross].filter(([, v]) => !v.pub).map(([k, v]) => [k, { ...v, stated: stated(...k.split('.')) }]);
const unstated = hidden.filter(([, v]) => !v.stated).map(([k, v]) => `${k} (${v.site})`);
export { metadata, files, trees, edges, external, reaches, foreign, innerReach, known, moduleNames, capNames, names, WORDS_THAT_ARE_ALSO_ENGLISH, cross, undeclared, hidden, unstated, folderOfModule };
