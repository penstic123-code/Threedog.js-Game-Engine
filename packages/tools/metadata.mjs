// Metadata generator: one file of facts about the engine's modules, read from what the code already declares (module definitions, params, content sections,
// contracts, placement fields, the type declarations the api pages are made from). Step of npm run map; `--check` (npm run check) says when the file is stale.
//   node packages/tools/metadata.mjs [--check]
// Why generated and not a format the modules are rewritten into: the code stays the only place a fact is written. Why one file: catalog, how, the editor, the rules
// and the content loader used to keep their own copies (a section -> module table, api page parsing in two tools, a second walk over the contracts).
// Facts only a running game has (its own modules, ops, template state) stay with engine.dev.catalog() and engine.content.fields().
// Output is JS, not JSON, so the content loader can import sectionHomes in a browser without the rest: a bundler drops the unused `metadata`.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve, relative, isAbsolute } from 'node:path';
import { ts, parse, visit, walk, abs, isContractFile as isContract, loadRepoModule as load, P } from './rules/_lib.mjs';
import { withDomStub } from './content-check/dom-stub.mjs';
import { parseOptions } from './lib/cli-args.mjs';
import { badDocRef } from './lib/doc-ref-check.mjs';
import { pageFacts } from './apidoc/lib.mjs';
import { validateOptionGuards } from './capability-contract.mjs';

const CHECK = !!parseOptions(process.argv.slice(2), { flags: ['check'] }).opt.check;
const OUT = abs(P.METADATA_REL);
const HOMES_OUT = abs(P.SECTION_HOMES_REL);
const ARGS = { net: { role: 'host', transport: {} } };   // the one factory that refuses to build with no options; a definition is only read here, nothing connects
const AUTHORED = f => !f.startsWith(`${P.MODULES_REL}/content/`);   // a pack's own actions are the game's, listed in its GAMEMAP
const [{ parseSchema, schemaInfo }, { PLACEMENT_FIELDS }, { SKIP_KINDS, TIME_HOOKS }, { BASIC_KEYS }] = await Promise.all([load(`${P.CORE_REL}/base/params.js`), load(P.CONTENT_RULES_REL), load(`${P.CORE_REL}/engine/moduleTypes.js`), load(`${P.CORE_REL}/input/inputDefaults.js`)]);

/** Every module definition in the source: { file, call: the factory's name }. What the definition says is read by calling the factory, so a computed table counts too */
function factories() {
  const out = [];
  for (const file of walk(P.MODULES_REL)) {
    if (isContract(file)) continue;
    visit(parse(file), n => {
      // A public composition can delegate the actual definitions to separate files.
      if (ts.isFunctionDeclaration(n) && n.name && ts.getJSDocTags(n).some(t => t.tagName.text === 'moduleFactory')) {
        out.unshift({ file, call: n.name.text });
      }
      if (!ts.isObjectLiteralExpression(n)) return;
      const has = k => n.properties.some(p => (p.name?.text ?? p.name?.getText()) === k);
      const name = n.properties.find(p => ts.isPropertyAssignment(p) && p.name.getText() === 'name');
      if (!name || !ts.isStringLiteralLike(name.initializer) || !['install', 'fixed', 'frame'].some(has)) return;
      let fn = n.parent;
      while (fn && !(ts.isFunctionDeclaration(fn) && fn.name) && !(ts.isFunctionLike(fn) && ts.isVariableDeclaration(fn.parent))) fn = fn.parent;
      const call = fn?.name?.getText() ?? fn?.parent?.name?.getText();
      if (call && !out.some(x => x.file === file && x.call === call)) out.push({ file, call });
    });
  }
  return out;
}

/** Names on a contract that their source marks @internal: other modules call them and a replacement must give them, games do not, so they stay out of the types */
function internalOf(c, file) {
  const dir = file.slice(0, file.lastIndexOf('/')), api = new Set(c.api ?? []), out = new Set();
  for (const f of walk(dir)) visit(parse(f), n => {
    const k = n.name?.getText();
    if (api.has(k) && (n.jsDoc ?? []).some(d => /@internal\b/.test(d.getText()))) out.add(k);
  });
  return [...out].sort();
}

/** Input actions the modules declare: { action, param?, context, label, optional?, hasKey?, file }; hasKey: a basic the engine binds itself. A name held in a variable shows the option it comes from and that option's default */
function actionsOf(modules) {
  const out = [], byFile = Object.fromEntries(Object.values(modules).map(m => [m.file, m]));
  const text = n => n ? (ts.isStringLiteralLike(n) ? n.text : n.getText().replace(/\s+/g, '')) : null;
  for (const file of walk(P.MODULES_REL).filter(AUTHORED)) {
    const sf = parse(file), defaults = {};
    visit(sf, n => { if (ts.isBindingElement(n) && n.initializer && ts.isStringLiteralLike(n.initializer)) defaults[n.name.getText()] ??= n.initializer.text; });
    visit(sf, n => {
      if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression) || !/^(define|action)$/.test(n.expression.name.text) || !/(^|\.)input$/.test(n.expression.expression.getText())) return;
      const [a, o] = n.arguments, isVar = ts.isIdentifier(a), def = isVar ? defaults[a.text] ?? byFile[file]?.params?.[a.text]?.default : null;
      // A declared boolean option can gate an action. Only a direct positive condition in the registering block is evidence.
      const block = n.parent?.parent, branch = block?.parent;
      let guard = branch && ts.isIfStatement(branch) && branch.thenStatement === block ? branch.expression : null;
      while (guard && ts.isBinaryExpression(guard) && guard.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) guard = guard.left;
      const key = guard && ts.isPropertyAccessExpression(guard) ? guard.name.text : null;
      const when = key && byFile[file]?.params?.[key]?.type === 'bool' ? key : null;
      const field = k => { const p = o?.properties?.find(x => x.name?.getText() === k); return p && (ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer) ? p.initializer.text : '(variable)'); };
      out.push({ action: def ?? text(a), ...(def && { param: a.text }), ...(when && { when }), context: field('context') || 'walk', label: field('label') || '', ...(/\boptional: true\b/.test(o?.getText() ?? '') && { optional: true }), ...(BASIC_KEYS[def ?? text(a)] && { hasKey: true }), file });
    });
  }
  return out;
}

/** Extract { key: { type?, desc } } from a JSDoc block (inline fields, @property lines, and "key: desc" prose) */
function extractFromJsDoc(docText) {
  const out = {};
  const put = (k, desc, type) => {
    const d = (desc ?? '').replace(/^\s*\*\s?/gm, ' ').replace(/\s+/g, ' ').trim();
    if (k && (!out[k] || (!out[k].desc && d))) out[k] = { ...(type && { type }), desc: d };
  };
  for (const m of docText.matchAll(/@property\s+\{([^}]+)\}\s+\[?([\w$]+)(?:=[^\]]*)?\]?\s*[-—:]?\s*([^\n@*]+)/g)) put(m[2], m[3], m[1].trim());
  for (const m of docText.matchAll(/\/\*\*([\s\S]*?)\*\/\s*([\w$]+)\??\s*:\s*([^,;\n}]+)/g)) put(m[2], m[1], m[3].trim());
  const clean = docText.replace(/^\/\*\*|\*\/$/g, '').replace(/^\s*\*\s?/gm, '')
    .replace(/@example\b[\s\S]*?(?=\n\s*@\w|$)/g, '').replace(/@returns\b[\s\S]*?(?=\n\s*@\w|$)/g, '');
  for (const seg of clean.split(/[;.\n]+/)) {
    const m = /^\s*([a-zA-Z_$][\w$]*(?:\s*\/\s*[a-zA-Z_$][\w$]*)*)\s*:\s*(.+)$/.exec(seg);
    if (!m) continue;
    const keys = m[1].split('/').map(s => s.trim()), desc = m[2].trim();
    if (!desc || /^['"{[]/.test(desc)) continue;
    for (const k of keys) if (!/^(Options|Example|Defaults|Host|Client|State|Note|Usage)$/i.test(k)) put(k, desc);
  }
  return out;
}

/** Extract option docs from the factory function's JSDoc and any same-file @typedef it references */
function sourceOptionDocs(file, call) {
  if (!file || !existsSync(abs(file))) return {};
  const sf = parse(file), text = sf.getFullText(), out = {};
  const merge = map => { for (const [k, v] of Object.entries(map)) if (!out[k] || (!out[k].desc && v.desc)) out[k] = v; };
  let targetDoc = '', typeName = null;
  visit(sf, n => {
    if (targetDoc) return;
    const name = ts.isFunctionDeclaration(n) ? n.name?.text : ts.isVariableDeclaration(n) && ts.isFunctionLike(n.initializer) ? n.name?.getText() : null;
    if (!name || (call && name !== call)) return;
    const target = ts.isVariableDeclaration(n) ? n.parent.parent : n;
    const jsdocs = (ts.getLeadingCommentRanges(text, target.getFullStart()) ?? []).map(r => text.slice(r.pos, r.end)).filter(c => c.startsWith('/**'));
    if (!jsdocs.length) return;
    targetDoc = jsdocs.at(-1);
    const pm = /@param\s+\{([A-Z][\w$]*)\}\s+\[?(?:opts|options|all)\b/.exec(targetDoc);
    if (pm) typeName = pm[1];
  });
  if (typeName) {
    const td = new RegExp(`/\\*\\*[\\s\\S]*?@typedef\\s+[\\s\\S]*?\\b${typeName}\\b[\\s\\S]*?\\*/`).exec(text);
    if (td) merge(extractFromJsDoc(td[0]));
  }
  if (targetDoc) merge(extractFromJsDoc(targetDoc));
  return out;
}

/** Resolve option docs for a module: its own api page, else companion base page (*Draw -> base), merged with source JSDoc */
function moduleOptionDocs(id, file, call) {
  const own = pageFacts(id), base = !own?.options && /Draw$/.test(id) ? pageFacts(id.slice(0, -4)) : null;
  const pageOpts = own?.options ?? base?.options ?? null, srcOpts = sourceOptionDocs(file, call);
  const options = { ...srcOpts, ...(pageOpts ?? {}) };
  for (const [k, v] of Object.entries(srcOpts)) if (options[k] && !options[k].desc && v.desc) options[k] = { ...options[k], desc: v.desc };
  return { own, options, hasPageOptions: !!pageOpts };
}

/** params with the page's and source JSDoc's words merged in: the schema keeps names, defaults and checks; the type and the sentence live once, in the JSDoc */
function paramsOf(def, optsMap) {
  if (!def.params) return null;
  const info = schemaInfo(parseSchema(`module ${def.name} params`, def.params));
  for (const [k, s] of Object.entries(info)) {
    const d = optsMap?.[k];
    if (d?.type && s.type === 'any') s.docType = d.type;
    if (!s.desc && d?.desc) s.desc = d.desc;
  }
  return info;
}

// Single source of truth for architectural layers (consumed by apidoc/tables.mjs, lib/remind.mjs, and how-answer.mjs)
const VALID_LAYERS = new Set(['L1', 'L2', 'L3']);
const DEFAULT_L1 = ['host', 'phase', 'ready', 'signal', 'start', 'dispose', 'events', 'time', 'random', 'onFixed', 'onFrame', 'nextFixed', 'saves', 'vars', 'session', 'timeline', 'flow', 'page', 'input', 'mod', 'wrap', 'ops', 'use', 'unuse', 'has', 'describe', 'explain'];
const DEFAULT_L3 = ['players', 'control', 'characters', 'i18n', 'ui', 'settings', 'photo', 'triggers', 'interactions', 'dialogue', 'inventory', 'pickups', 'quests', 'hud', 'content'];
const DEFAULT_L3_ALT = 'skip this optional preset if your rules differ; write a standalone game/ module using engine.saves.define + engine.ops.define (recipes/29-modules.md §5) or replace UI via engine.ui.set.';
const VALID_HINT_LAYERS = new Set(['core-invariant', 'optional-preset']);
// Non-L3 helper hints that remain optional presets, and L3-file hints that guard core invariants (pause -> engine.time.freeze, quality -> engine.gfx.quality)
const OPTIONAL_HINT_KINDS = new Set(['follow', 'plants', 'impostor', 'meshloop', 'tween', 'post']);
const CORE_INVARIANT_HINT_KINDS = new Set(['pause', 'quality']);

// What hand-written game code a system replaces, declared next to its definition as `export const handRolled` (a list of hints, or 'none: why no code shape can show it').
// A plain export and not a field of the definition: nothing imports it, so a game's bundle drops it and it costs nothing at run time. Regexes become strings here; rule R40 rebuilds them.
const FROZEN = { net: 'none: an own connection is a plain WebSocket, used on purpose' };   // modules/net is not edited for now (no multiplayer work), so its answer is kept here
const HINT_RE = ['quiet', 'quietRaw', 'code', 'raw', 'orRaw', 'not', 'notRaw'];
const hintData = (h, file) => ({ ...h, file, ...Object.fromEntries(HINT_RE.filter(k => h[k]).map(k => [k, String(h[k])])), ...(h.near && { near: h.near.map(n => ({ ...n, re: String(n.re) })) }), ...(h.yields && { yields: { ...h.yields, raw: String(h.yields.raw) } }) });
/** Every hint in the source, by kind. A file is read only when it declares one; core systems declare here too, they have no module definition */
async function hintsOf(problems, modules) {
  const out = {}, l3Files = new Set(Object.values(modules).filter(m => m.layer === 'L3').map(m => m.file));
  for (const file of P.ENGINE_CODE_DIRS_REL.flatMap(d => walk(d)).filter(f => readFileSync(abs(f), 'utf8').includes('export const handRolled'))) {
    const said = (await load(file)).handRolled;
    if (typeof said === 'string') { if (!/^none: .{12,}/.test(said)) problems.push(`${file}: handRolled must be a list of hints or 'none: <why no code shape shows it>'`); continue; }
    for (const h of said) {
      if (out[h.kind]) problems.push(`${file}: hint kind ${h.kind} is declared twice`);
      if (!h.kind || !h.seen || !h.use || !(h.code || h.raw)) problems.push(`${file}: hint ${h.kind} needs kind, seen, use and code or raw`);
      if (/\(recipes? \d/.test(h.use)) problems.push(`${file}: hint ${h.kind} points at a recipe in free text; use the docRef field`);
      if (h.docRef) { const bad = badDocRef(abs(P.DOCS_REL), h.docRef); if (bad) problems.push(`${file}: hint ${h.kind} docRef "${h.docRef}" ${bad}`); }
      let layer = h.layer;
      if (layer !== undefined && !VALID_HINT_LAYERS.has(layer)) {
        problems.push(`${file}: hint ${h.kind} has invalid layer "${layer}" (expected 'core-invariant' or 'optional-preset')`);
        layer = 'core-invariant';
      }
      layer ??= CORE_INVARIANT_HINT_KINDS.has(h.kind) ? 'core-invariant'
        : OPTIONAL_HINT_KINDS.has(h.kind) || l3Files.has(file) ? 'optional-preset'
        : 'core-invariant';
      out[h.kind] = { ...hintData(h, file), layer };
    }
  }
  return out;
}

/** Every pointer in an error code's docs must exist: a reworded heading would otherwise leave the code's Read: line pointing nowhere */
async function errorDocsProblems(problems) {
  const { ERROR_CODES } = await load('packages/engine/core/base/errorCodes.js');
  for (const [id, v] of Object.entries(ERROR_CODES)) for (const d of v.docs ?? []) { const bad = badDocRef(abs(P.DOCS_REL), d); if (bad) problems.push(`error code ${id}: docs "${d}" ${bad}`); }
}

/** Save parts a module registers: explicit declaration or contract first, else bounded BFS over relative imports strictly within the same module directory */
function savedParts(def, file, contract, multiDef = false) {
  if (Array.isArray(def.saves)) return [...def.saves];
  if (contract?.saves) return Array.isArray(contract.saves) ? [...contract.saves] : Object.keys(contract.saves);
  // Companion picture modules in multi-module factories (weatherDraw, vegetationDraw, terrainDraw) and gfx.* picture modules do not own game saves unless declared explicitly
  if (def.type === 'picture' && (multiDef || def.mount?.startsWith('gfx.'))) return [];
  const dir = resolve(abs(dirname(file))), start = resolve(abs(file));
  const read = f => { try { return readFileSync(f, 'utf8'); } catch { return ''; } };
  const visited = new Set([start]), queue = [start], parts = new Set();
  while (queue.length) {
    const cur = queue.shift(), text = read(cur), curDir = dirname(cur);
    for (const m of text.matchAll(/\.saves\??\.(?:define|register)\(['"]([\w-]+)['"]/g)) parts.add(m[1]);
    for (const m of text.matchAll(/(?:from|import)\s+['"](\.\.?\/[^'"]+\.js)['"]/g)) {
      const target = resolve(curDir, m[1]);
      const relToDir = relative(dir, target);
      // Stay strictly inside the module's own directory: never follow ../.. into core/ (fixes F-018)
      if (!relToDir || relToDir.startsWith('..') || isAbsolute(relToDir) || visited.has(target)) continue;
      visited.add(target);
      queue.push(target);
    }
  }
  return [...parts];
}

/** engine.<member> a module brings that the core does not: { module, by }; by is 'install', or the function that sets it later (engine.photo stays null until its module is installed). Why from the source:
 *  a slot name, a code member and what must exist first are three facts, and a tool that guesses one from another prints a member that is not there (test "how cards") */
function membersOf(modules) {
  const core = [`${P.CORE_REL}/engine/Engine.js`, `${P.CORE_REL}/engine/services.js`].map(f => readFileSync(abs(f), 'utf8')).join('\n');
  const inCore = k => new RegExp(`\\b(?:this|engine)\\.${k} = (?!null\\b)`).test(core), out = {}, list = Object.entries(modules), dir = f => f.slice(0, f.lastIndexOf('/'));
  // `e` is also what plenty of local loops call an entry, so a name counts only when the public surface lists it as an engine member
  const surface = new Set([...readFileSync(abs('docs/api-surface.txt'), 'utf8').matchAll(/^engine sub-objects \| (\w+)\./gm)].map(m => m[1]));
  for (const [id, m] of list) for (const slot of m.provides) if (slot !== id && /^\w+$/.test(slot) && !inCore(slot)) out[slot] ??= { module: id, by: 'install' };
  for (const file of walk(P.MODULES_REL).filter(f => !isContract(f))) visit(parse(file), n => {
    if (!ts.isBinaryExpression(n) || n.operatorToken.kind !== ts.SyntaxKind.EqualsToken || !ts.isPropertyAccessExpression(n.left) || !/^(e|engine)$/.test(n.left.expression.getText())) return;
    const k = n.left.name.text, owner = list.find(([, m]) => m.file === file) ?? list.find(([, m]) => dir(m.file) === dir(file));
    if (n.right.kind === ts.SyntaxKind.NullKeyword || !surface.has(k) || inCore(k) || !owner || modules[k]) return;
    let fn = n.parent;
    while (fn && !(ts.isFunctionLike(fn) && fn.name)) fn = fn.parent;
    out[k] ??= { module: owner[0], by: fn?.name?.getText() ?? 'install' };
  });
  return out;
}

function moduleOf(def, { file, call, from }, said, contract, multiDef, problems, guards) {
  const { own: page, options, hasPageOptions } = moduleOptionDocs(def.name, file, call);
  const params = paramsOf(def, options);
  const keys = Object.keys(params ?? {});
  const documented = hasPageOptions || (keys.length > 0 && keys.every(k => !!params[k].desc));
  let layer = def.layer ?? contract?.layer;
  if (layer !== undefined && !VALID_LAYERS.has(layer)) {
    problems.push(`${file}: module ${def.name} has invalid layer "${layer}" (expected 'L1', 'L2', or 'L3')`);
    layer = undefined;
  }
  layer ??= DEFAULT_L1.includes(def.name) ? 'L1' : DEFAULT_L3.includes(def.name) ? 'L3' : 'L2';
  const customAlternative = def.customAlternative ?? contract?.customAlternative ?? (layer === 'L3' ? DEFAULT_L3_ALT : undefined);
  return {
    call, from, file, ...(def.mount && { mount: def.mount }), ...(def.label && { label: def.label }), layer, ...(customAlternative && { customAlternative }),
    needs: [...new Set([...Object.keys(ARGS[call] ?? {}), ...Object.keys(page?.options ?? {}).filter(k => page.options[k].required)])], type: def.type ?? 'rules', provides: def.provides ?? [], requires: def.requires ?? [],
    ...(said && { handRolled: typeof said === 'string' ? said : said.map(h => h.kind) }),
    stage: def.stage ?? 'late', before: def.before ?? [], after: def.after ?? [],
    optional: Array.isArray(def.optional) ? def.optional : Object.keys(def.optional ?? {}), params,
    ...(Array.isArray(guards) && guards.length ? { guards } : {}),
    page: !!page, documented,
    names: page?.names ?? [], sections: Object.keys(def.content ?? {}), saves: savedParts(def, file, contract, multiDef),
    time: { kind: def.skipKind, hooks: TIME_HOOKS.filter(h => typeof def[h] === 'function'), ...(def.noSkip && { noSkip: def.noSkip }) },
  };
}

async function build() {
  const modules = {}, sections = {}, docs = {}, effects = {}, contracts = {}, rawContracts = {}, problems = [], list = factories();
  for (const file of [P.MODULES_REL, P.CORE_REL].flatMap(d => walk(d)).filter(isContract)) {
    const c = (await load(file)).default;
    rawContracts[c.name] = c;
    contracts[c.name] = { file, ...(c.kind && { kind: c.kind }), api: c.api ?? [], internal: [...new Set([...internalOf(c, file), ...(c.internal ?? [])])].sort(), fields: c.fields ?? [] };
  }
  // Resolve the actual public factory, including factories that install several modules.
  const sources = new Map();
  for (const specifier of ['threedog', '@threedog/kits/open-world', '@threedog/kits/rpg', '@threedog/kits/photo']) {
    sources.set(specifier, await import(specifier));
  }
  for (const f of list) {
    let defs, said, guardsByMod;
    try {
      const { handRolled, optionGuardsByModule, ...mod } = await load(f.file);
      said = handRolled;
      guardsByMod = optionGuardsByModule ?? null;
      f.from = [...sources].find(([, api]) => api[f.call] === mod[f.call])?.[0];
      defs = [mod[f.call](ARGS[f.call])].flat();
    } catch (e) { problems.push(`${f.file}: ${f.call}() would not build: ${e.message}`); continue; }
    const validDefs = defs.filter(d => d?.name && d.install), multiDef = validDefs.length > 1;
    if (guardsByMod && typeof guardsByMod === 'object') {
      const defNames = new Set(validDefs.map(d => d.name));
      for (const gMod of Object.keys(guardsByMod)) {
        if (!defNames.has(gMod)) problems.push(`${f.file}: optionGuardsByModule declares unknown module '${gMod}' (expected one of ${[...defNames].join(', ')})`);
      }
    }
    for (const def of validDefs) {
      modules[def.name] ??= moduleOf(def, f, said ?? FROZEN[def.name], rawContracts[def.name], multiDef, problems, guardsByMod?.[def.name]);
      for (const [name, s] of Object.entries(def.content ?? {})) { sections[name] = { owner: def.name, ...(s.live && { live: true }) }; docs[name] = s.desc; for (const [w, d] of Object.entries(s.effects ?? {})) effects[w] = { ref: d.ref, desc: d.desc, describe: d.describe('{v}') }; }
    }
  }
  for (const m of Object.values(modules)) if (!m.from) problems.push(`${m.file}: no public export for ${m.call}`);
  problems.push(...validateOptionGuards(modules));
  const l1 = new Set(DEFAULT_L1), l3 = new Set(DEFAULT_L3);
  for (const [id, m] of Object.entries(modules)) {
    if (m.layer === 'L1') { l1.add(id); l3.delete(id); }
    else if (m.layer === 'L3') { l3.add(id); l1.delete(id); }
    else { l1.delete(id); l3.delete(id); }
  }
  const layers = { L1: [...l1], L3: [...l3], customAlternative: DEFAULT_L3_ALT };
  const fields = Object.fromEntries(Object.entries(PLACEMENT_FIELDS).map(([shape, t]) => [shape, schemaInfo(parseSchema(`fields ${shape}`, t))]));
  for (const [name, d] of Object.entries(docs)) if (!d) problems.push(`section ${name} of module ${sections[name].owner} has no desc`);
  await errorDocsProblems(problems);
  const coreOpts = pageFacts('engine')?.options ?? {};
  const core = { params: sorted(Object.fromEntries(Object.entries(coreOpts).map(([k, d]) => [k, { ...(d.type && { docType: d.type }), desc: d.desc }]))) };
  return { problems, docs: sorted(docs), effects: sorted(effects), data: { core, layers, modules: sorted(modules), members: sorted(membersOf(modules)), sections: sorted(sections), contracts: sorted(contracts), actions: actionsOf(modules), fields, skipKinds: SKIP_KINDS, hints: sorted(await hintsOf(problems, modules)) } };
}
const sorted = o => Object.fromEntries(Object.entries(o).sort(([a], [b]) => a.localeCompare(b, 'en')));

/** section -> how to install what reads it, for the loader's error when nothing does */
const homeOf = (m, all) => `${all[m].call}()${all[m].requires.length ? ` after ${all[m].requires.map(r => all[r] ? all[r].call + '()' : r).join(', ')}` : ''}`;

const { problems, docs, effects, data } = await withDomStub(build);
if (problems.length) { console.log(problems.map(p => '  ✗ ' + p).join('\n')); process.exit(1); }
const homes = Object.fromEntries(Object.entries(data.sections).map(([name, s]) => [name, homeOf(s.owner, data.modules)]));
const homesText = `// Generated by npm run map, do not edit by hand. Source: packages/tools/metadata.mjs.\n`
  + `/** section name -> the module call that reads it */\nexport const sectionHomes = ${JSON.stringify(homes, null, 1)};\n`;
const text = `// Generated by npm run map, do not edit by hand. Source: packages/tools/metadata.mjs reads the module definitions, contracts and the type declarations.\n`
  + `import { sectionHomes } from './sectionHomes.generated.js';\n`
  + `export { sectionHomes };\n`
  + `/** section name -> what it holds, as its owner wrote it */\nexport const sectionDocs = ${JSON.stringify(docs, null, 1)};\n`
  + `/** effect word of a section -> ref, desc, describe ({v} is the value), as its owner wrote them */\nexport const sectionEffects = ${JSON.stringify(effects, null, 1)};\n`
  + `/** Modules, content sections, contracts and placement fields of the engine */\nexport const metadata = ${JSON.stringify(data, null, 1)};\n`;

if (CHECK) {
  if (!existsSync(OUT) || readFileSync(OUT, 'utf8') !== text || !existsSync(HOMES_OUT) || readFileSync(HOMES_OUT, 'utf8') !== homesText) {
    console.log(`✗ ${P.METADATA_REL} or ${P.SECTION_HOMES_REL} is not up to date, run npm run map`);
    process.exit(1);
  }
  console.log(`✓ metadata is up to date (${Object.keys(data.modules).length} modules)`);
} else {
  writeFileSync(HOMES_OUT, homesText);
  writeFileSync(OUT, text);
  console.log(`Generated ${P.METADATA_REL} & ${P.SECTION_HOMES_REL} (${Object.keys(data.modules).length} modules, ${Object.keys(data.sections).length} sections, ${Object.keys(data.contracts).length} contracts)`);
}
process.exit(0);   // module files keep timers and three.js state alive in Node; nothing here needs them to wind down
