// Vegetation module factory: engine.use(vegetation(...)) installs two modules. 'vegetation' (data: species, placement, tree collision,
// felled trees; Vegetation.js) and 'vegetationDraw' (instanced meshes, wind, fade, LOD; draw.js, slot 'vegetation-draw').
// Why two: collision, paths and felling read only the data, so engine.use(myPlants, { replaces: 'vegetation-draw' }) swaps every pixel
// of the plants and keeps all of play.
import { vegetationModel } from '../../core/assets/namedModel.js';
import { reportError } from '../../core/base/errors.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { ringsFor } from '../../core/stream/chunkStream.js';
import { Vegetation } from './Vegetation.js';
import { VegetationDraw } from './draw.js';
import { GROUND_DEFAULTS } from './groundChunks.js';
import { codedError } from '../../core/base/errorHints.js';
import { vegetationGuard } from './options.js';

const OPTS = ['chunkSize', 'viewDistance', 'density', 'area', 'seed'];
const VEG_PARAMS = keysSchema(OPTS, GROUND_DEFAULTS);   // defaults of the own-chunks mode (without terrain)
export const optionGuardsByModule = { vegetation: [vegetationGuard] };
/**
 * The vegetation section of content data: model names resolve through vegetationModel, the same resolver vegetation.define uses for a name. All kinds register at
 * the same moment once all models are ready, since each registration rebuilds terrain chunks. One model that fails does not stop the others.
 * The models are made in commit, not prepare: nothing stands on vegetation, so the rest of a pack does not wait for them
 */
const VEGETATION_CONTENT = {
  desc: 'vegetation (name -> model, growth rule)',
  // taken back while its models were still generating. On what this load prepared, not on the table: the same table loaded again is a new load
  prepare: table => ({ table, undone: false }),
  undo: load => () => { load.undone = true; },
  commit: (load, { engine: e }) => Promise.all(Object.entries(load.table).map(([name, { model: m, lod, ...rest }]) =>
    Promise.all([vegetationModel(e, m), lod && vegetationModel(e, lod)])
      .then(([main, low]) => [name, { ...rest, ...main, ...(low && { lodGeometry: low.model ?? low.geometry }) }])
      .catch(err => { reportError(e, err, `content vegetation ${name}: model generation`, { soft: true }); return null; })))
    .then(list => { if (!load.undone) for (const v of list) if (v) e.vegetation.define(v[0], v[1]); }),
};

/**
 * Vegetation module. Provides engine.vegetation.define(name, {...}) once installed.
 * With terrain() installed first it grows on the terrain chunks and takes no options (density and view distance are terrain options).
 * Without terrain it grows on its own chunks over whatever provides the ground: a level model (engine.level), a code-built ground
 * (engine.ground.set), or the flat default. Rules read engine.ground.height / slope / groundType, so a level's named surfaces are picked with
 * rule.biomes (a level's ground type is the mesh's groundType property or its material name).
 * Where a species grows is one define() call with up to three parts: rule (random scatter), positions (the game's own spots, instead of the
 * scatter) and densityMap (thins either by a function or a gray image). A game that wants full control still builds its own InstancedMesh.
 * @param {{ chunkSize?: number, viewDistance?: number, density?: number, area?: { min: number[], max: number[] }, seed?: number }} [opts]
 *   only without terrain: chunkSize meters (default 32), viewDistance meters drawn around each stream source (default 85), density multiplier (default 1),
 * area { min: [x, z], max: [x, z] } where it may grow (default: a level's walkable bounds when a level provides the ground, else anywhere), seed placement seed
 * (default 1)
 * @example
 * engine.use(level({ url: '/levels/town.glb' }), vegetation({ area: { min: [-80, -80], max: [80, 80] } }));
 * engine.vegetation.define('grass', { geometry, nearOnly: true, rule: { perChunk: 400, biomes: { lawn: 1 } } });   // only on 'lawn' surfaces
 * engine.vegetation.define('lamp-shrub', { geometry, positions: [[4, -2], [8, -2, 1.2, 0]] });              // exactly where the level designer put them
 * engine.vegetation.define('weed', { geometry, rule: { perChunk: 300 }, densityMap: (x, z) => zoning.wild(x, z) });   // 0..1 per spot, game data
 */
export function vegetation(opts = {}) {
  const params = readParams('vegetation', VEG_PARAMS, opts);
  ringsFor(params.viewDistance, params.chunkSize);
  let v = null, own = null, drawPart = null;
  const data = { content: { vegetation: VEGETATION_CONTENT }, name: 'vegetation', requires: ['@streaming'], skipKind: 'approx', type: 'world', provides: ['vegetation'], label: 'Vegetation', params: VEG_PARAMS, options: opts, stage: 'ground', after: ['terrain', 'level'], optional: ['terrain', 'level', 'settings'],
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.vegetation': '植被' }, en: { 'module.vegetation': 'vegetation' } });
      v = new Vegetation(e, opts, ctx);
      ctx.track(e.mod.get('shadows.enabled').watch(() => v.host.refreshLevels()));   // whichever chunks it grows on: each level pass rereads the shadow switch
      if (v.host !== e.terrain) {
        own = v.host;
        ctx.ground.addColliders((x, z, range, fn) => own.forEachCollider(x, z, range, fn));   // collision and path planning see the trees
        ctx.stream.addReadyCheck('vegetation', s => own.readyAt(s));
      }
      return v;
    },
    // terrain installed after vegetation would leave two chunk tables: say where to put it
    // a wrong install order is a setup error, not something to play on with; a densityMap image that fails to load would start on bare ground
    critical: true,
    async init(e) {
      if (own && e.terrain) throw codedError('module-requires', 'vegetation() was installed before terrain(): put terrain() first, vegetation then grows on its chunks');
      // over a level or a code-built ground these chunks are the only ones: their rows are this module's to offer (on terrain, the terrain's)
      if (own) {   // the graphics tab draws them
        e.settings?.define('viewDistance', own.viewDistance, { menu: false, apply: n => { if (own.viewDistance !== n) own.viewDistance = n; } });
        e.settings?.define('density', own.density, { menu: false, apply: n => { if (own.density !== n) own.density = n; } });
      }
      await v.whenLoaded();   // densityMap.url images of species added before start
    },
    frame(dt, e) { own?.update(e.stream.sources(), e.camera); },
    fixed(dt) { v.tick(dt); }, skip(dt, e, done) { if (done) v.tick(1); },
    describe(e, ctx) { if (own) ctx.out.perf.vegetation = { loaded: own.stats.loaded, visible: own.stats.visible, queued: own.stats.queued }; },
    dispose(e) { own?.dispose(); v?.detach(); } };
  const lookModule = {
    // the same vegetation({...}) call (its options are the data part's; the draw part reads the species' define() options)
    name: 'vegetationDraw', skipKind: 'none', type: 'picture', mount: 'gfx.vegetation', label: 'Vegetation drawing', params: VEG_PARAMS, options: opts, requires: ['vegetation'], provides: ['vegetation-draw'], stage: 'effects',
    install(e) { e.i18n.set({ 'zh-CN': { 'module.vegetationDraw': '植被外观' }, en: { 'module.vegetationDraw': 'vegetation drawing' } }); drawPart = new VegetationDraw(e, e.vegetation); return drawPart; },
    frame() { drawPart.updateFade(); drawPart.updateLod(); drawPart.updateCards(); },
    describe() { return { chunks: drawPart?.meshes.size ?? 0 }; },
    dispose() { drawPart?.dispose(); drawPart = null; },
  };
  return [data, lookModule];
}

// Why two hints although plants of a game's own can be right (a round planet: vegetation needs a height ground with Y up): the hint points to the parts
// that still apply there (recipe 17 "Parts you can use alone"), and hint-off(plants / impostor) says "on purpose". Both need a second signal near the
// line (a plant word, a render target), so a crowd of InstancedMesh boxes or a sprite label stays quiet.
export const handRolled = [
  { kind: 'plants', docRef: 'recipes/17-terrain-plants.md §"Parts you can use alone"', seen: 'plants scattered as an InstancedMesh of its own', use: 'engine.vegetation.define(name, { model, rule }): chunks, LOD, impostor cards, wind, felling and saves; on ground that is no height field keep yours and reuse its parts', quiet: /\bvegetation\.define\b|\bvegetation\(\s*[{)]/, code: /\bnew\s+(?:THREE\.)?InstancedMesh\s*\(/, near: [{ re: /(?<!s)tree|grass|bush|shrub|foliage|vegetation|flora|forest|fern|flower|leaves|leaf|trunk|canopy|conifer|broadleaf|sapling|\bplants?\b|\b(?:pine|oak|birch|palm)s?\b/i, lines: 12, on: 'raw' }] },
  { kind: 'impostor', docRef: 'recipes/17-terrain-plants.md §"Parts you can use alone"', seen: 'impostor / billboard cards baked by hand', use: "engine.vegetation.define(name, { impostor: true }): far cards baked from the species' own model and lit live (WebGPU), for plants vegetation places", quiet: /\bvegetation\.define\b/, code: /\b\w*(?:impostor|billboard|cardAtlas)\w*/i, near: [{ re: /RenderTarget\b|DataArrayTexture\b|readRenderTargetPixels|setRenderTarget\s*\(/, lines: 12 }] },
  { kind: 'floraTree', layer: 'optional-preset', docRef: 'recipes/17-terrain-plants.md §14', seen: 'a hand-rolled procedural tree or foliage cluster builder', use: '@threedog/flora (createTree / createBush / createGrassClump / createFlower / createRock): procedural trees and foliage with vertex AO and wind weights', quiet: /\b(?:createTree|createBush|createGrassClump|createFlower|createRock|listTreePresets)\b/, quietRaw: /@threedog\/flora\b/, code: /\b(?:function\s+\w*(?:Tree|Canopy|Foliage|Bush|Shrub)\w*\s*\(|(?:const|let)\s+\w*(?:Tree|Canopy|Foliage|Bush|Shrub)\w*\s*=\s*(?:\([^)]*\)|\w+)\s*=>)/i, near: [{ re: /\b(?:CylinderGeometry|ConeGeometry|IcosahedronGeometry|DodecahedronGeometry|SphereGeometry)\b/, lines: 12 }] },
];
