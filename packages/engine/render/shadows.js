// engine.gfx.shadows: the shadow engineering in three.js shape: each entry takes a light the game hands it and returns a handle. cascades(light): 2-4 maps along the
// view. box(light): the one shadow map's box follows something. budget(light): the map redraws every N frames. setMapSize(light, n): resolution after the first draw.
// enabled: the master switch.
// Why in core: they work with no module installed, on any DirectionalLight, so a game that lights its world itself (createEngine({ lights: false })) has them all.
// What stays the game's: a light nobody handed in is never touched, and the light's color, intensity, castShadow, visible and shadow values are only read. The
// first map size and the filter type are plain three.js (renderer.shadowMap.type, light.shadow.*). Bias and blur are not, on a light whose box the engine sizes (the engine sun, a
// box, cascades): three's bias is a 0-1 depth and its radius a count of texels, so their offsets in meters changed whenever the box or the map did. There they are meters
// (the `bias` option, left out half a texel; the `blur` option, left out 9 cm), written by writeBias / writeBlur each frame; a direct write to light.shadow.bias, normalBias or
// radius afterwards is the game's and stays. Their filter is the engine's too (render/shadowBlur.tsl.js: three's PCF with taps for the whole width), unless the light
// has a filterNode of the game's. One map that follows something fades out over the outer
// tenth of its box (render/shadowFade.tsl.js) instead of a hard line. Cascades and a box have to move a light to place it, so while they
// are on the light's position and target hold the placement (WebGL; three's node moves stand-ins on WebGPU): a game's later write to light.position, or a new
// light.target, still sets the direction, and remove() puts both back as the game left them. light.target is swapped for a stand-in because the placement
// writes target.position, and a game's target is often its player (light.target = player).
// The sun's shadow has one policy (sunPolicy in defineShadows): the engine's own sun, while it is in the scene and casts, always carries the engine's one set of cascades,
// its count the 'gfx.shadows' level's (CASCADE_COUNT), its reach min(120 m, camera.far). add({ kind: 'cascades', light: sun, ... }) changes that set; a box on the engine sun
// is refused (the cascades follow the camera themselves). On a host with a quality pipeline (native) a game's own casting sun, when the engine sun is not in the scene, gets the same set unless it has its own shadow projection.
import * as THREE from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';
import { fmt } from '../core/base/validate.js';
import { POINT_LEVELS } from './graphics.js';
import { readParams } from '../core/base/params.js';
import { redrawLightShadow, rebuildShadow, leftQuarter, shadowsOn, rebuildMaterials } from './backend.js';
import { createCachedShadow } from './shadowCache.tsl.js';
import { holdShadow, DEFAULT_BLUR } from './shadowBias.js';
import { marginFollower, slackReach, boxCenter } from './shadowBounds.js';
import { staticFlag } from './staticGeometry.js';
import { createCascades, dropCascades } from './cascades.tsl.js';
import { mountShadowFade, dropShadowFade } from './shadowFade.tsl.js';
import { createShadowBlur } from './shadowBlur.tsl.js';

const WHERE = "engine.gfx.shadows.add({ kind: 'cascades' })";
// Defined here, not in cascades.tsl.js: that file imports writeBias / slackReach from this one, and PARAMS below reads these while this module evaluates,
// so a constant on the other side of the cycle is still uninitialised when cascades.tsl.js happens to load first (a test importing it directly)
const CASCADE_SPLITS = ['practical', 'uniform', 'logarithmic'];
/** Fields of a cascade set besides its count; both entries start from these (lightMargin and bias: left out, they follow the scene) */
const CASCADE_DEFAULTS = { maxFar: 120, fade: true, split: 'practical' };
const PARAMS = {
  count: { type: 'int', optional: true, min: 1, max: 4, desc: "shadow maps along the view, at most the 'gfx.shadows' level's count (CASCADE_COUNT); left out: that count; 1 = one map that follows the camera" },
  maxFar: { type: 'number', default: CASCADE_DEFAULTS.maxFar, min: 0.001, desc: 'meters from the camera they cover' },
  split: { type: 'any', default: CASCADE_DEFAULTS.split, desc: "'practical' | 'uniform' | 'logarithmic' | (count, near, far, out) => void" },
  fade: { type: 'bool', default: CASCADE_DEFAULTS.fade, desc: 'cross-fade at the borders' },
  lightMargin: { type: 'number', optional: true, min: 0, desc: 'meters behind each cascade box toward the light still caught as casters; left out: the highest shadow caster above the lowest, along the light' },
  bias: { type: 'any', optional: true, desc: '{ depth, normal } in meters at the nearest map (farther maps scale with their texel); left out: half a shadow texel each' },
  blur: { type: 'number', optional: true, min: 0, desc: 'width of the shadow edge in meters in every cascade (radius at least 2 of its texels); left out: 9 cm, the penumbra of a caster 10 m away' },
};
/** Cascades per 'gfx.shadows' level: fewer shadow passes on low and medium. Compact scenes can tighten the first automatic Native split. A game's `count` can only lower it */
const CASCADE_COUNT = { low: 2, medium: 3, high: 4, ultra: 4 };
/** The sun's map size per 'gfx.shadows' level: the engine's own sun (render/lights.js) and a game's sun (engine.gfx.shadows.mapSizeForLevel) read the same table */
export const SUN_MAP = { low: 1024, medium: 2048, high: 2048, ultra: 4096 };
/** The map size three gives a light's shadow before anyone sets one */
const THREE_DEFAULT_MAP = 512;
/**
 * Keeps a light's map at the 'gfx.shadows' level's size while the game has not chosen one: a size still equal to `was` (what the engine last wrote, or three's default
 * for a game's own light) is set to the level's now and on each level change, any other size is the game's and stays. Known edge: a game that writes exactly `was` reads
 * as untouched. The one rule for the engine sun (render/lights.js) and a game's light the cascades take over (sunPolicy).
 * @param {any} e the engine @param {any} light a light with a shadow @param {number} was the size that counts as untouched @returns {{ remove(): void }}
 */
export function followLevelMap(e, light, was) {
  const fit = () => {
    const next = SUN_MAP[e.gfx.quality.running('gfx.shadows')], s = light.shadow;
    if (s.mapSize.x === was && s.mapSize.y === was) { if (e.gfx.shadows) e.gfx.shadows.setMapSize(light, next); else s.mapSize.set(next, next); }
    was = next;
  };
  fit();
  return e.gfx.quality.watchRunning('gfx.shadows', fit);
}
/**
 * 'gfx.shadows': the sun / main light's shadow precision (map size, cascade count, redraw rate; render/lights.js, below). Its switch is shadows.enabled.
 * Defined by the Engine constructor before the default lights, the first part that reads it. @param {any} e
 */
export const defineShadowLevel = e => e.mod.define('gfx.shadows', { levels: POINT_LEVELS.shadows, switch: 'shadows.enabled' });
/**
 * The sun's auto step (shadows.sun, last group: shadows are the most seen): only the map size and the redraw interval follow it (render/lights.js SUN_MAP,
 * the every-other-frame budget below); the cascade count stays at the point's level, because changing it re-hangs the cascades and recompiles.
 * Made once engine.view.adaptive exists (Engine.js). @param {any} e
 */
export const sunAutoStep = e => e.gfx.quality.addAutoStep('gfx.shadows', { name: 'shadows.sun', at: 'shadows' });
const STRINGS = {
  light: `${WHERE}: needs a three.js DirectionalLight (cascades split a parallel light's shadow); got {got}`,
  scene: `${WHERE}: the light must be a direct child of engine.scene first (cascades place it in world space): engine.scene.add(light)`,
  cast: `${WHERE}: set light.castShadow = true first; the engine does not write that on your light`,
  twice: `${WHERE}: this engine already has a cascades handle (an engine draws one set): handle.set({ ... }) changes it, or call handle.remove() first. The engine sun holds it while it is in the scene and casts: for your own sun use createEngine({ lights: false }), or set engine.gfx.lights.sun.castShadow = false`,
  again: `${WHERE}: this light already has a cascades handle; change it with handle.set({ ... }) or call handle.remove() first`,
  boxed: `${WHERE}: this light has a shadow box, and both place the light; call the box handle's remove() first`,
  cached: `${WHERE}: this light keeps a cached shadow, which works on one plain map: call the cache handle's remove() first, or ask for count: 1`,
  split: `${WHERE}: split must be ${CASCADE_SPLITS.map(s => `'${s}'`).join(' | ')} or a function (count, near, far, out) => void; got {got}`,
};
const fail = (k, got) => { throw codedError('shadow-cascades', fmt(STRINGS[k], { got: JSON.stringify(got) ?? String(got) })); };
const refuse = msg => { throw codedError('shadow-cascades', msg); };

const BOX = "engine.gfx.shadows.add({ kind: 'box' })";
const BOX_PARAMS = {
  follow: { type: 'any', default: 'focus', desc: "what the box centers on: 'focus' (engine.view.focus) | 'camera' | an Object3D | () => Vector3 | false (it stays on the light's target)" },
  extent: { type: 'number', optional: true, min: 1, desc: "half size of the box in meters; left out: the light's own shadow camera stays as it is" },
  snap: { type: 'any', default: 'texel', desc: "'texel' (one shadow pixel along the light's own axes: no shimmer on a moving camera), or a grid in meters on the ground" },
  ahead: { type: 'number', default: 0, desc: 'meters the center is shifted in front of a level view (less as the view tilts down, 0 straight down)' },
  bias: { type: 'any', optional: true, desc: '{ depth, normal } in meters; left out: half a shadow texel each, so it follows the box and the map size' },
  blur: { type: 'number', optional: true, min: 0, desc: 'width of the shadow edge in meters (radius at least 2 shadow texels); left out: 9 cm, the penumbra of a caster 10 m away' },
};
const BUDGET = "engine.gfx.shadows.add({ kind: 'budget' })";
const MAP = 'engine.gfx.shadows.setMapSize';
const CACHE = "engine.gfx.shadows.add({ kind: 'cache' })";
const BUDGET_PARAMS = { every: { type: 'int', default: 1, min: 1, desc: 'redraw the shadow map every N frames; 1 = every frame' } };

function readBox(o) {
  const v = readParams(BOX, BOX_PARAMS, o), f = v.follow;
  if (!(f === false || f === 'focus' || f === 'camera' || f?.isObject3D || typeof f === 'function')) refuse(`${BOX}: follow must be 'focus' | 'camera' | an Object3D | () => Vector3 | false; got ${f?.root?.isObject3D ? 'a character: pass its .root' : String(f)}`);
  if (v.snap !== 'texel' && !(typeof v.snap === 'number' && v.snap >= 0)) refuse(`${BOX}: snap must be meters (a number, 0 = none) or 'texel'; got ${JSON.stringify(v.snap)}`);
  readBias(BOX, v.bias);
  return v;
}

/** @param {string} where @param {any} b */
function readBias(where, b) {
  if (b === undefined) return;
  const ok = typeof b === 'object' && b !== null && Object.keys(b).every(k => (k === 'depth' || k === 'normal') && Number.isFinite(b[k]) && b[k] >= 0);
  if (!ok) refuse(`${where}: bias is { depth, normal } in meters (each 0 or more, either left out = half a shadow texel); got ${JSON.stringify(b)}`);
}

/** Write the half size on the light's shadow camera @param {any} light @param {number} ext */
function setExtent(light, ext) { const c = light.shadow.camera; c.left = c.bottom = -ext; c.right = c.top = ext; c.updateProjectionMatrix(); }

/**
 * Hold a stand-in target on a game's light so placement moves light.position / target without clobbering what the game wrote;
 * later writes to light.position or light.target keep setting the direction, and restore() puts both back as the game left them.
 * @param {any} light
 */
function trackLightProxy(light) {
  const own = { position: light.position.clone(), target: light.target };
  const proxy = new THREE.Object3D(), placed = new THREE.Vector3(Infinity, 0, 0);
  proxy.position.copy(light.target.position);
  proxy.userData.gameTarget = () => own.target;   // a sky aims its light from the game's target, not from this stand-in that follows the camera (modules/sky/frame.js)
  light.target = proxy;
  const read = () => {
    if (light.target !== proxy) { own.target = light.target; light.target = proxy; }
    if (!light.position.equals(placed)) own.position.copy(light.position);
  };
  return {
    proxy,
    /** Sync game writes, compute world target position into `at` and vector toward the light into `dir` */
    aim(at, dir) {
      read();
      own.target.updateWorldMatrix(true, false);
      at.setFromMatrixPosition(own.target.matrixWorld);
      dir.copy(own.position).sub(at);
    },
    /** Record the placed light position and refresh the off-scene stand-in target */
    mark() { placed.copy(light.position); proxy.updateMatrixWorld(); },
    /** Put back the game's latest position and target */
    restore() { read(); light.position.copy(own.position); light.target = own.target; },
  };
}

/**
 * A box on a game's light: position and target hold the placement, what the game writes stays the direction (see the header)
 * @param {any} e @param {any} light @param {object} first
 * @param {number} [back] meters the light stands behind the center, the shadow camera reaching extent past it; left out: where the game put it, its near / far as they are
 */
function gameBox(e, light, first, back) {
  let o = readBox(first), sized = false;
  const sc = light.shadow.camera, was = { left: sc.left, right: sc.right, top: sc.top, bottom: sc.bottom, near: sc.near, far: sc.far };
  const tr = trackLightProxy(light), at = new THREE.Vector3(), dir = new THREE.Vector3(), center = boxCenter(e, light), tune = holdShadow(light, e.gfx.shadows._blur.filterNode, o);
  // the engine sun under a sky: the sky writes the light's position (modules/sky/frame.js, its own owned row). That write is seen before the box re-places the light along it,
  // and the re-placing is the engine's, so the row is marked after it; without this the sky would read the box's move as a game's write and yield the sun
  const skyPos = () => (light === e.gfx.lights?.sun ? e._owned?.get('sky.sunLight.position') : null);   // looked up each frame: a sky may come later
  // a back that follows the casters moves with the sun's elevation every frame: held with slack (slackReach), so the far plane and the light's distance move seldom
  let held = 0;
  const backOf = () => (typeof back === 'function' ? (held = slackReach(held, back())) : back);
  // the far plane reaches the box's far side from where the light stands; written only when it changed, and the map redrawn then (the light moved along its ray)
  const reach = (b = backOf()) => { const f = b + sc.right; if (sc.far !== f) { sc.far = f; sc.updateProjectionMatrix(); redrawLightShadow(light); } };
  const size = ext => { setExtent(light, ext); if (back !== undefined) reach(); sized = true; };
  if (back !== undefined) { sc.near = 1; reach(); sized = true; }
  if (o.extent !== undefined) size(o.extent);
  // the fade node is part of three's light key: on from the start, so a box made before the startup compile (sunPolicy) is compiled with it
  mountShadowFade(light);
  return {
    frame() {
      const pos = skyPos();
      pos?.check();
      tr.aim(at, dir);
      const dist = dir.length();
      dir.normalize();
      if (o.follow !== false) center(at, dir, o);
      tr.proxy.position.copy(at);
      const b = backOf();   // once a frame: the far plane and the light's distance must agree
      if (b !== undefined) reach(b);
      light.position.copy(at).addScaledVector(dir, b ?? dist);
      tr.mark();
      pos?.mark();
      tune.frame();
      mountShadowFade(light);   // lazily: a cache that came and went, or a node the game took off, leaves the light without one
    },
    set(next) { o = readBox({ ...o, ...next }); if (next.extent !== undefined) size(o.extent); if ('bias' in next) tune.setBias(o.bias); if ('blur' in next) tune.setBlur(o.blur); },
    remove() {
      tr.restore();
      tune.remove();
      dropShadowFade(light);
      if (sized) { Object.assign(sc, was); sc.updateProjectionMatrix(); }   // never sized: what the game wrote there is the game's
    },
  };
}

/** The update budget of one light: its own flags (three reads them on both renderers), so a light nobody handed in keeps redrawing */
function ownBudget(e, light, every) {
  const s = light.shadow, held = e._gameLights.holdShadow(light);   // autoUpdate has one writer (core/scene/gameLights.js)
  let n = 0, type = e.renderer.shadowMap.type;
  const apply = () => { held.draw(every <= 1); s.needsUpdate = true; n = 0; };
  apply();
  return {
    frame() {
      if (every <= 1) return;
      // a filter switch rebuilds the maps only of lights that draw that frame (WebGLShadowMap), so a light that skipped it would keep the old kind of map
      const t = e.renderer.shadowMap.type;
      if (t === type && ++n < every) return;
      type = t; n = 0; s.needsUpdate = true;
    },
    set(o) { every = readParams(BUDGET, BUDGET_PARAMS, { every, ...o }).every; apply(); },
    redraw() { s.needsUpdate = true; n = 0; },
    remove() { held.release(); s.needsUpdate = true; },
  };
}

/**
 * The master switch: the renderer's switch only. Both renderers stop drawing and sampling shadow maps when renderer.shadowMap.enabled is false (WebGL:
 * WebGLShadowMap.render returns and programs drop USE_SHADOWMAP; WebGPU: the shadow and light nodes check it), so no light's castShadow is touched: castShadow
 * stays the game's, and what the game set is what casts when they come back. Materials recompile once (the shadow define changes).
 * @param {any} e @param {boolean} on
 */
function switchShadows(e, on) {
  e.renderer.shadowMap.enabled = on;
  rebuildMaterials(e);
}

/** Stable key for cascade split options: distinct closure functions with identical source text still get distinct keys */
const splitIds = { map: new WeakMap(), next: 0 };
const splitKey = s => {
  if (typeof s !== 'function') return s;
  let id = splitIds.map.get(s);
  if (id === undefined) splitIds.map.set(s, id = ++splitIds.next);
  return 'fn#' + id;
};

/**
 * What a set of cascades is built from (count, reach, fade, margin, split), as one string: a change of it rebuilds the cascades, a bias does not
 * @param {any} o options from readCascadeOptions @param {number} n the count drawn (the level may lower it) @param {number} far the reach in meters (the camera's far may shorten it) @returns {string}
 */
function cascadeShape(o, n, far) {
  return (n > 1 ? [n, far, o.fade, o.lightMargin ?? 'auto', splitKey(o.split)] : [1, far, o.lightMargin ?? 'auto']).join('|');   // one map reads no fade or split
}

/** The checks a cascades request passes: a DirectionalLight, a direct child of engine.scene (cascades place it in world space), casting @param {any} e @param {any} light */
function checkCascadeLight(e, light) {
  if (!light?.isDirectionalLight) fail('light', light?.type ?? light);
  if (light.parent !== e.scene) fail('scene');
  if (!light.castShadow) fail('cast');
}

/**
 * The engine's cascades on one light, what both the sun policy and a game's handle run. The WebGL half keeps what the game wrote apart from the placement; see the header.
 * @param {any} e @param {any} light @param {object} first the options @param {() => boolean} blocked true while the light keeps a cached shadow (that works on one map only)
 */
function ownCascades(e, light, first, blocked, automatic = () => false, preserveAuthor = false) {
  let o = readCascadeOptions(first), c = null, key = '', box = null, farSeen = NaN, tune = null;   // tune: the light's own radius, which tells a game's write (copied to the maps) from the engine's
  const follow = marginFollower(e, light, automatic() && !!e.host.useDaylight), margin = () => o.lightMargin ?? follow();
  const off = () => {
    box?.remove(); box = null;
    tune?.remove(); tune = null;
    if (!c) return;
    dropCascades(e);
    c = null; key = '';
  };
  const sync = () => {
    const tier = CASCADE_COUNT[e.mod.get('gfx.shadows').value()] ?? CASCADE_COUNT.high;
    const n = Math.min(o.count ?? tier, tier);   // the level lowers the count (fewer passes), never the reach
    const far = Math.min(o.maxFar, farSeen = e.camera.far);
    const want = cascadeShape(o, n, far);
    if (want === key) return;
    if (n > 1 && blocked()) fail('cached');   // before anything is taken down: a refused change leaves what runs as it is
    off();
    if (n <= 1) {
      // one map still has to reach out from the camera: left alone it stays three's default 10 m box where the game put the light. It follows the camera, lightMargin
      // behind, and reaches all of the reach (count 1 is the game's or a fixed-camera game's: the level lowers to 2 at least)
      box = gameBox(e, light, { follow: 'camera', extent: far, ahead: 0, snap: 'texel', bias: o.bias, blur: o.blur }, () => margin() + far);
    } else { c = createCascades(e, light, { ...o, maxFar: far, lightMargin: margin(), cascades: n }, WHERE); tune = holdShadow(light, e.gfx.shadows._blur.filterNode, { blur: o.blur, preserveAuthor }); }
    key = want;
  };
  sync();   // first, so a request that throws (a bad split callback) returns no handle and leaves no listener behind
  const level = e.mod.get('gfx.shadows').watch(sync);   // the map count reads the level: a preset switched while running rebuilds once (sync's key skips the rest)
  /** Take all of the options at once (a game's set merges before it calls this) @param {object} next */
  const replace = (next, changed = {}) => {
    const was = o;
    o = readCascadeOptions(next);
    try { sync(); } catch (err) { o = was; throw err; }
    const bias = 'bias' in changed || o.bias !== was.bias, blur = 'blur' in changed || o.blur !== was.blur;
    if (c) { c.setBias(o.bias); if (blur) tune.setBlur(o.blur); }
    if (box && (bias || blur)) box.set({ ...bias && { bias: o.bias }, ...blur && { blur: o.blur } });
  };
  return {
    frame() {
      if (e.camera.far !== farSeen) sync();   // a far plane that moved: the reach is min(maxFar, far)
      box?.frame();
      if (!c) return;
      tune.frame();
      c.setBlur(tune.gameRadius ? undefined : o.blur ?? DEFAULT_BLUR);
      const every = light.shadow.autoUpdate && e.renderer.shadowMap.autoUpdate ? 1 : 2;   // 2 = "not every frame": a budget, or a game's own autoUpdate = false
      if (o.lightMargin === undefined) c.setMargin(follow());
      const base = Math.min(o.maxFar, e.camera.far);
      const reach = automatic() && e.host.useDaylight && c.cascades >= 3 ? Math.min(e.camera.far, follow.reach(base, c.maxFar)) : base;
      const compact = automatic() && c.cascades === 2 ? follow.compactEnd(base, c._compactEnd) : 0;
      c.setReach(reach, base, compact);
      light.target.updateMatrixWorld(); c.frame(every);
    },
    replace,
    set(next) { replace({ ...o, ...next }, next); },
    remove() { off(); level.remove(); },
    light,
    get options() { return o; },
    get csm() { return c; },
    /** the light while one map's box places it, else null */
    get boxed() { return box ? light : null; },
  };
}

/**
 * What the shadow pass draws, tested against what the game called static (and render/staticGeometry.js's veto): a test on a mesh, or objects whose whole subtree is static. A batch hangs under the batching root, so it
 * answers for its originals, the objects the game knows: static when all of them are (one moving copy keeps the whole batch redrawing: slower, never a wrong shadow).
 * @param {any} e @param {any} v @returns {(object: any) => boolean}
 */
function staticTest(e, v) {
  const roots = new Set(typeof v === 'function' ? [] : [].concat(v ?? []));
  if (typeof v !== 'function' && (!roots.size || [...roots].some(o => !o?.isObject3D))) refuse(`${CACHE}: static is an Object3D, a list of them, or (mesh) => boolean; got ${v}. Example: engine.gfx.shadows.add({ kind: 'cache', light: sun, static: mesh => mesh !== cars.mesh })`);
  const named = typeof v === 'function' ? v : o => { for (; o; o = o.parent) if (roots.has(o)) return true; return false; };
  // userData.static = false (a character's root, a door) is never kept, whatever the game named (render/staticGeometry.js). Nor is an InstancedMesh whose instances a
  // compute shader writes (gpuCull's storage instanceMatrix): its version never changes, so the kept map could not tell that the drawn set follows the camera
  const test = o => staticFlag(o) !== false && !o.instanceMatrix?.isStorageInstancedBufferAttribute && named(o);
  return o => { const batch = e.gfx.batching?.byMesh.get(o); return batch ? batch.items.every(x => test(x.mesh)) : test(o); };
}

/** Kept shadows on one light @param {boolean} fade the engine sizes this light's box (the sun, a light with a box): the kept map fades at its edge like the plain one */
function ownCache(e, light, first, fade) {
  const test = staticTest(e, first.static);
  const node = createCachedShadow(light, test, fade);
  return { set: o => node.set(staticTest(e, o?.static)), redraw: () => node.redraw(), remove: () => node.drop() };
}

/** A cascades request's options, checked and with defaults @param {object} o @returns {any} */
function readCascadeOptions(o) {
  const v = readParams(WHERE, PARAMS, o);
  if (typeof v.split !== 'function' && !CASCADE_SPLITS.includes(v.split)) fail('split', v.split);
  readBias(WHERE, v.bias);
  return v;
}

/** @param {any} e @param {{ owned: boolean, enabled?: boolean }} o owned: the engine made the renderer (a game's own renderer keeps its shadow settings) */
export function defineShadows(e, { owned, enabled = true }) {
  let live = null, policy = null, overlay = null;   // live: the engine's one cascades set (ownCascades); policy: the same set while the sun policy made it
  const blur = createShadowBlur();   // the filter of every light whose blur the engine holds (holdShadow); its tap cap follows the 'gfx.shadows' level
  const boxes = new Map(), budgets = new Map(), caches = new Map();
  if (owned) e.renderer.shadowMap.enabled = enabled;   // the placeholder sun casts by default (or follows renderProfile.shadows); the switch below turns it off
  // one point, because separate switches (an option, a method, the settings menu) each decided on their own and disagreed about what is on
  // `shown` = the value this switch last applied, compared instead of the renderer's flag: a direct write to renderer.shadowMap.enabled (the picture writers report it) is not undone by a change that left the shared value as it was; no change: no scene walk, no recompile
  let shown = shadowsOn(e);
  const { point } = e.mod.define('shadows.enabled', { kind: 'value', base: shown, save: false, manual: "engine.mod('shadows.enabled', { owner, layer: 'system', set })",
    onChange: () => { const on = !!point.value(); if (on !== shown) switchShadows(e, shown = on); } });
  // the point and spot lights' own shadows, apart from the master switch: off keeps the sun's (and any directional light's) shadow and drops the six-pass point maps, the
  // cut the low preset makes. castShadow stays the game's: core/scene/gameLights.js reads this point each frame, turns it off while it is false and gives it back
  e.mod.define('shadows.lights', { kind: 'value', base: true, save: false, manual: "engine.mod('shadows.lights', { owner, layer: 'system', set })" });
  // their precision: low draws every point / spot map at half its size (core/scene/gameLights.js); its switch is shadows.lights above
  e.mod.define('gfx.lightShadows', { levels: POINT_LEVELS.lightShadows, switch: 'shadows.lights' });
  const hold = (map, light, h) => {
    const remove = () => { e.signal.removeEventListener('abort', remove); if (map.get(light) !== h) return; h.remove(); map.delete(light); };
    map.set(light, h);
    e.signal.addEventListener('abort', remove, { once: true });
    const set = o => { if (map.get(light) === h) h.set(o); };
    if (!h.redraw) return { set, remove };
    return { set, remove, redraw() { if (map.get(light) === h) h.redraw(); } };
  };
  // 'gfx.shadows' low redraws the engine sun's map every other frame (a half of the fill cost, the sun's box already moves in texel steps). It is a level default like the sun's map
  // size (render/lights.js): a budget the game puts on the sun itself replaces it, and a level above low gives it back. Lazy, because the game-light watch that holds
  // autoUpdate starts after this runs
  let tierBudget = null, tierRemove = null;
  const syncTierBudget = () => {
    const sun = e.gfx.lights?.sun;
    if (!sun || !e._gameLights) return;
    // not on the ray path: the sun's shadow comes from rays there, no map is drawn to redraw less often
    const want = e.gfx.quality.running('gfx.shadows') === 'low' && !e.renderer.raytracing?.shadows;
    if (want && !tierBudget && !budgets.has(sun)) { tierBudget = ownBudget(e, sun, 2); tierRemove = hold(budgets, sun, tierBudget).remove; }
    else if (!want && tierBudget) { tierRemove(); tierBudget = tierRemove = null; }
  };
  /**
   * Cascaded shadows for a DirectionalLight: sharp near the camera, wide far away, following the camera. The light stays yours: color, intensity and shadow
   * values are read from it. The 'gfx.shadows' level lowers the count (CASCADE_COUNT: low 2, medium 3, high 4); count left out is that count. On engine.gfx.lights.sun the engine already
   * draws a set (the sun policy): this puts your options over it (maxFar, split, fade, lightMargin, bias, count: 1 for one map that follows the camera), and remove() gives the engine's back.
   * @example
   * const sun = new THREE.DirectionalLight('#fff4e0', 3); sun.position.set(40, 80, 30); sun.castShadow = true; engine.scene.add(sun);
   * const shadows = engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 3, maxFar: 150 });
   * shadows.set({ count: 2 }); shadows.remove();
   * @param {any} light a DirectionalLight in engine.scene, castShadow on (engine.gfx.lights.sun too: its options change, see above)
   * @param {{ count?: number, maxFar?: number, split?: string | Function, fade?: boolean, lightMargin?: number, }} [options]
   * @returns {{ set(options: object): void, remove(): void, readonly light: any, readonly csm: any }}
   */
  const addCascades = (light, options = {}) => {
    sunPolicy();   // what the engine holds is what is true now, not as of the last frame
    checkCascadeLight(e, light);
    // the sun policy's set is on this light: the game's options go over it, and remove() gives the policy's own back
    if (policy && live === policy && light === policy.light) {
      if (overlay) fail('again');
      const set = policy, base = set.options;
      set.replace({ ...base, ...options }, options);
      // A failed restore (e.g. a cache still attached) leaves this handle in charge for a retry.
      const remove = () => { if (overlay !== remove) return; set.replace(base); overlay = null; };
      overlay = remove;
      return { light, set: o => { if (overlay === remove) set.set(o); }, remove, get csm() { return overlay === remove ? set.csm : null; } };
    }
    if (live) fail('twice');
    if (boxes.has(light)) fail('boxed');
    const set = ownCascades(e, light, options, () => caches.has(light));
    live = set;
    const remove = () => { e.signal.removeEventListener('abort', remove); if (live !== set) return; set.remove(); live = null; };
    e.signal.addEventListener('abort', remove, { once: true });
    return { light, set: o => { if (live === set) set.set(o); }, remove, get csm() { return live === set ? set.csm : null; } };
  };
  /**
   * Keep a DirectionalLight's one shadow map around something that moves, so a wide world needs no giant map. The light keeps its direction: its position minus
   * its target, including what you write later. Nothing follows anything until you call this; remove() puts the light back. Not for engine.gfx.lights.sun: its cascades
   * follow the camera (refused, naming add({ kind: 'cascades', light: sun, count: 1 }) for one map).
   * @example
   * const box = engine.gfx.shadows.add({ kind: 'box', light: sun, follow: player.root, extent: 40, snap: 'texel' });
   * box.set({ extent: 60 }); box.remove();
   * @param {any} light a DirectionalLight in engine.scene
   * @param {{ follow?: 'focus' | 'camera' | any | (() => any) | false, extent?: number, snap?: number | 'texel', ahead?: number }} [options]
   * @returns {{ set(options: object): void, remove(): void }}
   */
  const addBox = (light, options = {}) => {
    if (!light?.isDirectionalLight) refuse(`${BOX}: needs a three.js DirectionalLight; got ${light?.type ?? light}`);
    if (light.parent !== e.scene) refuse(`${BOX}: the light must be a direct child of engine.scene first (the box is placed in world space): engine.scene.add(light)`);
    if (boxes.has(light)) refuse(`${BOX}: this light has a box already; change it with handle.set({ ... }) or call handle.remove() first`);
    if (light === e.gfx.lights.sun) refuse(`${BOX}: the engine sun has the engine's cascades, which follow the camera themselves. A different reach: engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, maxFar }); one map that follows the camera: add count: 1 to it. A box is for your own sun`);
    if (e._cascades?.light === light || live?.boxed === light) refuse(`${BOX}: this light has cascades, and both place the light; call the cascades handle's remove() first`);
    const h = gameBox(e, light, options);
    return hold(boxes, light, h);
  };
  /**
   * Redraw a light's shadow map only every N frames: a third of the fill cost at every: 3. Other lights are not touched. A box or cascades on the same light
   * redraw early after a jump; call redraw() when something moved on a frame that matters. remove() puts light.shadow.autoUpdate back.
   * @example
   * const budget = engine.gfx.shadows.add({ kind: 'budget', light: sun, every: 3 });
   * budget.redraw(); budget.set({ every: 1 }); budget.remove();
   * @param {any} light any three.js light with a shadow
   * @param {{ every?: number }} [options]
   * @returns {{ set(options: { every?: number }): void, redraw(): void, remove(): void }}
   */
  const addBudget = (light, options = {}) => {
    if (!light?.isLight || !light.shadow) refuse(`${BUDGET}: needs a three.js light with a shadow; got ${light?.type ?? light}`);
    const { every } = readParams(BUDGET, BUDGET_PARAMS, options);
    if (budgets.get(light) === tierBudget && tierBudget) { tierRemove(); tierBudget = tierRemove = null; }   // the game's own budget on the sun replaces the tier's
    if (budgets.has(light)) refuse(`${BUDGET}: this light has a budget already; change it with handle.set({ every }) or call handle.remove() first`);
    const h = ownBudget(e, light, every);
    return hold(budgets, light, h);
  };
  /**
   * Keep the shadows of what does not move: static casters are drawn once into a second depth map, and each shadow frame copies it and draws only the rest. Off until
   * called; everything not named static keeps redrawing, so forgetting one costs time, never a wrong shadow. A static object that moves, hides or leaves needs redraw();
   * an InstancedMesh whose instances changed, or that left the scene (a batch too), redraws by itself.
   * A moving light redraws everything, so a turning sun saves nothing. One plain map on WebGPURenderer; WebGLRenderer and the WebGL2 backend draw everything, with a warning.
   * @example
   * const kept = engine.gfx.shadows.add({ kind: 'cache', light: sun, static: mesh => mesh !== cars.mesh });
   * kept.redraw(); kept.set({ static: town }); kept.remove();
   * @param {any} light a DirectionalLight on one map: no cascades, or cascades with count: 1 (the engine sun: add({ kind: 'cascades', light: sun, count: 1 }) first)
   * @param {{ static: any }} options an Object3D (its whole subtree), a list of them, or (mesh) => boolean; a batch counts as static when all its originals do
   * @returns {{ set(options: { static: any }): void, redraw(): void, remove(): void }}
   */
  const addCache = (light, options) => {
    sunPolicy();
    if (!light?.isDirectionalLight) refuse(`${CACHE}: needs a three.js DirectionalLight; got ${light?.type ?? light}`);
    if (caches.has(light)) refuse(`${CACHE}: this light has a cache already; change it with handle.set({ static }) or call handle.remove() first`);
    // one plain map: a box or the cascades' count 1 (the map that follows the camera) keeps it, several cascades do not. The engine sun is cascades unless the game asked count: 1 first
    const sun = light === e.gfx.lights.sun;
    if (sun ? live?.boxed !== light : e._cascades?.light === light) refuse(`${CACHE}: ${sun ? 'the engine sun draws cascades' : 'this light has cascades of several maps'}, and the cache works on one plain map: ${sun ? "engine.gfx.shadows.add({ kind: 'cascades', light: engine.gfx.lights.sun, count: 1 }) first, then the cache" : "call the cascades handle's remove() first, or give them count: 1"}`);
    const h = ownCache(e, light, options ?? {}, boxes.has(light) || live?.boxed === light);
    return hold(caches, light, h);
  };
  /**
   * The sun policy, the one place that decides which light carries the engine's cascades: the engine sun while it is a child of the scene and casts, else (a host with a
   * quality pipeline, native, whose engine lights are off by default) the game's own first casting DirectionalLight with default projection bounds. None on the ray path: its sun shadow is rays, no map is drawn.
   * The set is made once (the count of the 'gfx.shadows' level, reach min(120 m, camera.far)) and taken down when the light stops qualifying. A set a game's handle holds, a box or a cache
   * the game put on that light, stays the game's: the policy mounts nothing there.
   */
  const policyLight = () => {
    if (e.renderer.raytracing?.shadows || !e.scene) return null;
    const sun = e.gfx.lights?.sun;
    if (sun && sun.parent === e.scene && sun.castShadow) return sun;
    if (!e.quality) return null;
    for (const l of e.scene.children) if (l.isDirectionalLight && l.castShadow && l.shadow) {
      // Respect author-owned custom shadowNode or explicit opt-out.
      if (l.userData?.managedShadow === false || (l.shadow.shadowNode && policy?.light !== l)) continue;
      // A game-authored projection already defines its coverage. Replacing
      // a small box with world cascades loses contact and thin occluders.
      const c = l.shadow.camera;
      if (c.left !== -5 || c.right !== 5 || c.bottom !== -5 || c.top !== 5 || c.zoom !== 1) {
        if (policy?.light === l && overlay) return l;
        return null;
      }
      return l;
    }
    return null;
  };
  const dropPolicy = () => {
    if (!policy) return;
    e.signal.removeEventListener('abort', dropPolicy);
    policy.remove(); policy = live = overlay = null;
  };
  const sunPolicy = () => {
    if (live && !policy) return;   // the game's own cascades hold the engine's one set
    const want = policyLight();
    if (policy && policy.light !== want) dropPolicy();
    if (policy || !want || boxes.has(want) || caches.has(want) || e._cascades) return;
    // the engine sun is sized by render/lights.js; a game's own light that still has three's default size follows the level here (stepped bands at 512)
    const sized = want === e.gfx.lights?.sun ? null : followLevelMap(e, want, THREE_DEFAULT_MAP);
    const preserveAuthor = want !== e.gfx.lights?.sun && !want.userData?.managedShadow;
    const set = live = policy = ownCascades(e, want, {}, () => caches.has(want), () => !!e.quality && !overlay, preserveAuthor);
    e.signal.addEventListener('abort', dropPolicy, { once: true });
    if (sized) { const drop = set.remove; set.remove = () => { sized.remove(); drop(); }; }
  };
  e.gfx.shadows = {
    /**
     * Master shadow switch, true while shadows are drawn. Writes renderer.shadowMap.enabled only, never a light's castShadow; materials recompile once, so switch
     * on a menu, not per frame. A cutscene holds it with engine.mod('shadows.enabled', { owner, layer: 'system', set: false }); the settings menu restricts it.
     * @example engine.gfx.shadows.enabled = false;
     * @type {boolean}
     */
    get enabled() { return shadowsOn(e); },
    set enabled(v) {
      if (typeof v !== 'boolean') refuse(`engine.gfx.shadows.enabled: true or false; got ${JSON.stringify(v)}`);
      point.take({ owner: 'game', set: v });
    },
    /**
     * Put one shadow service on a light the game owns: `kind` says which, the rest of the spec is that kind's options. Every kind returns a handle with set(options) and remove().
     * cascades: 2-4 maps along the view, sharp near the camera, wide far away (count, maxFar, split, fade, lightMargin, low). box: the one shadow map's box follows something (follow, extent, snap, ahead).
     * budget: the map redraws every N frames (every); the handle also has redraw(). cache: static casters are drawn once (static); the handle also has redraw().
     * @example const box = engine.gfx.shadows.add({ kind: 'box', light: sun, follow: player.root, extent: 40 }); box.set({ extent: 60 }); box.remove();
     * @param {{ kind: 'cascades' | 'box' | 'budget' | 'cache', light: any, [option: string]: any }} spec
     * @returns {any}
     */
    add(spec) {
      const { kind, light, ...options } = spec ?? {};
      if (kind === 'cascades') return addCascades(light, options);
      if (kind === 'box') return addBox(light, options);
      if (kind === 'budget') return addBudget(light, options);
      if (kind === 'cache') return addCache(light, options);
      throw codedError('shadow-cascades', `engine.gfx.shadows.add({ kind }): kind is 'cascades' | 'box' | 'budget' | 'cache'; got ${JSON.stringify(kind)}`);
    },
    /**
     * Change a light's shadow resolution at any time, with cascades every cascade's map: raise it for one shot, lower it from a settings menu. Before the first
     * draw light.shadow.mapSize.set() is all it takes; after it a map exists at the old size, and three allocates on WebGL only while shadow.map is null.
     * The cascades copied the light's size only when built, so a later change reached the nearest one at most. WebGPU's shadow node resizes its own map on every redraw.
     * @example engine.gfx.shadows.setMapSize(sun, 4096);
     * @param {any} light any three.js light with a shadow
     * @param {number} width pixels @param {number} [height] pixels, default width
     * @returns {void}
     */
    setMapSize(light, width, height = width) {
      if (!light?.isLight || !light.shadow) refuse(`${MAP}(light, width): needs a three.js light with a shadow; got ${light?.type ?? light}`);
      if (!(Number.isInteger(width) && width > 0 && Number.isInteger(height) && height > 0)) refuse(`${MAP}(light, width, height?): sizes are whole pixels above 0; got ${JSON.stringify([width, height])}`);
      const c = e._cascades?.light === light ? e._cascades.lights.filter(l => l !== light) : [];
      let changed = false;
      for (const sh of [light.shadow, ...c.map(l => l.shadow)]) {
        if (sh.mapSize.x === width && sh.mapSize.y === height) continue;
        sh.mapSize.set(width, height); changed = true;
      }
      if (changed) { for (const l of [light, ...c]) rebuildShadow(l); redrawLightShadow(light, c); }   // three's node resizes the old map in place and WebGPU submits the destroyed texture: a new node makes a new map at the new size
    },
    /**
     * The sun's map size the 'gfx.shadows' level asks for now (1024 low, 2048 medium and high, 4096 ultra; the auto step's level while auto quality runs).
     * A game that hands in its own sun sizes it with this and follows level changes with engine.gfx.quality.watchRunning('gfx.shadows', fn).
     * @example const fit = () => engine.gfx.shadows.setMapSize(sun, engine.gfx.shadows.mapSizeForLevel()); fit(); engine.gfx.quality.watchRunning('gfx.shadows', fit);
     * @returns {number} pixels
     */
    mapSizeForLevel() { return SUN_MAP[e.gfx.quality.running('gfx.shadows')]; },
    /** three's CSM object of the cascades on now (the shadow node on WebGPURenderer); null when off @type {any} */
    get csm() { return e._cascades ?? null; },
    /** @internal the render step, after every game hook of the frame. The sun policy first (a light that began or stopped casting), budgets next: the placements read what they asked for */
    _frame() {
      blur.level(e.gfx.quality.running('gfx.shadows'));
      sunPolicy();
      syncTierBudget();
      for (const b of budgets.values()) b.frame();
      for (const b of boxes.values()) b.frame();
      live?.frame();
    },
    /** @internal the engine's shadow filter (render/shadowBlur.tsl.js), which holdShadow puts on the lights it holds */
    _blur: blur,
    /** @internal Before the startup compile (core/engine/startup.js), after the saved settings: the sun's cascades go on now, at the level's count. A set made at engine construction
     *  would meet the saved preset later and change its count, and a set made in the first frame replaces the shadow node after the compile: three's light key (it holds the shadow
     *  node) changes, and every lit material the startup compile built is built again */
    _beforeCompile() { sunPolicy(); },
  };
}
