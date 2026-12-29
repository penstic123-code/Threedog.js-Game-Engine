// The metadata cannot be bypassed: every tool reads the one generated file, and none keeps or re-derives its own copy. Why a test as well as `metadata --check`:
// the check only says the file is fresh; a new hand list beside it would stay green there. Real files, real engine, in Node.
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { metadata, sectionHomes, sectionDocs } from 'threedog/metadata';
import { ENGINE, TOOLS, ROOT } from '../paths.mjs';
import { catalogCommand } from '../threedog/catalog.mjs';
import { metadataHits } from '../how.mjs';
import { walk } from '../lib/text.mjs';
import { problems as skipProblems } from '../rules/R57-skip-kind.mjs';
import { typeTools, typeGaps } from '../rules/R06-options-sync.mjs';

export const name = 'metadata: one generated source, no tool keeps its own list; catalog, how, editor and loader answer from it';
const read = f => readFileSync(f, 'utf8');

export async function run({ check }) {
  // freshness, by the generator itself
  const gen = spawnSync(process.execPath, [join(TOOLS, 'metadata.mjs'), '--check'], { cwd: ROOT, encoding: 'utf8' });
  check('the generated file matches the code', gen.status === 0, gen.stdout.slice(0, 200));

  // the facts come from the definitions: a section's home is its owner's factory, and every section has one
  check('every section has a home', Object.keys(metadata.sections).every(s => sectionHomes[s]));
  check('the home names the owner and what it needs', sectionHomes.pickups === 'pickups() after world(), @gameplay' && sectionHomes.quests === 'quests()', JSON.stringify(sectionHomes));
  check('contracts carry their api', metadata.contracts.inventory.api.includes('of'), JSON.stringify(metadata.contracts.inventory).slice(0, 120));
  check('params carry the page sentence', !!metadata.modules.rigid.params && Object.values(metadata.modules.rigid.params).every(p => p.desc));
  check('a field table carries the panel words', metadata.fields.props.rot.label === 'Facing' && metadata.fields.props.static.rare === true);
  check('live sections are declared by their owners', metadata.sections.props.live && metadata.sections.pickups.live && !metadata.sections.quests.live);

  // no parallel copy comes back: api page parsing lives in the generator alone, the loader and the editor name no list
  const tools = walk(TOOLS, { exts: /\.m?js$/, skip: ['tests', 'templates', 'apidoc'], unscoped: true }).filter(f => !/[\\/](metadata|apidoc)\.mjs$/.test(f));
  check('only the generator reads the api page sections', !tools.some(f => /Methods and properties|\^- Options/.test(read(f))), tools.filter(f => /Methods and properties|\^- Options/.test(read(f))).join(', '));
  check('the content rules keep no section table', !/\bhomes:|SECTION_HOMES|CONTENT_FILES/.test(read(join(ENGINE, 'modules/content/rules.js'))));
  check('every section says what it holds, in its owner', Object.keys(sectionDocs).join() === Object.keys(metadata.sections).join() && Object.values(sectionDocs).every(Boolean));
  const { kindProblems } = await import(pathToFileURL(join(ENGINE, 'modules/content/rules.js')).href);
  check('a game kind may not take a section name', kindProblems({ kinds: { actions: {} } }).length === 1 && kindProblems({ kinds: { startItems: {} } }).length === 1);
  const codemap = read(join(TOOLS, 'codemap.mjs'));
  check('the code map reads modules and actions from here, not from source text', codemap.includes("from 'threedog/metadata'") && !/name: '\(|input\\\.action/.test(codemap));
  check('a module with no key of its own is found by what it declares', ['interact', 'inventory', 'quests', 'photo'].every(a => metadata.actions.some(x => x.action === a && !x.optional))
    && metadata.actions.find(a => a.action === 'cancel')?.hasKey === true);

  // the hand-written types cannot fall behind: an option or contract name metadata lists and the d.ts lacks is an error (rule R6 part F)
  const T = typeTools(), hud = { call: 'hud', file: metadata.modules.hud.file };
  const gaps = typeGaps(T, { modules: { hud: { ...hud, params: { noSuchOption: {} } } }, contracts: { colliders: { api: ['noSuchCall', 'add'], file: 'x' } } });
  check('an option or api missing from the types is reported', gaps.length === 2 && gaps[0].msg.includes('noSuchOption') && gaps[1].msg.includes('noSuchCall') && !gaps[1].msg.includes('addBox'), JSON.stringify(gaps));
  check('every factory with options is matched, thin ones through their own name', !typeGaps(T, metadata).length, JSON.stringify(typeGaps(T, metadata)).slice(0, 300));
  check('a contract name marked @internal stays out of the types', metadata.contracts.colliders.internal.includes('resolve') && !metadata.contracts.colliders.internal.includes('addBox'));
  const editor = read(join(TOOLS, 'editor/design.js'));
  check('the editor keeps no field or section list', !/\bLABELS\b|\bRARE\b|\bLIVE\b/.test(editor) && editor.includes("from 'threedog/metadata'"));

  // one way to ask why: the tools go through engine.explain, and no second command or stale spelling stays
  const page = read(join(TOOLS, 'threedog/pageFns.mjs')), table = read(join(TOOLS, 'threedog/command-table.mjs'));
  check('no command beside explain answers about one id', !/\bthing: \(a, e\)/.test(page) && !/^  thing: '/m.test(table) && !/\.explain\(\)/.test(page));
  check('explain names only keys it answers', !/explain picture/.test(table) && /explain value/.test(table));

  // one public route per job: rigid holds the tilted solids behind engine.colliders, not a second door to them; module state is asked through explain
  const pub = read(join(ROOT, 'docs/api-surface.txt'));
  check('names that had two routes keep one', !/\| rigid\.(addSolid|overlap|sweep) \||\| assets\.lease \||\| moduleStates \||module APIs \| compositeGround\.parts/.test(pub) && /colliders\.sweep/.test(pub));

  // a removed call says what to do: it names the fix
  const { hintFor } = await import(pathToFileURL(join(ENGINE, 'core/base/errorHints.js')).href);
  check('a removed call answers with its fix', hintFor('e.preventDefault is not a function')?.id === 'fall-prevent' && hintFor('t.explain is not a function')?.id === 'thing-explain');

  // the readers answer from it
  const r = catalogCommand({ data: { id: 'rigid', kind: 'module', params: { terrainRing: { type: 'any' } }, ops: [], saves: [], queries: { describe: null, extra: [], api: ['step', 'internalThing'] } }, ids: [], ops: [] }, 'rigid', {}, ROOT);
  check('catalog takes the option sentence from the metadata', r.data.params.terrainRing.desc === metadata.modules.rigid.params.terrainRing.desc, r.text.slice(0, 200));
  check('catalog keeps internals off the api list', !r.data.queries.api.includes('internalThing'));
  check('how finds a module by name with no page', metadataHits('quests').some(l => l.includes('quests()')), metadataHits('quests').join('|'));
  check('how finds a module by its option', metadataHits('fallbackFloor').some(l => l.includes('rigid()')), metadataHits('fallbackFloor').join('|'));

  // skip kinds: every module answers, a missing or hookless kind is refused, a bad word stops engine.use, catalog prints it
  check('every module declares a skip kind', !skipProblems(metadata.modules).length, JSON.stringify(skipProblems(metadata.modules)).slice(0, 200));
  check('a module with no kind is reported', skipProblems({ a: { file: 'a.js', time: { hooks: [] } } }).length === 1);
  check('approx without a skip hook is reported', skipProblems({ a: { file: 'a.js', time: { kind: 'approx', hooks: ['fixed'] } } }).length === 1);
  const { checkType } = await import(pathToFileURL(join(ENGINE, 'core/engine/moduleTypes.js')).href);
  let refused = ''; try { checkType({ name: 'a', skipKind: 'fast' }); } catch (e) { refused = e.message; }
  check('engine.use refuses an unknown kind', refused.includes('skipKind'), refused);
  const w = catalogCommand({ data: { id: 'weather', kind: 'module', time: { hooks: ['skip'], step: 'fixed', skip: true, kind: metadata.modules.weather.time.kind }, optional: [], ops: [], saves: [], queries: { describe: null, extra: [], api: [] } }, ids: [], ops: [] }, 'weather', {}, ROOT);
  check('catalog prints the kind', w.text.includes('skip kind step'), w.text.slice(0, 200));

  // A3 (F-018): save-part attribution stays inside each module's own directory and never bleeds into companion picture modules
  check('F-018: photo owns no save parts (never attributes core cameras save)',
    !metadata.modules.photo.saves.includes('cameras') && metadata.modules.photo.saves.length === 0,
    JSON.stringify(metadata.modules.photo.saves));
  check('F-018: weather owns only the weather save part (never core time)',
    JSON.stringify(metadata.modules.weather.saves) === '["weather"]',
    JSON.stringify(metadata.modules.weather.saves));
  check('F-018: companion picture modules (terrainDraw, weatherDraw, vegetationDraw) own no save parts',
    metadata.modules.terrainDraw.saves.length === 0 && metadata.modules.weatherDraw.saves.length === 0 && metadata.modules.vegetationDraw.saves.length === 0,
    JSON.stringify({ terrainDraw: metadata.modules.terrainDraw.saves, weatherDraw: metadata.modules.weatherDraw.saves, vegetationDraw: metadata.modules.vegetationDraw.saves }));
  check('inventory and all 13 genuine save-owning modules (including 2-hop terrain) keep their exact save parts',
    JSON.stringify(metadata.modules.inventory.saves) === '["inventory","containers"]'
    && ['calendar', 'content', 'grids', 'level', 'music', 'quests', 'rigid', 'swarm', 'terrain', 'vegetation', 'weather', 'world'].every(id => JSON.stringify(metadata.modules[id].saves) === JSON.stringify([id])),
    JSON.stringify(Object.fromEntries(Object.entries(metadata.modules).filter(([, m]) => m.saves.length).map(([k, m]) => [k, m.saves]))));
  const sourceSaves = new Set(walk(join(ENGINE, 'modules'), { exts: /\.js$/, unscoped: true }).flatMap(f =>
    read(f).split(/\r?\n/).filter(l => !/^\s*(\/\/|\*|\/\*)/.test(l)).flatMap(l => [...l.matchAll(/\.saves\??\.(?:define|register)\(['"]([\w-]+)['"]/g)].map(m => m[1]))));
  const metaSaves = new Set(Object.values(metadata.modules).flatMap(m => m.saves));
  check('metadata module saves match all module source saves.define/register calls (0 false positives, 0 false negatives)',
    JSON.stringify([...metaSaves].sort()) === JSON.stringify([...sourceSaves].sort()),
    JSON.stringify({ falsePos: [...metaSaves].filter(s => !sourceSaves.has(s)), falseNeg: [...sourceSaves].filter(s => !metaSaves.has(s)) }));

  // A3 single source of truth: module layers, hint layers, and customAlternative live in metadata alone
  const VALID_LAYERS = new Set(['L1', 'L2', 'L3']);
  const VALID_HINT_LAYERS = new Set(['core-invariant', 'optional-preset']);
  const mods = Object.values(metadata.modules);
  check('every module carries a valid layer (L1 | L2 | L3) and L3 modules carry customAlternative',
    Array.isArray(metadata.layers?.L1) && Array.isArray(metadata.layers?.L3) && typeof metadata.layers?.customAlternative === 'string' && metadata.layers.customAlternative.length > 0
    && mods.length === 39 && mods.every(m => VALID_LAYERS.has(m.layer)) && mods.filter(m => m.layer === 'L3').every(m => typeof m.customAlternative === 'string' && m.customAlternative.length > 0),
    JSON.stringify({ hasLayers: !!metadata.layers, badMods: Object.entries(metadata.modules).filter(([, m]) => !VALID_LAYERS.has(m.layer)).map(([k]) => k).slice(0, 5) }));
  const hintEntries = Object.entries(metadata.hints);
  const optHints = hintEntries.filter(([, h]) => h.layer === 'optional-preset').map(([k]) => k).sort();
  check('every hint carries a valid layer (core-invariant | optional-preset) matching the optional presets and add-ons',
    hintEntries.length > 0 && hintEntries.every(([, h]) => VALID_HINT_LAYERS.has(h.layer))
    && JSON.stringify(optHints) === JSON.stringify(['dialogue', 'floraTree', 'follow', 'hud', 'impostor', 'inventory', 'meshloop', 'plants', 'post', 'quests', 'reach', 'settings', 'shaderNoise', 'synthSfx', 'tween']),
    JSON.stringify({ optHints, missingLayer: hintEntries.filter(([, h]) => !VALID_HINT_LAYERS.has(h.layer)).map(([k]) => k).slice(0, 5) }));
  const tablesSrc = read(join(TOOLS, 'apidoc/tables.mjs'));
  const remindSrc = read(join(TOOLS, 'lib/remind.mjs'));
  const howProjectSrc = read(join(TOOLS, 'how-project.mjs'));
  const howSources = howProjectSrc + '\n' + read(join(TOOLS, 'how-answer.mjs'));
  check('apidoc/tables.mjs derives L1_NAMES and L3_NAMES from threedog/metadata with no hardcoded lists',
    tablesSrc.includes("from 'threedog/metadata'") && tablesSrc.includes('metadata.layers.L1') && tablesSrc.includes('metadata.layers.L3')
    && !/'inventory'/.test(tablesSrc) && !/'quests'/.test(tablesSrc) && !/'dialogue'/.test(tablesSrc));
  check('lib/remind.mjs derives OPTIONAL_PRESETS from threedog/metadata with no hardcoded list',
    remindSrc.includes("from 'threedog/metadata'") && remindSrc.includes('metadata.hints')
    && !/'inventory'/.test(remindSrc) && !/'quests'/.test(remindSrc) && !/'dialogue'/.test(remindSrc));
  check('how-project.mjs reads module layers and customAlternative from threedog/metadata',
    howProjectSrc.includes("from 'threedog/metadata'") && howProjectSrc.includes('metadata.layers.customAlternative')
    && !/from '\.\/apidoc\/tables\.mjs'/.test(howSources) && !/const CUSTOM_ALT\s*=/.test(howSources));
  const { routeLayer, customAlternativeOf } = await import('../how-project.mjs');
  check('how follows the registered layer for every module and falls back to the shared alternative',
    Object.entries(metadata.modules).every(([id, mod]) => {
      const route = { at: `api/${id}.md` };
      return routeLayer(route).startsWith(mod.layer + ' ')
        && customAlternativeOf(route, [id]) === 'Custom alternative: ' + (mod.customAlternative ?? metadata.layers.customAlternative);
    }) && customAlternativeOf({}, []) === 'Custom alternative: ' + metadata.layers.customAlternative);
}
