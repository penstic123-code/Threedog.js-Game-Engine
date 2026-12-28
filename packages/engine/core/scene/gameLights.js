// Plain three.js lights are adopted (docs/plans/done/2026-11-03-slot-map.md, lights row): a `new THREE.PointLight` / `SpotLight` the game puts anywhere
// in the scene gets what a lightPool light gets, without the game naming it to the engine:
//   · counted: engine.dev.budget categories `lights` (visible point + spot lights, pooled ones included: every one costs every lit pixel) and
//     `shadowLights` (those casting, 0 while renderer.shadowMap.enabled is off); `shadowMaps` (every map the renderer draws, sun and cascades included, a point
//     light six) and `shadowMapSize` (the largest side) carry no default limit: the game picks them, usually from engine.gfx.shadows.mapSizeForLevel(); describe().render.lights lists the game's lights with the file:line that added them
//   · the shared value shadows.lights (render/shadows.js): while it is false (the low preset) every point / spot light's castShadow is turned off, and given back when it
//     is true again; the sun's and any directional light's shadows are not part of it. A light the game turned off meanwhile is turned on again when the value returns
//     // shortcut: castShadow has no owner stack in three, so a game's own false written during the hold cannot be told from ours; fine while the hold is a preset
//   · the idle-shadow rule: a shadow-casting light at intensity 0 stops redrawing its shadow map (a point light is six shadow passes a frame
//     for a light that lights nothing) and redraws once it is lit again. This is the one setting of a game light the engine writes, so it is
//     kept to what it took: only a light whose shadow.autoUpdate was on is idled; only a light the engine idled gets autoUpdate back; a
//     game that writes autoUpdate itself while the light is idled (its own redraw plan) gets the light handed back and never idled again;
//     light.userData.idleShadow = false opts one light out; describe().render.lights says shadowIdled: true while the engine holds one.
//     Listed in threePatches as 'light-idle-shadow' (off() stops it for every light).
// What stays the game's: color, intensity, distance, castShadow (turning shadows off is the renderer's switch, render/shadows.js), the shadow map size and bias. The engine never writes them (P1).
// lightPool stays the optional helper for "many lamps, few real lights": that trade-off is a game decision the engine cannot guess.
// Cost: a scene visitor (no walk per frame); per frame one loop over the shadow-casting game lights, usually zero to three.
// RectAreaLight: three leaves its LTC tables (314 KB of numbers) to the game, and a game that forgets gets a failed shader build on WebGPU and a black
// light on WebGL. The first one to enter the scene loads them, once per page (three keeps them in statics too). The import is async and a frame may draw
// first, so WebGPU gets same-shaped stand-ins at once (an identity matrix: the diffuse part is exact, the shine is missing for that frame) that the real
// numbers are then copied into. Area lights have no shadows in three, and light only MeshStandard / MeshPhysical materials.
import { DataTexture, FloatType, HalfFloatType, RGBAFormat, UVMapping, ClampToEdgeWrapping, LinearFilter, NearestFilter, RectAreaLightNode } from 'three/webgpu';
import { sceneVisitor } from './sceneDelta.js';
import { moduleOwnerOf } from './things.js';
import { notePatch, patchOn } from './threePatches.js';
import { shadowMaps, rebuildMaterials } from '../../render/backend.js';
import { setLightShadowAutoUpdate } from '../../render/threeCompat.js';
import { warnOnce, fmt } from '../base/validate.js';
import { MANY } from '../inspect/lightWatch.js';
import { isShown } from '../base/util.js';
import { defineOwned, dropOwned } from '../ops/owned.js';


// A fill can share a surface with the environment map. Only a directional light can overlap the engine sun.
const ADDED_SUN = "The game added {what} alongside the engine sun. Both are directional lights. Remove one if you want only one direction.";
const ADDED_FILL = "The game added {what} alongside the engine's scene.environment map. The map can also provide fill and reflections. Reduce the fill or scene.environmentIntensity if needed.";
const placeholderOn = (e, source) => {
  if (e._owned?.has('sky.environment') || e.host?.daylightFallback?.scene.deref() === e.scene) return false;
  if (!isShown(source) || source.intensity <= 0 || !source.layers.test(e.camera.layers)) return false;
  const l = e.gfx.lights?.sun;
  if (source.isDirectionalLight) return !!(l?.parent === e.scene && l.visible && l.intensity > 0 && l.layers.test(e.camera.layers));
  return !!e._defaultEnv && !e.scene.environmentNode && e.scene.environment === e._defaultEnv.texture && e.scene.environmentIntensity > 0;
};

/** The engine module that owns o (it or an ancestor carries engineOwned), else null */
function engineOwner(o) { for (let p = o; p; p = p.parent) { const m = moduleOwnerOf(p); if (m) return m; } return null; }

let areaTables = false;   // page-wide, as three's own tables are
/** The first RectAreaLight in a scene: three's LTC tables for RectAreaLightNode (stand-ins now, the 247 KB data lazily), tried again on the next one if the load fails */
function loadAreaTables() {
  if (areaTables) return;
  areaTables = true;
  const size = 64 * 64 * 4;
  const standIn = (half, matrix) => {
    const data = half ? new Uint16Array(size) : new Float32Array(size);
    if (matrix) for (let i = 0; i < size; i += 4) data[i] = data[i + 3] = half ? 0x3c00 : 1;   // 0x3c00 is 1 as a half float
    const t = new DataTexture(data, 64, 64, RGBAFormat, half ? HalfFloatType : FloatType, UVMapping, ClampToEdgeWrapping, ClampToEdgeWrapping, LinearFilter, NearestFilter, 1);
    t.needsUpdate = true;
    return t;
  };
  /** @type {Record<string, any>} */
  const stand = { LTC_FLOAT_1: standIn(false, true), LTC_FLOAT_2: standIn(false, false), LTC_HALF_1: standIn(true, true), LTC_HALF_2: standIn(true, false) };
  RectAreaLightNode.setLTC(stand);
  import('three/addons/lights/RectAreaLightTexturesLib.js').then(t => {
    const lib = t.RectAreaLightTexturesLib; lib.init();   // three 0.187 leaves the four tables null until init() builds them
    for (const k in stand) { stand[k].image.data.set(lib[k].image.data); stand[k].needsUpdate = true; }
  }, err => {
    areaTables = false;
    for (const k in stand) stand[k].dispose();
    warnOnce(`RectAreaLight: three's LTC tables did not load (${err?.message ?? err}): the light gives diffuse light only, no shine. Loading is tried again when a RectAreaLight next enters the scene`);
  });
}

/** @param {any} e */
export function watchGameLights(e) {
  const all = new Set(), game = new Set(), idled = new WeakSet(), handed = new WeakSet(), budgeted = new WeakMap();   // budgeted: light -> autoUpdate before its shadow budget
  // The one place autoUpdate goes back to the game: only a light the engine idled, and only if the game has not written the value since (then it is the game's)
  const noCast = new Set();   // lights whose castShadow the shadows.lights hold turned off
  const halved = new Map();   // light -> { was: the game's map size, now: the half gfx.lightShadows 'low' set }
  // engine.gfx.shadows.setMapSize is the one resize path (it reallocates the map); before it exists (the shadows wheel is made later) the size is set as is
  const resize = (l, n) => { if (e.gfx.shadows) e.gfx.shadows.setMapSize(l, n); else l.shadow.mapSize.set(n, n); };
  const fullSize = l => { const h = halved.get(l); halved.delete(l); if (h && l.shadow.mapSize.x === h.now) resize(l, h.was); };
  // The engine's two writes on the game's own lights (castShadow under the 'low' preset's lightShadows hold, shadow.autoUpdate by the idle rule) are one owned row:
  // engine.view.manual('shadowLights') takes it, and the engine then leaves every game light as the game wrote it (what it already changed is given back at once)
  const o = defineOwned(e, { id: 'shadow.lights', part: 'view', key: 'shadowLights', read: () => 0,   // nothing to compare: the engine writes only under the hold or the idle rule
    levels: { manual: "engine.view.manual('shadowLights')" },
    onChange: row => {
      if (row.on) return;
      const changed = noCast.size > 0;
      for (const l of noCast) l.castShadow = true;
      noCast.clear();
      for (const l of [...halved.keys()]) fullSize(l);
      for (const l of all) giveBack(l);
      if (changed) rebuildMaterials(e);
    } });
  const holdCast = () => {
    if (!o.on) return;
    const off = !e.mod.get('shadows.lights').value();
    let changed = false;
    if (off) { for (const l of all) if (l.castShadow) { l.castShadow = false; noCast.add(l); changed = true; } }
    else if (noCast.size) { for (const l of noCast) l.castShadow = true; noCast.clear(); changed = true; }
    if (changed) rebuildMaterials(e);   // the lights' shadow code is part of every lit shader
    // gfx.lightShadows 'low': every point / spot map at half the size the game gave it, the same shadow at lower precision; back to the game's size above low.
    // A size the game wrote meanwhile is its newer word: it stays, and the light is no longer ours to give back
    const low = e.mod.has('gfx.lightShadows') && e.mod.get('gfx.lightShadows').value() === 'low';
    for (const [l, h] of halved) if (l.shadow.mapSize.x !== h.now) halved.delete(l);
    if (low) { for (const l of all) if (l.castShadow && !halved.has(l)) { const was = l.shadow.mapSize.x, now = Math.max(64, was >> 1); if (now < was) { resize(l, now); halved.set(l, { was, now }); } } }
    else for (const l of [...halved.keys()]) fullSize(l);
  };
  const giveBack = l => { if (!idled.delete(l)) return; if (!l.shadow.autoUpdate) setLightShadowAutoUpdate(l, true); };
  const sync = () => { view.sync(); holdCast(); };
  const visitor = {
    enter(o) {
      if ((o.isDirectionalLight || o.isHemisphereLight || o.isAmbientLight) && o !== e.gfx.lights?.sun && !o.userData.fixedCount && !engineOwner(o) && placeholderOn(e, o))
        warnOnce(() => fmt(o.isDirectionalLight ? ADDED_SUN : ADDED_FILL, { what: o.name ? o.type + ' ' + o.name : o.type }), 'game-light-adds-up');
      if (o.isRectAreaLight) loadAreaTables();
      if (!o.isPointLight && !o.isSpotLight) return;
      all.add(o);
      if (!o.userData.fixedCount && !engineOwner(o)) game.add(o);
    },
    leave(o) {
      if (noCast.delete(o)) o.castShadow = true;   // leaves as the game left it
      fullSize(o);   // at its own map size too
      all.delete(o); game.delete(o);
      giveBack(o);   // leaves as the game left it
    },
  };
  let view = sceneVisitor(e.scene, visitor);
  const stop = () => { view.remove(); for (const l of all) visitor.leave(l); };
  const count = (fn) => { view.sync(); let n = 0; for (const l of all) if (fn(l)) n++; return n; };
  e._runtime.budget?.metric('lights', () => count(l => isShown(l) && l.intensity > 0), { limit: MANY });
  e._runtime.budget?.metric('shadowLights', () => e.renderer.shadowMap.enabled ? count(l => isShown(l) && l.castShadow && l.intensity > 0) : 0);
  const maps = () => shadowMaps(e.renderer, e.scene);
  // a guide like the one for lights (nothing is cut at it): the sun and one point light (six maps) fit; a second shadowed point light, or one beside cascades,
  // is where the frame's triangles multiply (two of them took a 12 M triangle scene to 42 M) and nothing said so
  e._runtime.budget?.metric('shadowMaps', () => maps().reduce((n, m) => n + m.faces, 0), { limit: 7 });
  e._runtime.budget?.metric('shadowMapSize', () => maps().reduce((n, m) => Math.max(n, m.shadow.mapSize.x, m.shadow.mapSize.y), 0));
  e._gameLights = {
    rebind(scene) { stop(); view = sceneVisitor(scene, visitor); },
    /** The game's own point / spot lights (not a module's, not a pool's) */
    list() { view.sync(); return [...game]; },
    /** Every point / spot light in the scene, modules' and pools' too; a live set, for reading */
    all() { view.sync(); return all; },
    /** Catch up with what entered the scene and apply the shadows.lights hold: before a compile or a draw outside the loop, so a RectAreaLight has its
     *  tables first and the startup compile builds the lit programs for the castShadow and map sizes the frames will draw with (both are in three's light key) */
    sync,
    /** Before each render (loop.js): the hold, then the idle-shadow rule */
    frame() {
      sync();
      if (!o.on) return;
      for (const l of game) {
        if (!l.castShadow && !idled.has(l)) continue;
        if (budgeted.has(l)) continue;   // a shadow budget writes autoUpdate meanwhile: the idle rule waits
        const s = l.shadow;
        const opted = !patchOn('light-idle-shadow') || l.userData.idleShadow === false;
        if (idled.has(l)) {
          if (s.autoUpdate) { idled.delete(l); handed.add(l); }   // the game turned redraws on itself while idled: its light from now on
          else if (l.intensity > 0 || !l.castShadow || opted) giveBack(l);   // put back what was taken
        } else if (l.castShadow && l.intensity <= 0 && s.autoUpdate && !opted && !handed.has(l)) { setLightShadowAutoUpdate(l, false); idled.add(l); }
      }
    },
    /**
     * The one write path of shadow.autoUpdate for a shadow budget (render/shadows.js): the idle rule leaves the light alone while it is held, and release()
     * puts back what the game had, so the rule decides again from the light's intensity (no frozen shadow on a lit light)
     * @param {any} l @returns {{ draw(every: boolean): void, release(): void }}
     */
    holdShadow(l) {
      if (idled.delete(l)) setLightShadowAutoUpdate(l, true);   // a light the rule had stopped starts from the game's value: on (a game's own false stays)
      const was = l.shadow.autoUpdate;
      budgeted.set(l, was);
      return {
        draw: every => setLightShadowAutoUpdate(l, every),
        release: () => { if (budgeted.delete(l)) setLightShadowAutoUpdate(l, was); },
      };
    },
    /** Engine dispose: stop watching the scene and hand every idled light back (a light may outlive the engine in another scene) */
    dispose() { stop(); dropOwned(e, [o]); },
    /** Whether the engine holds this light's shadow redraw now (describe) */
    idled: l => idled.has(l),
    /** Whether a shadow budget holds it now (describe) */
    budgeted: l => budgeted.has(l),
  };
}
/** @internal Every point / spot light in the scene (a live set, for reading; empty before the watch starts): for modules, which do not reach into e._gameLights */
export function pointSpotLights(e) { return e._gameLights?.all() ?? EMPTY; }
const EMPTY = new Set();

notePatch('light-idle-shadow', "shadow.autoUpdate of the game's own shadow-casting point / spot lights: off while intensity is 0, back on when lit (core/scene/gameLights.js)",
  () => {}, { scope: 'objects in the scene', lost: 'a casting light at intensity 0 redraws its shadow map every frame, as in plain three.js' });
