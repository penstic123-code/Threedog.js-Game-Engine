// Determine which modules a route uses and what this project actually has.
import { readFileSync, existsSync } from 'node:fs';
import { join, sep } from 'node:path';
import { metadata } from 'threedog/metadata';
import { nativeProject } from './project.mjs';
import { pageAttached } from './devinfo.mjs';
import { esc, gameCodeFiles } from './lib/text.mjs';
import { installedCalls, read } from './gamemap/text.mjs';
import { gameRenderer, queryTokens, DOCS, docPath } from './how.mjs';
import { importTarget } from './how-browse.mjs';

/** Lines of a borrowed example printed by default; a task example from recipe 01 prints whole, it is written short */
const EXAMPLE_LINES = 10;

export const MODULES = Object.entries(metadata.modules);
// engine.has('particles') && engine.gfx.particles.emit is an optional use: the route works without that module (a mounted module is read as engine.gfx.<x> / engine.audio.<x>). An API page's route line opens with the name alone (`api/quests.md · quests.start(id)`):
// only there does the bare form count, because in example code `water.update()` can be any local variable
const nameRe = names => { const n = names.map(esc).join('|'); return new RegExp(`\\b(?:engine|e)\\.(?:(?:gfx|audio)\\.)?(?:${n})\\b|(?:^|· )(?:${n})\\.\\w`); };

const isOptional = (text, names) => names.some(n => new RegExp(`\\bhas\\(['"]${esc(n)}['"]\\)`).test(text));

/** Engine modules a route's text names, by the function that installs them or by engine.<name>: [module id] (one per install call: weather() builds two modules) */
export function routeModules(text) {
  const seen = new Set(), out = [];
  for (const [id, m] of MODULES) {
    if (seen.has(m.call)) continue;
    if (new RegExp(`\\b(?:${esc(m.call)})\\(`).test(text) || (!isOptional(text, [id, ...m.provides]) && nameRe([id, ...m.provides]).test(text))) { seen.add(m.call); out.push(id); }
  }
  return out;
}

/** npm packages an example imports, other than the engine and three.js that every game has */
const examplePackages = code => [...new Set([...code.matchAll(/^\s*import\s[^'"]*['"]([^'".][^'"]*)['"]/gm)].map(m => m[1])
  .map(s => s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0]))].filter(p => p !== 'three' && p !== 'threedog');

/** What the project at dir has: { calls: module functions its code installs, packages, hasManifest, renderer }, or null when dir is no game */
export function projectFacts(dir) {
  const native = nativeProject(dir);
  const renderer = native ? 'webgpu' : gameRenderer(dir);
  if (!renderer) return null;
  const code = gameCodeFiles(dir).filter(f => !f.includes(`${sep}content${sep}`)).map(read).join('\n'), pkg = join(dir, 'package.json');
  const hasManifest = existsSync(pkg);
  const json = hasManifest ? JSON.parse(readFileSync(pkg, 'utf8')) : {};
  return { renderer, native, hasManifest, calls: new Set(installedCalls(code)), packages: new Set(Object.keys({ ...json.dependencies, ...json.devDependencies })) };
}

/** The connected page's catalog: { ids: every installed id, hits: lines for this game's own modules a typed word names }; null with no page. Any failure means "no page" */
export async function liveFacts(dir, q) {
  if (!await pageAttached(dir)) return null;
  let timer;
  try {
    const { execute } = await import('./threedog/dispatch.mjs'), word = queryTokens(q).main.find(w => /^[a-z]/.test(w));
    const deadline = new Promise(done => { timer = setTimeout(done, 4000, null); });
    const catalog = args => Promise.race([execute(dir, 'catalog', args), deadline]);
    const all = await catalog([]);
    if (!all) return null;
    const found = word ? await catalog(['--find', word]) : null;
    return { ids: all?.ok && Array.isArray(all.data) ? new Set(all.data.map(m => m.id)) : null,
      hits: (found?.data?.rows ?? []).filter(m => !metadata.modules[m.id]).slice(0, 3).map(m => `${m.id} (${m.kind}${m.ops?.length ? ', ops: ' + m.ops.slice(0, 4).map(o => o.name ?? o).join(', ') : ''}) → threedog catalog ${m.id}`) };
  } catch { return null; } finally { clearTimeout(timer); }
}

/** Is a module in the project? The page's own list wins: it also sees what code builds at run time */
const has = (id, project, live) => live?.ids ? live.ids.has(id) : project.calls.has(metadata.modules[id].call);

/** Root npm package name for an import specifier ('@threedog/kits/open-world' -> '@threedog/kits', 'threedog' -> 'threedog') */
const rootPkgOf = spec => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);

/**
 * Build structured Observation records with explicit evidence provenance ('metadata' | 'manifest' | 'source-hint' | 'runtime').
 * value === null means unknown; false is only emitted for explicit negative evidence. Never infers APIs from headings.
 */
export function buildObservations(ids, project, live = null) {
  const out = [];
  for (const id of ids) {
    const m = metadata.modules[id];
    if (!m) continue;
    const target = importTarget(m);
    const pkgName = rootPkgOf(target.from);
    out.push({ id, source: 'metadata', field: 'factory', value: `${target.from}#${target.name}` });
    if (m.guards?.length) out.push({ id, source: 'metadata', field: 'guardCount', value: m.guards.length });
    out.push({ id, source: 'manifest', field: `package:${pkgName}`, value: project?.hasManifest ? project.packages.has(pkgName) : null });
    out.push({ id, source: 'source-hint', field: 'callPresent', value: project ? project.calls.has(m.call) : null });
    out.push({ id, source: 'runtime', field: 'mounted', value: live?.ids ? live.ids.has(id) : null });
  }
  return out;
}

/** The route against the project: { installed, absent, missing: [{ call, for }], packages, known, source } */
export function installState(ids, code, project, live = null) {
  const known = !!(project || live?.ids), on = id => known && has(id, project, live);
  const source = live?.ids ? 'runtime' : project ? 'source-hint' : 'unknown';
  const call = id => metadata.modules[id].call + '()';
  const missing = [];
  for (const id of ids) for (const cap of metadata.modules[id].requires) {
    const givers = MODULES.filter(([k, m]) => k === cap || m.provides.includes(cap)).map(([k]) => k);   // a name no module gives comes with the core
    if (!givers.length || givers.some(on) || givers.some(g => ids.includes(g))) continue;
    if (!missing.some(x => x.call === call(givers[0]))) missing.push({ call: call(givers[0]), for: call(id) });
  }
  return { known, source, ...(project?.native ? { native: true } : {}), installed: ids.filter(on).map(call), absent: ids.filter(id => !on(id)).map(call), missing,
    packages: examplePackages(code).filter(p => !project?.packages.has(p)) };
}

/** The Installed line and, when the project is known, the Missing line */
export function installLines(s) {
  if (s.native) return [`Native source calls: ${s.installed.join(', ') || 'none identified'}. The launcher can resolve packages outside the project manifest.`];
  if (!s.installed.length && !s.absent.length && !s.packages.length) return ['Installed: nothing to install, this is core engine or plain three.js.'];
  if (!s.known) return [`Installed: unknown, no game here (use -w <game>). The route takes ${[...s.absent, ...s.missing.map(m => m.call), ...s.packages].join(', ')}.`];
  const label = s.source === 'source-hint' ? 'Installed (static source hint)' : 'Installed';
  const out = [s.absent.length ? `${label}: ${s.installed.join(', ') || 'none of it'}. Not installed: ${s.absent.join(', ')}; add to engine.use(...) in main.js.` : `${label}: yes (${s.installed.join(', ') || 'no module needed'}).`];
  const lack = [...s.missing.map(m => `${m.call} (${m.for} requires it)`), ...s.packages.map(p => `npm package ${p}`)];
  out.push(lack.length ? `Missing dependency: ${lack.join(', ')}.` : 'Missing dependency: none.');
  return out;
}

export const fileOf = at => (at ?? '').replace(/[#:].*$/, '');
/**
 * The modules a recipe page declares for itself: its "Shortest" line and its "Modules needed" paragraph. Why the page and not the route's first paragraph: a section about
 * talking to a villager names `npc.talk`, not `engine.characters.npcs`, so the route alone said "nothing to install"; and a first paragraph can mention a module only to say it is
 * NOT part of the answer (20 §14 and `calendar({ hoursPerDay })`), which put calendar() on a picture route.
 */
export function pageModules(route) {
  const file = /^recipes\//.test(route.ref ?? '') ? join(DOCS, route.ref.replace(/\.md\b.*$/, '.md')) : '';
  if (!file || !existsSync(file)) return '';
  const lines = readFileSync(file, 'utf8').split(/\r?\n/), out = [];
  lines.forEach((l, i) => { if (/^> \*\*Shortest:|^Modules( needed)?:/.test(l)) for (let j = i; j < lines.length && lines[j].trim(); j++) out.push(lines[j]); });
  return out.join('\n');
}
/** May a route with no code of its own show this hit's? Only when it is the same thing: the same page, or a block using a module the route names. An example of another system under this route would read as how to do this one */
const sameRoute = (route, h) => !!route.at && fileOf(h.at) === fileOf(route.at) || routeModules(`${route.line} ${route.para}`).some(id => routeModules(h.blocks[0]).includes(id));

/** The example as printed. A task section prints whole (the game code, then the check to run); any other block is the section's first, cut short unless full */
export function exampleLines(route, hits, full) {
  if (route.plain) return { lines: [], code: [] };
  const from = route.blocks?.length ? route : hits.find(h => h.blocks?.length && !h.plain && sameRoute(route, h));
  if (!from) return { lines: [`Example: none in the docs for this route; read ${route.at || 'the row above'}.`], code: [] };
  const code = from.task ? from.blocks : from.blocks.slice(0, 1), indent = t => t.split('\n').map(l => '  ' + l);
  const cut = t => { const L = t.split('\n'); return full || from.task || L.length <= EXAMPLE_LINES ? t : [...L.slice(0, EXAMPLE_LINES), `… (${L.length - EXAMPLE_LINES} more lines)`].join('\n'); };
  const head = from.skeleton ? `Add to your game, reuse what is there (a test runs it, ${from.ref ?? from.at}):` : from.task ? `Example (complete; a test runs it, ${from.ref ?? from.at}):` : `Example (a piece; its setup is in ${from.ref ?? from.at}):`;
  return { code, lines: [head, ...code.flatMap((t, i) => [...(from.task && i === 1 ? ['Check it (threedog js --file <this block>):'] : []), ...indent(cut(t))])] };
}

const L1_SET = new Set(metadata.layers.L1);
const L3_SET = new Set(metadata.layers.L3);
const LAYER_LABEL = { L1: 'L1 Core', L2: 'L2 Primitive', L3: 'L3 Optional Preset' };
const L1_RECIPES = new Set(['02-time-events.md', '03-shared-ops.md', '05-flow.md', '28-dev-tools.md', '29-modules.md', '31-deploy.md']);
const L3_RECIPES = new Set(['09-npc-dialogue.md', '10-items-quests.md', '11-ui.md']);

/** Look up a module record by id or factory call name */
function moduleByName(name) {
  if (!name) return null;
  return metadata.modules[name] ?? MODULES.find(([, m]) => m.call === name)?.[1] ?? null;
}

/** Map an engine member or API page name to its layer from metadata.modules / metadata.layers */
function layerOfName(name) {
  if (!name) return null;
  const mod = moduleByName(name);
  if (mod?.layer) return LAYER_LABEL[mod.layer];
  if (name === 'openWorld' || L3_SET.has(name)) return LAYER_LABEL.L3;
  if (name === 'engine' || name === 'dev' || L1_SET.has(name)) return LAYER_LABEL.L1;
  return LAYER_LABEL.L2;
}

/** Resolve custom-alternative text for an L3 route from its primary module metadata, falling back to metadata.layers.customAlternative */
export function customAlternativeOf(route, ids, q = '') {
  const line = route.line ?? '', at = route.at ?? '';
  let primary = null;
  if (line.startsWith('AI.md · ')) {
    const after = line.split(' → ')[1] ?? '';
    const rowNames = [...after.matchAll(/(?:\bengine\.|,\s*\.)([\w]+)/g)].map(m => m[1]);
    const qLower = q.toLowerCase();
    primary = rowNames.find(n => moduleByName(n)?.layer === 'L3' && new RegExp(`\\b${esc(n.toLowerCase())}\\b`).test(qLower))
      ?? rowNames.find(n => ids.includes(n) && moduleByName(n)?.layer === 'L3')
      ?? rowNames[0] ?? null;
  }
  primary ??= /^api\/([\w-]+)\.md/.exec(at || line)?.[1]
    ?? /^module · (\w+)\(/.exec(line)?.[1]
    ?? ids.find(id => metadata.modules[id]?.layer === 'L3');
  const alt = moduleByName(primary)?.customAlternative ?? metadata.layers.customAlternative;
  return `Custom alternative: ${alt}`;
}

/**
 * Classify a route into L1 Core, L2 Primitive, or L3 Optional Preset from its own primary target
 * (never from whole-page pageModules side mentions, parenthetical notes, or example engine.use(...) calls).
 */
export function routeLayer(route) {
  if (route.plain) return 'L2 Primitive';
  const line = route.line ?? '', ref = route.ref ?? '', at = route.at ?? '';
  // 1. AI.md row: primary member is right after the first "→" (matches AI.md's own L1/L2/L3 tables)
  if (line.startsWith('AI.md · ')) {
    const m = / → engine\.([\w]+)/.exec(line);
    if (m) return m[1] === 'gfx' ? 'L2 Primitive' : layerOfName(m[1]);
  }
  // 2. API page entry (api/<name>.md)
  const api = /^api\/([\w-]+)\.md/.exec(at || line)?.[1];
  if (api) return layerOfName(api);
  // 3. CONVENTIONS.md "One task, which entry": inspect only the primary "First" column (before "; else")
  if (line.startsWith('CONVENTIONS.md') || at.startsWith('CONVENTIONS.md')) {
    const primary = (line.split(' → ')[1] ?? line).split('; else')[0];
    const eng = /\bengine\.([\w]+)/.exec(primary)?.[1];
    if (eng) return eng === 'gfx' ? 'L2 Primitive' : layerOfName(eng);
    if (/\bopenWorld\b/.test(primary)) return 'L3 Optional Preset';
    const rec = /\b(\d\d-[\w.-]+\.md)/.exec(primary)?.[1] ?? /\brecipes?\s+(\d\d)\b/.exec(primary)?.[1];
    if (rec && [...L1_RECIPES].some(f => f.startsWith(rec))) return 'L1 Core';
    if (rec && [...L3_RECIPES].some(f => f.startsWith(rec))) return 'L3 Optional Preset';
    return 'L2 Primitive';
  }
  // 4. COMMANDS.md (CLI/dev commands) and THREE.md (plain three.js / engine + three.js)
  if (line.startsWith('COMMANDS.md') || at.startsWith('COMMANDS.md')) return 'L1 Core';
  if (at.startsWith('THREE.md') || /^engine \+ three\.js/.test(line)) return 'L2 Primitive';
  // 5. Recipe route: classify by recipe file (and section only for the 3 multi-layer recipes 01, 04, 06)
  const file = /^recipes\/(\d\d-[\w.-]+\.md)/.exec(ref || at)?.[1];
  if (file) {
    if (L1_RECIPES.has(file)) return 'L1 Core';
    if (L3_RECIPES.has(file)) return 'L3 Optional Preset';
    // Strip the recipe filename so words in the filename (e.g. "save" in 04-content-save.md) never match section checks
    const frag = `${ref} ${at}`.replace(/recipes\/\d\d-[\w.-]+\.md/g, '').toLowerCase();
    if (file === '04-content-save.md') {
      if (/§(?:5|6|17|20|22|25)\b|save|persist|vars|score|leaderboard|continue|new-game|explain/.test(frag)) return 'L1 Core';
      if (/§(?:14|15|16|18|19|23|24)\b|scene|engine-add|plain-three/.test(frag)) return 'L2 Primitive';
      return 'L3 Optional Preset';
    }
    if (file === '06-control-input.md') {
      return /§(?:2|7)\b|input|key|bind|gamepad|fullscreen|touch|rebind/.test(frag) ? 'L1 Core' : 'L3 Optional Preset';
    }
    if (file === '01-start.md') {
      if (/§(?:1|5|6)\b|saved-game|input-action|after-a-delay|delay|test-in-node|init|start-here/.test(frag)) return 'L1 Core';
      if (/§(?:7|8|10)\b|pickup|talk|quest|hud|inventory|steer-the-hero|press-a-key-on-a-thing|custom-npc|openworld|walk/.test(frag)) return 'L3 Optional Preset';
      return 'L2 Primitive';
    }
    return 'L2 Primitive';
  }
  // 6. Metadata fallback ("module · <call>()")
  const mod = /^module · (\w+)\(/.exec(line)?.[1];
  if (mod) return layerOfName(mod);
  return 'L2 Primitive';
}

/** The next route: what the section says itself, else the first hit in another file */
export function nextRoute(route, hits) {
  if (route.nofit) return route.nofit;
  return hits.find(h => h !== route && fileOf(h.at) !== fileOf(route.at))?.line ?? `plain three.js and your own code: nothing here forbids them (${docPath('THREE.md')}).`;
}
