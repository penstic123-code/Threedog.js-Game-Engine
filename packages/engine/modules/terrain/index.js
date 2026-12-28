// Terrain module: chunked, streamed ground built from a height function (or a height map), with edits, workers and ground types.
// After install: engine.terrain is the data part (chunk manager: heights, chunks, edits, collision); engine.gfx.terrain draws it (slot 'terrain-draw').
// engine.ground.height()/slope()/groundType() come from the data part.
//
// The engine ships no landform and no ground types: terrain() alone is flat gray ground at y = 0 (a placeholder, with a dev warning).
// A game passes a generator: its own pure functions, or a preset such as terrainPreset() from @threedog/terrain-noise:
//   engine.use(terrain({ seed: 7, ...terrainPreset(), flatten: [{ x: 0, z: 0, radius: 20 }] }));
//   engine.use(terrain({ height: (x, z, n) => 10 * n.fbm(x * 0.01, z * 0.01), groundType: (x, z, h) => h > 8 ? 'rock' : 'grass' }));
//   Both run in workers, so they are pure (threads.pure rules: only parameters and globals like Math; an outside variable throws here, naming it).
//   Settings a function needs travel as params (plain data, read as n.params). The engine still does chunks, streaming, collision, flatten and edits on top.
// Height map: terrain({ heightmap: { url: '/textures/height.png', size: [1024, 1024], min: -5, max: 60 } }), a grayscale image, whiter is higher, read at startup.
// Colors: terrain({ colors, biomeColors, steep, variation }), plain data the workers bake into each chunk; a type without a color is neutral gray.
//   engine.gfx.terrain.recolor({ ... }) changes them at run time (recipes/17-terrain-plants.md).
// Shading: 'smooth' | 'flat' | 'texture' (per-chunk color map, colors independent of the mesh; see recipes/17-terrain-plants.md).
// Material: terrain({ material }), a Material or (engine) => Material; chunks carry position, normal, color and uv (world xz / chunk size, continuous
//   across chunks). Cloud shadows, season tint and terrain({ detail }) are added to a private copy (factory results are owned directly); terrain({ material, effects: false }) draws it exactly as given.
//   engine.gfx.terrain.material = m at any time draws m as given too; engine.gfx.terrain.patches keeps the effects on it (applyEffects(m, { patches })).
// Edits: engine.terrain.edit(pos, { radius: 2, lower: 1 }) digs; { paint: 'tilled' } paints a ground type (its color: terrain({ biomeColors })). Saved, see terrainEdit.js.

// Outline: terrain({ shape: { mask: (x, z, n) => 40 - Math.hypot(x, z), side: { depth: 2 } } }) keeps ground only where mask > 0 (an island
//   with cliff sides); off it engine.ground.height is -Infinity, engine.ground.has false, and a fall emits terrain:void. See recipes/17-terrain-plants.md.

const TERRAIN_COLOR = { low: 64, medium: 128 };
const terrainLevel = e => e.mod.get('gfx.terrain');   // defined by the drawing half's install, before anything reads it
import { ChunkManager, FULL_CELLS } from './ChunkManager.js';
import { DEFAULT_TERRAIN } from './terrainGen.js';
import { DRAW_KEYS } from './terrainDefaults.js';

import { readParams, keysSchema } from '../../core/base/params.js';
import { ringsFor } from '../../core/stream/chunkStream.js';
import { compilePure } from '../../core/threads/threadPure.js';
import { warnOnce } from '../../core/base/validate.js';
import { loadGray } from '../../core/scene/grayMap.js';
import { prepareShape, voidWatcher } from './terrainShapeMain.js';
import { TerrainDraw, checkGround } from './draw.js';
import { codedError } from '../../core/base/errorHints.js';

const NO_HEIGHT = 'terrain(): no height function or height map was given, so the ground is flat gray at y = 0 (a placeholder, not a picture). '
  + 'Pass terrain({ height, groundType }) or a preset, e.g. terrain({ ...terrainPreset() }) with terrainPreset from @threedog/terrain-noise';

export { createTerrain, DEFAULT_TERRAIN } from './terrainGen.js';

const VIEW = { viewDistance: 230, density: 1 };   // metres; 230 m is 4 rings of the default 64 m chunks
/** The rows this ground offers the settings menu; a preset's share is of the value the game gave it. Writing density places plants again, so an unchanged value stays unwritten */
// menu: false: the graphics tab draws these two itself (its slider ends follow the game's value)
const offerGroundRows = (e, T) => {
  e.settings?.define('viewDistance', T.viewDistance, { menu: false, apply: v => { if (T.viewDistance !== v) T.viewDistance = v; } });
  e.settings?.define('density', T.density, { menu: false, apply: v => { if (T.density !== v) T.density = v; } });
};
const TERRAIN_PARAMS = keysSchema(['viewDistance', 'density', 'material', 'effects', 'detail', 'variation', 'viewFog', 'part', ...Object.keys(DEFAULT_TERRAIN)], { ...DEFAULT_TERRAIN, ...VIEW, viewFog: false });   // defaults shown in the catalog; createTerrain applies the real ones

export function terrain(opts = {}) {
  const params = readParams('terrain', TERRAIN_PARAMS, opts);
  ringsFor(params.viewDistance, params.chunkSize);   // reject a bad range before creating workers
  checkGround('terrain', opts);
  // material and detail stay on the main thread (a texture, a function): everything left in cfg is plain data for the workers
  const { viewDistance = VIEW.viewDistance, density = VIEW.density, material, effects, detail = null, viewFog = false, part = false, ...cfg } = opts;
  // effects only says how the game's own material is used: without one it would silently do nothing
  if (effects !== undefined && (material == null || typeof effects !== 'boolean'))
    throw codedError('terrain-option', 'terrain({ effects }): goes with your own material, terrain({ material: myMaterial, effects: false }) = drawn as given (no cloud shadow / season / detail patch); got ' + JSON.stringify({ effects, material: material == null ? material : typeof material }));
  let w = null, watchVoid = null, sideMat = null;
  // the config the chunks are generated from now (a loaded height map, recolor): shared by both halves
  const state = { cfg: null };
  // Two modules from one call: 'terrain' (data: heights, chunks, edits, collision, queries) and 'terrainDraw' (meshes, materials, recolor).
  // Why two: collision, paths and vegetation read only the data, so engine.use(myGround, { replaces: 'terrain-draw' }) swaps every pixel of the
  // ground and keeps all of play. The draw part reads chunk data and never changes it.
  const data = {
    name: 'terrain', requires: ['@streaming'], skipKind: 'none', type: 'world', provides: part ? ['terrain'] : ['terrain', 'ground'], label: 'Terrain', params: TERRAIN_PARAMS, options: opts, noSkip: 'void-fall watch only; nothing accumulates over time', optional: ['vegetation', 'settings', 'rigid'], stage: 'ground',
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.terrain': '地形' }, en: { 'module.terrain': 'terrain' } });
      for (const k in cfg) if (cfg[k] === undefined) delete cfg[k];
      // the shape of the ground only: the picture keys (colors, shading...) are added by the drawing half (drawConfig), so a replaced draw part leaves them out
      const terrainCfg = Object.fromEntries(Object.entries(cfg).filter(([k]) => !DRAW_KEYS.includes(k)));
      // a game's generator functions go to the workers as source text: checked here (outside variables name themselves) so the error points at this call
      for (const k of ['height', 'groundType']) if (typeof terrainCfg[k] === 'function') terrainCfg[k] = compilePure(terrainCfg[k], `terrain({ ${k} })`).src;
      if (!terrainCfg.height && !terrainCfg.heightmap) warnOnce(NO_HEIGHT);
      sideMat = terrainCfg.shape ? prepareShape(terrainCfg) : null;
      w = new ChunkManager(e, terrainCfg, ctx);
      if (terrainCfg.shape) watchVoid = voidWatcher(e, w);
      w._density = density;   // before anything is placed: nothing to place again yet
      w.viewFog = viewFog;   // opt-in: the view distance goes out as the signal uViewDistance (a game's fog reads it to hide the edge)
      state.cfg = terrainCfg;
      w._surface = { state, sideMat };
      const ground = {
        height: (x, z) => w.generator.surface(x, z),
        slope: (x, z) => w.generator.slope(x, z),
        type: (x, z) => w.generator.biomeAt(x, z, w.generator.surface(x, z), w.generator.slope(x, z)),   // 'void' outside terrain({ shape })
        waterLevel: w.generator.waterLevel,
        // public collision API: the collision and physics modules read terrain only through these, never chunk internals
        forEachCollider: (x, z, range, fn) => w.forEachCollider(x, z, range, fn),
        // tokens of the chunks the circle touches that change when a tree is placed, felled or regrown: the nav tiles keep them and compare (chunkStream.js sameStamp)
        colliderStamp: (x, z, range) => w.colliderStamp(x, z, range),
        chunkSize: w.generator.CHUNK,
        viewRange: () => w.loadedRange,   // stream entries build within the terrain view by default
        chunkCollision: (cx, cz) => w.chunkCollision(cx, cz),
        has: (x, z) => w.generator.has(x, z),
        voidY: () => w.voidY,   // the physics module reports its own bodies falling below it (terrain:void)
      };
      if (part) w.ground = ground; else ctx.ground.provide(ground);   // part: compositeGround holds the slot and reads terrain.ground
      w.viewDistance = viewDistance;
      ctx.track({ remove: () => { if (e.mod.has('view.far.base')) e.mod.get('view.far.base').release('terrain'); } });   // the view range it set on camera.far goes with the terrain
      // a source is ready when the ring around it is generated, and for a physics source its collision has taken effect (chunkCollision non-null)
      ctx.stream.addReadyCheck('terrain', s => w.readyAt(s, { rings: 1 }) && (!s.physics || w.readyAt(s, { rings: 1, solid: true })));
      ctx.budget?.metric('chunkApplyMs', () => w.stats.applyMs);   // chunk upload ms per frame (the limit comes from the game's budget)
      return w;
    },
    frame(dt, e) {
      w.update(e.stream.sources(), e.camera, e.cameras?.renderCameras() ?? [e.camera]);   // chunks load around every engine.stream source; each chunk's mesh detail follows the nearest render camera
      // shortcut: the value stays after the terrain unloads; upgrade if a game swaps terrains with different ranges
      const far = w.viewFogFar; if (far != null) e.gfx.uniforms.uViewDistance.value = far;
    },
    fixed() { watchVoid?.(); },   // terrain({ shape }) only: falls below voidY are gameplay, so they are seen on the fixed step
    describe(e, ctx) { ctx.out.perf.chunks = { loaded: w.stats.loaded ?? 0, visible: w.stats.visible ?? 0, queued: w.stats.queued, failed: w.stats.failed }; },
    // height map / mask image wait for the image: after it loads, rebuild terrain with the new config (both the main-thread copy and the workers)
    critical: true,   // a missing height map would start the game on flat ground: stop start() with the reason instead
    async init(e, ctx) {
      offerGroundRows(e, w);
      const hm = state.cfg.heightmap, mk = state.cfg.shape?.mask;
      const needH = hm?.url && !hm.data, needM = mk?.url && !mk.data;
      if (!needH && !needM) return;
      // the live object, edited in place and never swapped for a copy: the tier listener (terrainDraw install) edits colorResolution on the same object while the images
      // load, and a copy taken before the await would reinit the workers at the old resolution
      const live = state.cfg;
      if (needH) live.heightmap = { ...hm, ...await loadGray(hm.url, e.host), url: undefined };
      if (needM) live.shape = { ...live.shape, mask: { ...mk, ...await loadGray(mk.url, e.host), url: undefined } };
      if (ctx?.signal?.aborted || e.phase === 'disposed') return;
      w.reinit(live, speciesRules(w));
    },
    isReady(e) { return e.stream.sources().every(s => w.readyAt(s)); },
    dispose() { w.dispose(); },
  };
  let drawPart = null;
  const lookModule = {
    // the same terrain({...}) call: material / effects are read here, the rest by the data part
    name: 'terrainDraw', skipKind: 'none', type: 'picture', mount: 'gfx.terrain', label: 'Terrain drawing', params: TERRAIN_PARAMS, options: opts, requires: ['terrain'], provides: ['terrain-draw'], stage: 'effects',
    install(e, ctx) {
      const w = e.terrain;
      if (!w?._surface) throw codedError('module-requires', 'terrainDraw needs terrain() chunk data. Supply your own terrain-draw with a different terrain provider.');
      const { state, sideMat } = w._surface;
      e.i18n.set({ 'zh-CN': { 'module.terrainDraw': '地形外观' }, en: { 'module.terrainDraw': 'terrain drawing' } });
      ctx.track(e.mod.define('gfx.terrain', { levels: ['low', 'medium', 'high'], switch: null }));   // the color map's level; the ground cannot be turned off (switch: null); leaves with the drawing half
      // the colors the workers bake into each chunk: no chunk is generated before the first frame, so this reinit only swaps the config
      state.cfg = { ...state.cfg, ...drawConfig(e, cfg) };
      w.reinit(state.cfg, speciesRules(w));
      // the level's color map follows 'gfx.terrain' (a stored preset arrives after this install). A resolution the game gave in terrain({}) stays; recolor cannot set one
      // (it is not in recolor's keys), so the only other writer is this listener. Followed by reinit, the path recolor takes too: every chunk is generated again, which is
      // fine at a settings change (and before the first frame it is free). Only colorResolution is changed, on the live object: init above may still be loading images into it
      // the level also sets how far chunks stay full resolution (precision: the far rings halve the same way on every level, they only start nearer)
      const reach = () => w.setFullCells(FULL_CELLS[terrainLevel(e).value()] ?? FULL_CELLS.high);
      reach();
      ctx.track({ remove: () => w.setFullCells(FULL_CELLS.high) });
      ctx.track(terrainLevel(e).watch(() => {
        reach();
        const c = state.cfg;
        if (cfg.colorResolution != null) return;
        const want = drawConfig(e, { ...c, colorResolution: undefined }).colorResolution;
        if (want === c.colorResolution) return;
        if (want == null) delete c.colorResolution; else c.colorResolution = want;   // a key holding undefined would hide createTerrain's default
        w.reinit(c, speciesRules(w));
      }));
      // effects false (terrain({ material, effects: false })): the game's material is drawn untouched
      drawPart = w.drawPart = new TerrainDraw(e, w, { material, effects: material == null || effects !== false, detail, sideMat,
        config: { get: () => state.cfg, set: c => { state.cfg = c; }, species: () => speciesRules(w) } });
      return drawPart;
    },
    describe() { return { chunks: drawPart?.meshes.size ?? 0 }; },
    dispose(e) { drawPart?.dispose(); if (e.terrain?.drawPart === drawPart) e.terrain.drawPart = null; drawPart = null; },
  };
  return [data, lookModule];
}


/** The drawing half's part of the worker config: the picture keys terrain({...}) was given */
function drawConfig(e, cfg) {
  const out = Object.fromEntries(Object.entries(cfg).filter(([k]) => DRAW_KEYS.includes(k)));
  if (typeof out.normalFn === 'function') out.normalFn = compilePure(out.normalFn, 'terrain({ normalFn })').src;
  // 'gfx.terrain' low and medium draw a coarser color map (fewer pixels to generate and upload); high keeps the game's; the game's own colorResolution wins
  const res = TERRAIN_COLOR[terrainLevel(e).value()];
  if (out.shading === 'texture' && out.colorResolution == null && res) out.colorResolution = res;
  return out;
}

/** Every species' placement rule (the workers get the full table when the terrain config is replaced) */
function speciesRules(w) { const out = {}; for (const sp of w.plants.list()) out[sp.name] = sp.rule; return out; }

export const handRolled = 'none: a ground of its own is plain three.js, used on purpose';
