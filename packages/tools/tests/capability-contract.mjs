// Capability contract tests (Batch 10): full module/group/recipe inventory, real package factory imports,
// dual-module factory merging, full vegetation option card & single-source conditional option guard counterexamples.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { metadata } from 'threedog/metadata';
import { ENGINE } from '../paths.mjs';
import { capabilityCards, cardText, importTarget } from '../how-browse.mjs';
import { normalizeEntry, validateEntries, validateOptionGuards, formatGuard } from '../capability-contract.mjs';
import { card } from '../how-answer.mjs';

export const name = 'capability contract: all modules/groups/recipes normalize cleanly, factories resolve, option guards reject invalid graphs';

export async function run({ check }) {
  const docs = join(ENGINE, 'docs');
  const cards = capabilityCards(docs, metadata);
  const entries = cards.map(c => c.entry);

  // 01: Full module table — every module normalizes, all unique factories resolve from their declared public package,
  // and multi-module factories (terrain, vegetation, weather) merge into one install with distinct mounts.
  const modEntries = entries.filter(e => e.kind === 'module');
  const groupEntries = entries.filter(e => e.kind === 'group');
  const recipeEntries = entries.filter(e => e.kind === 'recipe');
  check('counts cover all modules, groups, and recipes', modEntries.length === Object.keys(metadata.modules).length && groupEntries.length >= 26 && recipeEntries.length >= 31, JSON.stringify({ modules: modEntries.length, groups: groupEntries.length, recipes: recipeEntries.length }));

  const v = validateEntries(entries, metadata);
  check('validateEntries passes on full real table', v.ok, v.errors.join(' | '));

  const entry = entries.find(e => e.id === 'vegetation');
  for (const change of [{ guards: [] }, { mount: 'gfx.wrong' }, { factory: { ...entry.factory, from: 'wrong' } },
    { factory: { ...entry.factory, name: 'wrong' } }]) {
    const field = Object.keys(change)[0];
    const bad = validateEntries([{ ...entry, ...change }], metadata);
    check('reject altered ' + JSON.stringify(change), !bad.ok && bad.errors.some(s => s.includes(field + ' does not match metadata')), bad.errors.join(' | '));
  }

  // Verify every declared factory is really importable from its public package export (no internal metadata paths).
  const loadedPkgs = new Map();
  const importProblems = [];
  for (const [fKey, f] of v.factories) {
    if (!loadedPkgs.has(f.from)) {
      try { loadedPkgs.set(f.from, await import(f.from)); }
      catch (err) { loadedPkgs.set(f.from, null); importProblems.push(`${fKey}: failed to import '${f.from}' (${err.message})`); continue; }
    }
    const pkg = loadedPkgs.get(f.from);
    if (pkg && typeof pkg[f.name] !== 'function') importProblems.push(`${fKey}: export '${f.name}' is ${typeof pkg[f.name]} in '${f.from}'`);
  }
  check('all unique module factories are real importable functions from their public packages', !importProblems.length, importProblems.join(' | '));

  const dualFactories = [...v.factories.values()].filter(f => f.modules.length > 1).map(f => f.name).sort();
  check('dual-module factories merge once with distinct mounts (terrain, vegetation, weather)', dualFactories.join(',') === 'terrain,vegetation,weather', dualFactories.join(','));
  check('unique factories count equals modules minus dual companion count', v.factories.size === modEntries.length - dualFactories.length, `factories=${v.factories.size}, modules=${modEntries.length}`);

  // 02: Groups and recipes never pretend to be factories or declare bogus requires.
  check('groups and recipes have factory=null and no bogus requires', groupEntries.every(e => e.factory === null && !e.requires.length) && recipeEntries.every(e => e.factory === null && !e.requires.length));

  // 03: Full vegetation card includes all 5 keys including seed, matches real defaults without fake default for area.
  const vegCard = cards.find(c => c.id === 'vegetation');
  const expectedVegKeys = ['chunkSize', 'viewDistance', 'density', 'area', 'seed'];
  check('vegetation entry carries all 5 optionKeys including seed', JSON.stringify(vegCard?.entry?.optionKeys) === JSON.stringify(expectedVegKeys), JSON.stringify(vegCard?.entry?.optionKeys));
  check('vegetation metadata params match real GROUND_DEFAULTS and omit fake default for area',
    metadata.modules.vegetation.params.chunkSize.default === 32
    && metadata.modules.vegetation.params.viewDistance.default === 85
    && metadata.modules.vegetation.params.density.default === 1
    && metadata.modules.vegetation.params.seed.default === 1
    && !('default' in metadata.modules.vegetation.params.area),
    JSON.stringify(metadata.modules.vegetation.params));
  check('vegetation metadata carries single-source option guard from vegetation/options.js',
    Array.isArray(metadata.modules.vegetation.guards)
    && metadata.modules.vegetation.guards.length === 1
    && metadata.modules.vegetation.guards[0].whenMounted === 'terrain'
    && metadata.modules.vegetation.guards[0].code === 'vegetation-option',
    JSON.stringify(metadata.modules.vegetation.guards));

  const vegDefault = cardText(vegCard);
  const vegFull = cardText(vegCard, { full: true });
  check('default vegetation card shows (+1 more) and Limits constraint', vegDefault.includes('(+1 more)') && vegDefault.includes('Limits: ') && vegDefault.includes('terrain({ viewDistance })'), vegDefault);
  check('full vegetation card lists seed, defaults, type confidence, and provenance', vegFull.includes('- seed:') && vegFull.includes('default 1') && vegFull.includes('default 85') && !vegFull.includes('- area: any (keys-only), default'), vegFull);

  // 04 & 05: Runtime vegetation guard behavior (with terrain vs standalone) via real vegetation/options.js.
  const { vegetationGuard, assertVegetationOptions } = await import(pathToFileURL(join(ENGINE, 'modules/vegetation/options.js')).href);
  let thrown = null;
  try { assertVegetationOptions({ chunkSize: 16, viewDistance: 120 }, true); } catch (e) { thrown = e; }
  check('assertVegetationOptions throws vegetation-option with key order preserved when terrain is mounted',
    thrown?.code === 'vegetation-option' && thrown.message.includes('vegetation({ chunkSize, viewDistance })'),
    thrown?.message);
  let okEmpty = true, okStandalone = true, okDensityWithTerrain = true;
  try { assertVegetationOptions({}, true); assertVegetationOptions(undefined, true); } catch { okEmpty = false; }
  try { assertVegetationOptions({ density: 1.5 }, true); } catch { okDensityWithTerrain = false; }
  try { assertVegetationOptions({ density: 0, viewDistance: 0, area: null, seed: 7 }, false); } catch { okStandalone = false; }
  check('assertVegetationOptions allows empty/density opts with terrain and standalone opts without terrain', okEmpty && okDensityWithTerrain && okStandalone);
  // Explicitly test 0, false, null values on rejected keys when terrain IS mounted.
  const falsyVals = [['chunkSize', 0], ['viewDistance', 0], ['area', null], ['seed', 0]];
  const falsyRejected = falsyVals.every(([k, val]) => {
    try { assertVegetationOptions({ [k]: val }, true); return false; } catch (e) { return e?.code === 'vegetation-option'; }
  });
  check('assertVegetationOptions rejects 0 and null on standalone-only keys when terrain is mounted', falsyRejected);
  check('formatGuard produces readable redirect guidance', formatGuard(vegetationGuard, 'vegetation', metadata.modules).includes('terrain({ viewDistance })'));

  // Verify factory-level guard aggregation in validateEntries.
  const vegFactory = v.factories.get('@threedog/kits/open-world#vegetation');
  check('validateEntries aggregates option guards onto multi-module factory record', vegFactory?.guards?.length === 1 && vegFactory.guards[0].owner === 'vegetation', JSON.stringify(vegFactory?.guards));

  // Counterexamples for validateOptionGuards and validateEntries.
  const badOwner = validateOptionGuards({
    ...metadata.modules,
    vegetation: { ...metadata.modules.vegetation, guards: [{ whenMounted: 'ghostMod', reject: '*', redirect: {}, code: 'x' }] },
  });
  check('counterexample: nonexistent guard whenMounted owner is rejected', badOwner.some(m => m.includes('ghostMod')), badOwner.join(' | '));

  const badTargetKey = validateOptionGuards({
    ...metadata.modules,
    vegetation: { ...metadata.modules.vegetation, guards: [{ whenMounted: 'terrain', reject: '*', redirect: { density: { module: 'terrain', key: 'notAKey' } }, code: 'x' }] },
  });
  check('counterexample: nonexistent redirect target key is rejected', badTargetKey.some(m => m.includes('notAKey')), badTargetKey.join(' | '));

  const badCycle = validateOptionGuards({
    a: { call: 'a', params: { k: { type: 'number' } }, guards: [{ whenMounted: 'b', reject: ['k'], redirect: { k: { module: 'b', key: 'k' } }, code: 'c1' }] },
    b: { call: 'b', params: { k: { type: 'number' } }, guards: [{ whenMounted: 'a', reject: ['k'], redirect: { k: { module: 'a', key: 'k' } }, code: 'c2' }] },
  });
  check('counterexample: redirect cycle across guards is rejected', badCycle.some(m => m.includes('cycle')), badCycle.join(' | '));

  const badDup = validateOptionGuards({
    ...metadata.modules,
    vegetation: { ...metadata.modules.vegetation, guards: [vegetationGuard, vegetationGuard] },
  });
  check('counterexample: duplicate guard for same whenMounted is rejected', badDup.some(m => m.includes('duplicate guard')), badDup.join(' | '));

  const badDrawDup = validateOptionGuards({
    ...metadata.modules,
    vegetationDraw: { ...metadata.modules.vegetationDraw, guards: [vegetationGuard] },
  });
  check('counterexample: companion draw module duplicating multi-module factory guard is rejected',
    badDrawDup.some(m => m.includes('companion draw module')) && badDrawDup.some(m => m.includes('duplicate factory guard')),
    badDrawDup.join(' | '));

  const badRejectDupAndRedirect = validateOptionGuards({
    ...metadata.modules,
    vegetation: {
      ...metadata.modules.vegetation,
      guards: [{
        whenMounted: 'terrain',
        reject: ['density', 'density'],
        redirect: { viewDistance: { module: 'terrain', key: 'viewDistance' } },
        code: 'vegetation-option',
      }],
    },
  });
  check('counterexample: duplicate reject key and redirect source missing from reject[] are rejected',
    badRejectDupAndRedirect.some(m => m.includes('duplicate reject key')) && badRejectDupAndRedirect.some(m => m.includes('must also be listed in reject')),
    badRejectDupAndRedirect.join(' | '));

  const badGroupFactory = validateEntries([{ ...normalizeEntry(cards.find(c => c.kind === 'group'), metadata), factory: { from: 'threedog', name: 'time' } }], metadata);
  check('counterexample: group coerced into factory is rejected', !badGroupFactory.ok && badGroupFactory.errors.some(e => e.includes('factory: null')), badGroupFactory.errors.join(' | '));

  // Verify importTarget never exposes threedog/metadata and card() exposes entry.
  check('importTarget maps core and kit factories cleanly', importTarget(metadata.modules.world).from === 'threedog' && importTarget(metadata.modules.vegetation).from === '@threedog/kits/open-world');
  const vegRes = await card(ENGINE, 'vegetation');
  check('how card(vegetation) includes normalized entry and full optionKeys', vegRes.ok && vegRes.data?.entry?.id === 'vegetation' && vegRes.data.entry.optionKeys.includes('seed'));

  // 04: Settings graphics omit row type stays in sync with runtime GRAPHICS_ROWS.
  const storedSrc = readFileSync(join(ENGINE, 'modules/settings/stored.js'), 'utf8');
  const gameplayDts = readFileSync(join(ENGINE, 'types/gameplay.d.ts'), 'utf8');
  const runtimeRows = [...(storedSrc.match(/const GRAPHICS_ROWS\s*=\s*\[([^\]]+)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(m => m[1]);
  const omitTypeBlock = gameplayDts.match(/export type SettingsGraphicsOmitRow\s*=([^;]+);/)?.[1] ?? '';
  const dtsRows = [...omitTypeBlock.matchAll(/'([^']+)'/g)].map(m => m[1]);
  check('SettingsGraphicsOmitRow matches runtime GRAPHICS_ROWS + gfx.* + post.*.enabled template literals',
    runtimeRows.length > 0 && runtimeRows.length === dtsRows.length && runtimeRows.every(r => dtsRows.includes(r)) && omitTypeBlock.includes('`gfx.${string}`') && omitTypeBlock.includes('`post.${string}.enabled`'),
    JSON.stringify({ runtimeRows, dtsRows }));
}
