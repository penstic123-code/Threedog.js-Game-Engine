// Zero-knob picture quality: mounts the effect pipeline the GPU allows (RenderPipeline + AO + upscaler + ray wheels) and runs it at the precision the engine's
// graphics settings ask for (the 'gfx.<name>' levels, engine/render/graphics.js; `settings()` below reads them every frame). The levels only change precision;
// who moves them is the player, a preset, or core's adaptive controller (core/scene/adaptive.js), never this class. Games only build a plain three scene (lights, meshes, materials).
// Two hardware paths (owner 12-09), not tiers: the ray path (ray hardware + DLSS Ray Reconstruction) lights every level with per-pixel ray-traced GI, ray shadows and
// reflections; the raster path is three's plain lighting (sky environment, sun shadow map / cascades, GTAO). Within a path the levels change precision only (render
// resolution, local lights with exact shading, ReGIR slots, shadow-map size), never the algorithm.
// Everything that changes at runtime is a uniform, a render-target size or a node switch, so a level change never recompiles materials. What does change what is compiled
// (the path, the upscaler) is a different Quality: engine.js builds the new one after disposing the old (switchQuality).
import RenderPipeline from 'three/src/renderers/common/RenderPipeline.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { pass, mrt, output, specularColorBlended, vec3, vec4, uniform, rtt, Fn } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { native } from './addon.js';
import { getRTUniforms, rtSegmentShadow } from './rtNodes.js';
import { upscale, upscaleMRT, QUALITY_RATIOS, renderSizeOf } from './upscale/UpscaleNode.js';
import { NativeLighting } from './lighting.js';
import { createRestir } from './restir.js';
import { setRegirLevers, describeRegir, describeEmitters, describeIgnoredNodes, updateRaytracingScene } from './raytracing.js';
import { lightStoreOf, LIGHT_JUMP } from './lightStore.js';
import { createRTGI } from './wheels/rtGI.js';
import { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter, DoubleSide, PerspectiveCamera, OrthographicCamera } from 'three/webgpu';
import * as TSL from 'three/tsl';
import { exposureState, exposureNode, AUTO_EXPOSURE } from '../../engine/render/exposureCore.js';
import { ev100ToExposure } from '../../engine/render/units.js';
import { indirectAO } from '../../engine/render/aoCore.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { sceneVisitor } from '../../engine/core/scene/sceneDelta.js';
import { setFramePass, framePassOf } from '../../engine/render/passCompile.js';
import { LEVELS, PRESETS, POINT_LEVELS, levelIn } from '../../engine/render/graphics.js';
import { SUN_MAP } from '../../engine/render/shadows.js';

// What each level of a graphics point turns into here: precision levers only, the same on both paths.
// lights (gfx.lightShadows): how many shadow-casting local lights keep exact shading + shadow map (the rest of the many lights are clustered, or ReSTIR's on the ray path,
// see lighting.js); the slots are allocated for the card's ceiling when the scene is prepared, the level only moves how many are used.
// regir (gfx.gi): slots per cell of the ReGIR grid (regir.js; candidates for ReSTIR and hit shading's RIS drawn from the cell around the point). The buffer is made for the
// ceiling's count once, so a level change only changes a uniform. Whether the grid runs at all is the regir option (auto: above REGIR_MIN_LIGHTS local lights).
// cache (gfx.gi): the ray path's radiance cache (radianceCache.js, the light past rtGI's traced bounce): scale = cell fineness (a visible cell is about 1 / scale of its
// distance wide), down = one update path per down x down pixels up to the level's 1080p paths count. radianceCache.js sizes the table for the densest level's
// down (CACHE_TABLE_DOWN), not the window: a resize and a level change keep it, with no rebuild and no shader compile.
// The sun's shadow-map size is the browser's table too (render/shadows.js SUN_MAP, gfx.shadows).
// One row per level the point has (gfx.lightShadows: low, high; gfx.gi: low, medium, high); a card's ceiling is held at the point's top level (levelCap)
const LIGHTS = { low: 4, medium: 8, high: 16 };
const REGIR = { low: 64, medium: 128, high: 256 };
const CACHE = { low: { scale: 25, down: 8 }, medium: { scale: 35, down: 6 }, high: { scale: 50, down: 4 } };
/** The level the card holds a point at: its ceiling, but never above the top level the point declares (the buffers are not made bigger than the point can ever use) */
const levelCap = (ceiling, point) => { const top = POINT_LEVELS[point].at(-1); return LEVELS.indexOf(ceiling) > LEVELS.indexOf(top) ? top : ceiling; };
const CACHE_TABLE_DOWN = Math.min(...Object.values(CACHE).map(c => c.down));
// the levels each point declares are the engine's (POINT_LEVELS, render/graphics.js): a level a preset names that the point lacks lands on its nearest
/** The settings of a preset of the engine's table (render/graphics.js PRESETS): { shadows, lightShadows, gi, renderScale }, what Quality reads. Tools and tests that have no engine pass this. @param {string} name */
export function presetSettings(name) {
  const p = PRESETS[name];
  if (!p) throw codedError('native-quality-option', `quality: unknown preset '${name}' (expected ${Object.keys(PRESETS).join(' | ')})`);
  return { ...Object.fromEntries(Object.entries(POINT_LEVELS).map(([k, lv]) => [k, levelIn(p, k, lv)])), renderScale: p.renderScale ?? 1 };
}
// the 'ao' effect's defaults (render/fx/ao.tsl.js), for a Quality that has no engine to ask
const HIGH = presetSettings('high');   // a Quality with no settings source (a tool, the scoreboard) runs the top preset
const AO_DEFAULTS = { radius: 1, intensity: 1, resolutionScale: 1 };

// The two hardware paths: what algorithm lights the picture, the same on every level of the path.
// rays: per-pixel ray-traced GI (wheels/rtGI.js) is the whole indirect light, ray shadows and reflections, ReSTIR for many local lights; no screen-space AO (the GI rays
//   already carry the occlusion, AO on top would darken it twice); needs DLSS Ray Reconstruction, the denoiser of the per-pixel light.
// raster: three's plain lighting: scene.environment (sky PMREM), the sun's shadow map, GTAO on the indirect light (engine/render/aoCore.js); Quality builds no GI here,
//   but a game's GI volumes (engine.gfx.gi: the probe brick pool read through one GIPoolLight, engine/render/gi.js) light the materials on this path as in the browser.
//   the sun's cascades are the engine's (render/shadows.js sunPolicy), not decided here.
// shortcut: a GPU with ray hardware but no Ray Reconstruction takes the raster path (per-pixel GI without a denoiser is grain), upgrade with the engine's own TSL denoiser (GI foundation design §5)
const PATHS = {
  rays:   { rtShadow: true,  rtSpecular: true,  restir: true,  ao: false },
  raster: { rtShadow: false, rtSpecular: false, restir: false, ao: true },
};
// The highest level the card's video memory holds (the ReGIR and light slots are allocated for it): below 3000 MB low, 6000 medium, 10000 high, else ultra.
// This is also the preset a native card starts on (devicePreset); a level above it is held at it, a card that small cannot hold the bigger buffers
const VRAM_LEVELS = [[3000, 'low'], [6000, 'medium'], [10000, 'high']];
const vramLevel = mb => VRAM_LEVELS.find(([lim]) => mb < lim)?.[1] ?? 'ultra';
// Choose only the initial base. Explicit game options and player settings still win.
// Below the high memory tier do not allocate a ray pipeline just because RR exists.
export const defaultRays = ({ vramMB, software }) => !software && Number.isFinite(vramMB) && ['high', 'ultra'].includes(vramLevel(vramMB));
const RES = ['quality', 'balanced', 'performance'];   // the upscaler's render-resolution presets, best first
// renderScale is a share (0.5 to 1) of the best preset's render fraction: 1 draws at 1 / QUALITY_RATIOS.quality of the window, 0.75 at half of it
const BEST_FRACTION = 1 / QUALITY_RATIOS.quality;
const presetForShare = share => RES.reduce((best, r) => Math.abs(1 / QUALITY_RATIOS[r] - share * BEST_FRACTION) < Math.abs(1 / QUALITY_RATIOS[best] - share * BEST_FRACTION) ? r : best);
const _v2 = new Vector2();
const VENDORS = { 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel', 0x1414: 'Microsoft' };

// A change of the sun between two frames that counts as "the lighting jumped" (the temporal caches start over, _onLightingJump): LIGHT_JUMP of its colour (lightStore.js, the same
// rule as for every other light), or 5 degrees. A time of day that runs at any watchable speed moves far less per frame; a light that is switched moves all of it.
const LIGHT_JUMP_COS = Math.cos(5 * Math.PI / 180);

/** Capabilities of the adapter the renderer runs on: the path it can run, the upscalers it has, the highest level its memory holds, and why. */
function probeCaps(renderer, { rt = true } = {}) {
  const a = native.queryAdapter();
  const up = renderer.info.upscale;
  const caps = {
    adapter: renderer.backend.adapter,
    vendor: VENDORS[a.vendorId] || `0x${a.vendorId.toString(16)}`,
    vramMB: a.vramMB,
    software: a.software,
    rayQuery: rt && !!renderer.backend.raytracingSupported,   // rt: false = ray tracing turned off by the game or the player, same as a GPU without it
    dlss: !!up.dlss, dlssRR: !!up.dlssRR, fsr3: !!up.fsr3,
  };
  caps.path = caps.rayQuery && caps.dlssRR ? 'rays' : 'raster';
  caps.ceiling = vramLevel(caps.vramMB);
  const why = !caps.rayQuery ? (rt ? 'no rayQuery' : 'ray tracing off') : !caps.dlssRR ? 'no DLSS-RR' : null;
  caps.why = `${caps.adapter} (${caps.vendor}), ${caps.vramMB}MB: ${why ? `raster path (${why})` : 'ray path'}, levels up to ${caps.ceiling}`;
  return caps;
}

/** The upscaler method a path runs: the ray path's is fixed (Ray Reconstruction), else the one asked for, 'auto' the best the card has (null: none); a method the card lacks throws native-quality-unsupported. */
function pickUpscaleMode(c, want) {
  if (!['auto', 'off', 'dlss', 'fsr3'].includes(want)) throw codedError('native-quality-option', `quality: unknown upscaler '${want}' (expected auto | off | dlss | fsr3)`);
  if (c.path === 'rays') return 'dlss-rr';
  if (want !== 'auto' && want !== 'off' && !c[want]) throw codedError('native-quality-unsupported', `quality: upscaler '${want}' is not available on ${c.adapter} (${c.why})`);
  if (want === 'off') return null;
  if (want !== 'auto') return want;
  return c.dlss ? 'dlss' : c.fsr3 ? 'fsr3' : null;
}

const UPSCALER_NAMES = { dlss: 'DLSS', fsr3: 'FSR 3' };
const UPSCALER_CHAIN = ['dlss', 'fsr3'];   // best first, then none: a request the card cannot run falls to the next one that it can

/**
 * What a request for { rt, upscaler } runs on this card, worked out without building anything: { method: { rt, upscaler }, notes }. method is the pair a Quality is built with (the request, fallen back
 * along the chain): rt is true only where the ray path can run (ray hardware and DLSS Ray Reconstruction), upscaler is 'auto' on the ray path (it always runs Ray Reconstruction) and else the first of
 * the asked one, FSR 3, none that the card has ('auto' is the best it has). Every step down is a note { point, asked, got, why }: the points keep what the player asked for (never rewritten),
 * describe().renderer.method says what runs and why. An unknown upscaler name is not a fallback but a mistake: it throws native-quality-option.
 * @param {any} renderer @param {{ rt: boolean, upscaler: string }} want
 */
export function resolveMethod(renderer, { rt, upscaler }) {
  if (!['auto', 'off', 'dlss', 'fsr3'].includes(upscaler)) throw codedError('native-quality-option', `quality: unknown upscaler '${upscaler}' (expected auto | off | dlss | fsr3)`);
  const caps = probeCaps(renderer), notes = [], rays = !!rt && caps.path === 'rays';
  if (rt && !rays) notes.push({ point: 'render.rayTracing', asked: true, got: false, why: !caps.rayQuery ? `no ray tracing hardware on ${caps.adapter}` : `no DLSS Ray Reconstruction on ${caps.adapter}, which the ray path needs` });
  if (rays) {
    if (upscaler !== 'auto' && upscaler !== 'dlss') notes.push({ point: 'render.upscaler', asked: upscaler, got: 'dlss-rr', why: 'the ray path always runs DLSS Ray Reconstruction' });
    return { method: { rt: true, upscaler: 'auto' }, notes };
  }
  let up = upscaler;
  if (up === 'auto') up = UPSCALER_CHAIN.find(n => caps[n]) ?? 'off';
  else if (up !== 'off') {
    const got = UPSCALER_CHAIN.slice(UPSCALER_CHAIN.indexOf(up)).find(n => caps[n]) ?? 'off';
    if (got !== up) notes.push({ point: 'render.upscaler', asked: up, got, why: `${UPSCALER_NAMES[up]} is not available on ${caps.adapter}` });
    up = got;
  }
  return { method: { rt: false, upscaler: up }, notes };
}

/**
 * What the settings menu offers for the two method points (render/graphics.js defineMethodPoints): per key a function giving [{ value, why? }], why = this card cannot run it. Read when the menu draws.
 * draw: true = the game draws its own picture, so nothing but the plain value is on offer. @param {any} renderer @param {{ draw?: boolean }} [o]
 */
export function methodChoices(renderer, { draw = false } = {}) {
  const caps = probeCaps(renderer), own = 'the game draws its own picture (createEngine({ draw })), there is no render path to pick';
  const ask = (ok, why) => (!draw && ok ? {} : { why: draw ? own : why });
  return {
    rayTracing: () => [{ value: false }, { value: true, ...ask(caps.path === 'rays', !caps.rayQuery ? `no ray tracing hardware on ${caps.adapter}` : `no DLSS Ray Reconstruction on ${caps.adapter}`) }],
    upscaler: () => [{ value: 'auto', ...ask(true) }, { value: 'off' }, ...UPSCALER_CHAIN.map(n => ({ value: n, ...ask(caps[n], `${UPSCALER_NAMES[n]} is not available on ${caps.adapter}`) }))],
  };
}

/** The preset a card starts on: the highest level its memory holds (the browser-side guess is render/graphics.js deviceDefaults; once the card is known the engine's points are rebased on this). @param {{ ceiling: string }} caps */
export const devicePreset = caps => caps.ceiling;

/** The error for a game camera `src` whose projection differs from the pipeline's camera `c`. */
function cameraTypeError(c, src) {
  return codedError('native-quality-camera-type', `Quality draws through a ${c.type}; the game camera is a ${src.type}. A pipeline built for one projection cannot take the other: create the engine with the camera type it will keep`);
}

export class Quality {
  /** @param {{settings?: (() => Record<string, any>) | null, upscaler?: string, log?: boolean, rt?: boolean, restir?: string, exposure?: { ev100?: number }, exposureSource?: (() => any) | null, shadowSwitch?: boolean}} opts
   *  shadowSwitch: true (default, a bare Quality: tools, the scoreboard) turns renderer.shadowMap.enabled on while it lives and puts it back; the engine passes false, its shadows.enabled point owns the switch and Quality only reads the flag (no shadow map on the raster path, no shadow ray on the ray path);
   *  settings: the graphics levels now, read every frame: { shadows, lightShadows, gi (levels of those points: low | medium | high | ultra), renderScale (a share, 0.5 to 1) }; a missing key runs at the point's top level.
   *  engine.js passes the engine's own points (engine.gfx.quality); a bare Quality (a tool, the scoreboard) gives none and gets the 'high' preset, or presetSettings(name) for another;
   *  upscaler: 'auto' (default: DLSS, else FSR3, else none) | 'off' | 'dlss' | 'fsr3' (a method, not a precision: the ray path always uses DLSS Ray Reconstruction); a method the card lacks throws native-quality-unsupported;
   *  rt: false turns ray tracing off (the raster path: three's plain lighting);
   *  restir: 'auto' (on when the scene has more local lights than the level's analytic slots on the ray path) | 'on' | 'off' | 'reference' (ReSTIR's lights, brute force with a shadow ray per light: for comparing images);
   *  restirSpatial: ReSTIR's spatial reuse, 'biased' (default; cheapest, darkens pixels next to thin occluders) | 'unbiased' (up to 11 visibility rays per pixel, about +0.4 ms at 1280x720; noisier with many lights; restir.js tsl_rsSpatial);
   *  regir: 'auto' (the ReGIR grid runs when there are more than REGIR_MIN_LIGHTS local lights) | 'on' (whatever the light count: tests, calibration) | 'off';
   *  exposure: { ev100 }: a fixed exposure in EV100 (engine/render/units.js: multiplier = UNIT / (1.2 * 2^EV100), clear sun is 15) that replaces the metering (an authored exposure; the fixed look of tools and the lighting gate). renderer.toneMappingExposure stays a trim on top of either, as in three.
   *  exposureSource: the engine's 'autoExposure' effect as a function ({ key, speedUp, speedDown, min, max, pivot, keepDark, keepBright, areas? } read every frame, or null = the effect is off and exposure stays 1): the one owner of auto exposure, the same effect the browser runs
   *  (histogram metering, centre weighted, darkest / brightest tenth dropped, compensation curve: engine/render/exposureCore.js). No source (a bare Quality, the scoreboard): the effect's own defaults, exposureCore.js AUTO_EXPOSURE;
   *  clock: the picture's time `{ time, dt }` in seconds (the engine passes { get time() { return engine.time.now('ambient'); } }; the object is read live): auto exposure adapts on it, so it holds still while a still freeze does; needed unless exposure.ev100 is given */
  constructor(renderer, { settings = null, upscaler = 'auto', log = true, holdShadow = null, rt = true, restir = 'auto', restirSpatial = 'biased', regir = 'auto', exposure = {}, exposureSource = null, clock = null, aoSource = null, shadowSwitch = true } = {}) {
    const { ev100 = null } = exposure;
    const fixed = ev100 === null ? null : ev100ToExposure(ev100);   // the multiplier every reader below uses
    if (ev100 !== null && !Number.isFinite(ev100)) throw codedError('native-quality-option', `quality: exposure wants { ev100: a finite EV100 }, got ${JSON.stringify(exposure)}`);
    this.exposureOpt = { ev100, fixed };
    if (fixed === null && !(clock && Number.isFinite(clock.time))) throw codedError('native-quality-clock', `new Quality(renderer, { clock }): auto exposure adapts on the picture's clock, pass clock: { time } (the engine's ambient time, engine.time.now('ambient'); a tool may pass { get time() { return performance.now() / 1000; } }) or exposure: { ev100 }`, TypeError);
    this.clock = clock;
    this._ownsShadowSwitch = shadowSwitch;
    this.settingsSource = settings ?? (() => HIGH);
    // what the engine's 'ao' post effect asks for ({ radius, intensity, resolutionScale }, or null = no AO): the one owner of the AO knobs, the same effect the browser runs.
    // No source (a bare Quality, the scoreboard): the effect's own defaults
    this.aoSource = aoSource ?? (() => AO_DEFAULTS);
    // what the engine's 'autoExposure' effect asks for (its params, or null = off), read every frame by _syncExposure; no source: the effect's own defaults
    this.exposureSource = exposureSource ?? (() => AUTO_EXPOSURE);
    this._expAreas = null;
    this._postBuild = null;
    this._baseOutputNode = null;
    this.renderer = renderer;
    this._was = { shadowMap: renderer.shadowMap.enabled, lighting: renderer.lighting, raytracing: renderer.raytracing, engineGI: renderer.engineGI, fogRayVisibility: renderer.fogRayVisibility };   // what dispose() puts back
    this.log = log;
    this._holdShadow = holdShadow;       // the engine's one writer of a light's shadow.autoUpdate (core/scene/gameLights.js holdShadow); a bare Quality (a tool) has none and writes the flag itself
    if (!['auto', 'on', 'off', 'reference'].includes(restir)) throw codedError('native-quality-option', `quality: unknown restir '${restir}' (expected auto | on | off | reference)`);
    this.restirOpt = restir;
    if (!['biased', 'unbiased'].includes(restirSpatial)) throw codedError('native-quality-option', `quality: unknown restirSpatial '${restirSpatial}' (expected biased | unbiased)`);
    this.restirSpatial = restirSpatial;
    if (!['auto', 'on', 'off'].includes(regir)) throw codedError('native-quality-option', `quality: unknown regir '${regir}' (expected auto | on | off)`);
    this.regirOpt = regir;
    this.restirOn = false;
    this.restir = null;                  // the ReSTIR passes once mounted (see _setupLighting / _setupPipeline)
    this.scenePass = null;               // the pipeline's scene pass once mounted (frame generation tags its depth and velocity)
    this.restirWhy = 'not checked yet';
    this._warm = 2;                      // frames that run every switchable pass once (see _apply)
    this.restirActive = null;            // the runtime switch (null until the first _apply)
    this._restirFits = true;             // the render size is inside the ReSTIR buffers (render() re-checks each frame; outside = the lights go clustered)
    // what this wrote on the game's own objects, put back by dispose(). shadows: light -> { hold } (a light whose map it froze for the ray path)
    this._written = { shadows: new Map(), pool: null };
    this.content = { changes: 0, last: null };   // describe(): what contentChanged() re-decided
    this.caps = probeCaps(renderer, { rt });
    this.upscaleMode = pickUpscaleMode(this.caps, upscaler);
    this._resNotch = 0;                  // notches core's adaptive controller took the render resolution down (resolutionStep)
    this._lv = this._readLevels();
    this._sig = '';
    this.prepared = false;
    this._disposed = false;
    this._aoNodes = null;
    this._lastDecidedScene = null;
    // Ray code is compiled into materials only when the GPU can use it. The fog reads ray visibility whenever the ray path is on, with the local lights' rays.
    this._fogRay = null;
    if (this.caps.path === 'rays') {
      this._writeRaytracing(0.5);
      this._fogRay = {
        segment: rtSegmentShadow,
        // metres the fog volume covers by default with ray visibility (the fog option `distance` wins; the module's own default is 96): measured at 1080p within the 1 ms budget (colonnade 0.197 ms, 16 lamps 0.772 ms)
        defaultDistance: 160,
      };
      this.renderer.fogRayVisibility = this._fogRay;
    }
  }

  /** The one writer of renderer.raytracing (what the materials compile ray code for, the ray path only); the gates are written only in _apply, the GI wheel in _setupGI. */
  _writeRaytracing(sunAngularSize) {
    this.renderer.raytracing = { shadows: true, reflections: true, sunAngularSize };
  }

  /** The upscale node of the pipeline (null without an upscaler): frame generation reads its camera jitter. */
  get upscaler() { return this._upscale ?? null; }
  /** The render-resolution preset in force: the one renderScale asks for, pressed down by the notches auto quality took. */
  get res() { return RES[Math.min(RES.length - 1, RES.indexOf(presetForShare(this._lv.renderScale)) + this._resNotch)]; }
  /** The levers in force: what the graphics levels turn into on this card, and the algorithm of its path. */
  get levers() {
    const l = this._lv, cap = lv => LEVELS.indexOf(lv) > LEVELS.indexOf(this.caps.ceiling) ? this.caps.ceiling : lv;
    return { shadow: SUN_MAP[l.shadows], lights: LIGHTS[cap(l.lightShadows)], regir: REGIR[cap(l.gi)], cache: CACHE[cap(l.gi)], ...PATHS[this.caps.path] };
  }
  /** The levels the settings source gives now, a missing point at its top level and a level the point lacks at its nearest (render/graphics.js levelIn). */
  _readLevels() {
    const s = this.settingsSource();
    return { ...Object.fromEntries(Object.entries(POINT_LEVELS).map(([k, lv]) => [k, levelIn(s, k, lv)])), renderScale: s.renderScale ?? 1 };
  }
  /** The compile-time ceiling of the slots the scene is prepared with: the level the card holds (caps.ceiling) */
  get _maxLevers() { return { lights: LIGHTS[levelCap(this.caps.ceiling, 'lightShadows')], regir: REGIR[levelCap(this.caps.ceiling, 'gi')] }; }

  /** Build everything that depends on the scene: GI wheel, ray wheels, pipeline. Call once the scene has its content, before the first render.
   *  The pipeline draws from a camera of its own (this.camera), kept equal to the game's every frame (see _syncCamera), so the game may swap its camera later. */
  async prepare(scene, camera) {
    if (this.prepared) return;
    const r = this.renderer;
    this.scene = scene;
    this.camera = camera.isOrthographicCamera ? new OrthographicCamera() : new PerspectiveCamera();
    this.camera.matrixWorldAutoUpdate = false;   // its world matrix is the game camera's, copied in
    this._syncCamera(camera);
    this._preparedAt = r.info.frame;
    if (this._ownsShadowSwitch) r.shadowMap.enabled = true;   // the raster path draws shadow maps; on the ray path no material sets a shadow node up (raytracing.js setupRayShadow), so none is drawn
    const sunSize = scene.userData.sunAngularSize;
    if (r.raytracing && sunSize !== undefined) this._writeRaytracing(sunSize);

    this._setupLighting(scene);
    this._setupGI(scene);
    this._setupPipeline(scene, this.camera);
    this._lastDecidedScene = scene;
    this._watchScene(scene);
    this.prepared = true;
    this._apply();
  }

  /** Watch the drawn scene for content the decisions read. A plain scene.add tells nobody, and a game that loads its model and lights after the first frame
   *  (prepare runs on the first drawable frame, often an empty scene) kept the decisions of the empty scene. Only what can change a decision marks the scene:
   *  a light (the light road), any mesh while the ray path has no GI wheel. Not seen: castShadow switched on an
   *  object already in the scene (call contentChanged() then). */
  _watchScene(scene) {
    this._watch?.remove();
    const note = o => {
      if (o.isLight || (o.isMesh && this.caps.path === 'rays' && !this.renderer.engineGI)) this._contentDirty = true;
    };
    this._watch = sceneVisitor(scene, { enter: note, leave: o => { if (o.isLight) this._contentDirty = true; } });
    this._watch.sync();   // the walk of what is there now: prepare / the re-decision just read it
    this._contentDirty = false;
  }

  /** Copy the game camera's pose and lens into the pipeline's camera. Not Camera.copy: that clones children and userData every frame. */
  _syncCamera(src) {
    const c = this.camera;
    if (c.isPerspectiveCamera !== !!src.isPerspectiveCamera) throw cameraTypeError(c, src);
    src.updateWorldMatrix(true, false);
    c.matrix.copy(src.matrix);
    c.matrixWorld.copy(src.matrixWorld);
    c.matrixWorldInverse.copy(src.matrixWorldInverse);
    src.matrixWorld.decompose(c.position, c.quaternion, c.scale);
    c.layers.mask = src.layers.mask;
    c.near = src.near; c.far = src.far; c.zoom = src.zoom;
    if (c.isPerspectiveCamera) { c.fov = src.fov; c.aspect = src.aspect; c.focus = src.focus; c.filmGauge = src.filmGauge; c.filmOffset = src.filmOffset; }
    else { c.left = src.left; c.right = src.right; c.top = src.top; c.bottom = src.bottom; }
    c.view = src.view ? { ...src.view } : null;
    c.updateProjectionMatrix();
  }

  /** The game swapped its camera (engine.camera = c). Checked at once so a camera of the wrong projection fails at the assignment, not in the middle of a frame; the pose and lens are copied each frame by render(). */
  setCamera(camera) {
    if (this.prepared && this.camera.isPerspectiveCamera !== !!camera.isPerspectiveCamera) throw cameraTypeError(this.camera, camera);
  }

  /** Many local lights: mount NativeLighting (clustered + the level's analytic slots). Decided here, so no material recompiles later.
   *  Re-run by contentChanged(): the clustered road can still be mounted late; ReSTIR cannot (it is in the scene pass's MRT and the pipeline), so a ReSTIR that is
   *  newly wanted is only reported in restirWhy. Returns what changed: { lighting, restirMissed }. */
  _setupLighting(scene) {
    // compile-time decisions use the allocation of the card's ceiling: ReSTIR starts from its slots, the clustered road is mounted when the lowest level (the least slots a
    // level can use) has fewer analytic slots than the scene has local lights (the live count is a runtime lever: _apply)
    const k = this._maxLevers.lights, kMin = LIGHTS.low;
    let local = 0;
    const pool = scene.userData.lightPool;
    scene.traverse(o => { if ((o.isPointLight || o.isSpotLight) && !o.userData.lightPoolReal) local++; });   // pool sources count as lights, its few real lights do not
    if (pool) local += pool.count;
    // ReSTIR: compile-time structure like the ray code, so decided once. It needs Ray Reconstruction (the denoiser) and ray hardware: the ray path, every level.
    const can = this.caps.path === 'rays';
    const want = this.restirOpt === 'auto' ? local > k : this.restirOpt !== 'off';
    if (want && !can && this.restirOpt !== 'auto') throw codedError('native-quality-unsupported', `quality: restir '${this.restirOpt}' needs the ray path (ray hardware with DLSS Ray Reconstruction; ${this.caps.why})`);
    const out = { lighting: false, restirMissed: false };
    if (this.prepared) {
      out.restirMissed = want && can && !this.restirOn;
      if (out.restirMissed) this.restirWhy = `off: ${local} local lights (analytic slots ${k}) appeared after the pipeline was prepared; ReSTIR is mounted only by prepare()`;
    } else {
      this.restirOn = want && can;
      this.restirWhy = this.restirOn ? `on: ${local} local lights (analytic slots ${k}), up to ${this.caps.ceiling}` : want ? 'off: needs the ray path (Ray Reconstruction)' : this.restirOpt === 'off' ? 'off: disabled by the caller' : `off: ${local} local lights <= ${k} analytic slots`;
    }
    if (this.lighting || (local <= kMin && !this.restirOn)) return out;   // few enough for three's plain per-light shading
    const focus = new Vector3();
    this.lighting = new NativeLighting({ analyticSlots: this.levers.lights, maxSlots: this._maxLevers.lights, focus });
    this.lighting.restirCompiled = this.restirOn;   // the ReSTIR switch is in the shaders from the start (level changes then never recompile); _apply flips it
    this._focus = focus;
    this.renderer.lighting = this.lighting;
    out.lighting = true;
    return out;
  }

  /** Whether the lighting changed at once since the last call (render() then calls _onLightingJump): the sun's colour by more than LIGHT_JUMP of itself, its direction by more than LIGHT_JUMP_COS,
   *  the light count, or a lamp switched, dimmed or recoloured at once (a step of the scene's light store, LightStore.steps: confirmed one frame late, flicker and fades never count).
   *  Reads what updateRaytracingScene just wrote (the values the rays shade with). Each frame is compared with the frame before it, not with the state at the last
   *  restart: a time of day that runs smoothly never adds up to a jump, and the caches follow it. */
  _lightingJumped() {
    const u = getRTUniforms(), sun = u.sunColor.value, dir = u.sunDir.value, n = u.lightTotal.value, steps = lightStoreOf(this.scene).steps;
    const last = this._giLit ??= { sun: sun.clone(), dir: dir.clone(), n, steps, first: true };
    const scale = Math.max(sun.length(), last.sun.length());
    const jumped = !last.first && (n !== last.n || steps !== last.steps || (scale > 0 && (sun.distanceTo(last.sun) > LIGHT_JUMP * scale || (sun.lengthSq() > 0 && last.sun.lengthSq() > 0 && dir.dot(last.dir) < LIGHT_JUMP_COS))));
    last.sun.copy(sun); last.dir.copy(dir); last.n = n; last.steps = steps; last.first = false;
    return jumped;
  }

  /** The engine's GI for the scene's content, the ray path only: the per-pixel rtGI wheel (renderer.engineGI, read by the lighting model, raytracing.js engineIndirect).
   *  It does not depend on the scene's size or layout (no probe grid to place), so it is made once and kept while the scene has meshes. The raster path has no
   *  engine GI: three's environment, sun shadow and GTAO light it. Returns 'none' | 'kept' | 'built' | 'dropped' ('built' / 'dropped' change what materials compile:
   *  they must be rebuilt). Synchronous: content a game adds after start is re-decided in the frame that sees it (render: _contentDirty -> contentChanged ->
   *  flushContent), and that frame must not wait on anything a stepped frame loop never gets to run (a module load needs the event loop). */
  _setupGI(scene) {
    if (this.caps.path !== 'rays') return 'none';
    let anyMesh = false;
    scene.traverseVisible(o => { anyMesh ||= !!o.isMesh; });
    const r = this.renderer;
    if (!anyMesh) {
      if (!r.engineGI) return 'none';
      if (r.engineGI !== this._was.engineGI) r.engineGI.perPixel?.dispose?.();   // only the wheel this Quality built is its to free
      r.engineGI = null;
      return 'dropped';
    }
    if (r.engineGI) return 'kept';
    r.engineGI = { set: 'rays', perPixel: createRTGI() };
    return 'built';
  }

  /** The lighting jumped (_lightingJumped): every cache that holds light of the old lighting starts over. Today those are the temporal ones, ReSTIR's reservoirs
   *  the upscaler's history (Ray Reconstruction denoises the per-pixel GI over frames) and the surface-hashed radiance cache (radianceCache.js). */
  _onLightingJump() {
    this.restir?.reset();
    this._upscale?.resetHistory();
    this.renderer.engineGI?.perPixel?.cache?.clear();
  }

  _setupPipeline(scene, camera) {
    const r = this.renderer;
    const pipeline = new RenderPipeline(r);
    const scenePass = pass(scene, camera);
    scenePass.renderTarget.name = 'scene';   // describe().frame 里的 pass 名
    setFramePass(r, scenePass);   // 预编译（启动与 engine.gfx.prepare）按这个 pass 的目标/MRT/上下文编，和真正画的管线同键（engine/render/passCompile.js）
    this.scenePass = scenePass;              // 帧生成从这里取深度和速度（framegen.js），同一条管线不另画
    const extra = {};
    // ReSTIR shades the lights from the G-buffer: the RR guides already carry albedo, normal + roughness and velocity, f0 is the one thing it adds
    // Pack RGB transmission into three unused guide alphas instead of allocating
    // a full-resolution color target. The guide RGB stays on the opaque surface.
    if (this.restirOn) extra.f0 = vec4(specularColorBlended, Fn(builder => builder.material.isSheetFilter ? output.b : output.a)());
    // The scene pass's MRT belongs to Quality alone: output + what the upscaler needs + what ReSTIR reads.
    const sceneMRT = this.upscaleMode ? upscaleMRT(this.upscaleMode, extra) : mrt({ output, ...extra });
    // under ReSTIR the guides are the G-buffer it shades: blended surfaces off it (lighting.js offGBuffer, lit by the roads instead) do not write them (NativeBackend)
    if (this.restirOn) sceneMRT.opaqueGuides = true;
    sceneMRT.raySheets = true;
    scenePass.setMRT(sceneMRT);
    // Lock scenePass.setMRT so external effects cannot clobber Quality's MRT attachments.
    scenePass.setMRT = () => { throw codedError('native-post-conflict', 'Quality owns scenePass MRT on native; pass createEngine({ draw }) to build a custom scene MRT'); };
    const beauty = scenePass.getTextureNode('output');
    // lights shaded by ReSTIR (radiance at render resolution, written after the scene pass) join the beauty before GI
    let lit = beauty.rgb;
    if (this.restirOn) {
      const size = r.getDrawingBufferSize(new Vector2()), ratio = Math.min(...Object.values(QUALITY_RATIOS));
      this.restir = createRestir({ scenePass, camera, maxSize: [Math.ceil(size.width / ratio), Math.ceil(size.height / ratio)], mode: this.restirOpt === 'reference' ? 'reference' : 'restir', spatial: this.restirSpatial });
      const weight = vec3(...['albedo', 'specularAlbedo', 'f0'].map(name => scenePass.getTextureNode(name).a));
      lit = lit.add(this.restir.node.rgb.mul(weight));
    }
    // Ambient occlusion on the indirect light only: the shared setup (engine/render/aoCore.js says why: a depth / normal prepass, GTAO, its denoise and
    // builtinAOContext on the scene pass, so the lighting model multiplies only its indirect diffuse / specular). The raster path's AO; the ray path gates it off (PATHS).
    // Measured on the bedroom (RTX 5060 laptop, 200 frames): prepass 0.03 ms + denoise 0.1-0.3 ms GPU on low / medium, so the cheaper-looking
    // alternative (last frame's AO reprojected by velocity) is not worth its ghosting at disocclusions and the velocity it needs on the non-upscaled path.
    // shortcut: the software adapter (WARP) fails to create the denoise pipeline (cause not investigated), so it gets the raw AO; look into it if a software adapter ever matters
    // radius / intensity / resolution come from the engine's 'ao' effect (aoSource, applied every frame by _syncAO); GTAO's other knobs stay at three's defaults, as in the browser
    this._aoStrength = uniform(1);
    const aoSet = indirectAO(scene, camera, { tsl: TSL, three: { NodeMaterial, DoubleSide }, pass, gtao: ao, denoise: this.caps.software ? null : denoise, strength: this._aoStrength });
    const { prePass, gtao } = aoSet;
    prePass.renderTarget.name = 'aoPrePass';
    this._aoDenoised = aoSet.map;
    this._aoDenoised.renderTarget.name = 'aoDenoise';
    this._aoNodes = aoSet.nodes;
    this._aoSet = aoSet;   // its setScale follows the upscaler's ratio (_applyScale)
    scenePass.contextNode = aoSet.context;
    // Lock scenePass.contextNode so external post effects cannot overwrite indirectAO.
    Object.defineProperty(scenePass, 'contextNode', {
      configurable: true,
      enumerable: true,
      get: () => aoSet.context,
      set() { throw codedError('native-post-conflict', 'Quality owns scenePass.contextNode (indirectAO) on native; pass createEngine({ draw }) to own the scene pass'); },
    });
    this._aoPrePass = prePass;
    this._gtao = gtao;
    this._aoWanted = !!this.aoSource();   // _syncAO keeps it current each frame
    this._aoRes = 1;
    // The composite pass exists only where it adds something to the scene pass's output: ReSTIR's light. Without it, the upscaler,
    // the exposure meter and the output read the scene pass's output directly.
    const composite = this.restirOn ? vec4(lit, beauty.a) : null;
    // 合成结果画在渲染分辨率的目标里（比例由 _applyScale 跟着放大档位走），放大节点吃它而不是场景通道的 output
    if (composite) {
      this._composite = rtt(composite, null, null, { resolutionScale: 1 });
      this._composite.renderTarget.name = 'composite';   // pass name in describe().frame
    }
    this._pipeline = pipeline;
    // the exposure is metered on the picture before upscaling, handed to the upscaler (it tone-maps its history with it) and applied after it
    const exposure = this._exposure();
    this._upscale = this.upscaleMode ? upscale(scenePass, { mode: this.upscaleMode, quality: this.res, color: this._composite, prebuild: RES.slice(RES.indexOf(this.res)), exposure: exposure.texture }) : null;
    const out = this._upscale || this._composite || beauty;
    this._baseOutputNode = TSL.vec4(out.rgb.mul(exposure.value), out.a);
    pipeline.outputColorTransform = true;
    pipeline.outputNode = this._baseOutputNode;
    this._postBuild?.();
    this._applyScale();
  }

  /** Attach or refresh TSL post stages (hdr / tone / ldr / final) on top of Quality's base output node; null restores plain Quality output. */
  setPostBuilder(fn) {
    this._postBuild = fn;
    if (!this._pipeline) return;
    if (fn) fn();
    else {
      this._pipeline.outputColorTransform = true;
      this._pipeline.outputNode = this._baseOutputNode;
      this._pipeline.needsUpdate = true;
    }
  }

  /** The exposure the output is multiplied by: metered on the GPU each frame (shared with 3.x autoExposure), or the game's fixed multiplier. Applied after the upscaler,
   *  which gets the scene's own light and this exposure (texture: a 1x1 texture node, or the fixed number) as its exposure input; three's output transform then applies
   *  renderer.toneMapping and toneMappingExposure. The value lives here alone: the upscaler only reads the texture it is handed.
   *  @returns {{ value: any, texture: any }} */
  _exposure() {
    const { fixed } = this.exposureOpt;
    if (fixed !== null) return { value: TSL.float(fixed), texture: fixed };
    // the metering, the compensation curve and these defaults are exposureCore.js's alone (3.x's autoExposure reads the same): this only supplies the uniforms,
    // which _syncExposure keeps equal to the engine effect's params every frame (areas too: the engine's one, read live through this wrapper)
    const e = this.exposureSource() ?? AUTO_EXPOSURE;
    const p = { key: uniform(e.key), speedUp: uniform(e.speedUp), speedDown: uniform(e.speedDown), min: uniform(e.min), max: uniform(e.max),
      pivot: uniform(e.pivot), keepDark: uniform(e.keepDark), keepBright: uniform(e.keepBright) };
    this._expP = p;
    this._exposureS ??= exposureState({ RenderTarget, FloatType });
    this._ae?.dispose();
    this._ae = exposureNode(this._composite || this.scenePass.getTextureNode('output'), { depth: this.scenePass.getTextureNode('depth'), tsl: TSL, three: { RenderTarget, QuadMesh, NodeMaterial, HalfFloatType, FloatType, NearestFilter }, p, S: this._exposureS, areas: { exposure: base => this._expAreas?.exposure(base) },
      now: () => this.clock.time,   // the picture's clock (the engine's ambient time): holds still while a still freeze does
      borrow: (r, draw) => {   // the quads draw inside the pipeline's frame: no scene-pass MRT on them, and the pipeline's target back afterwards
        const target = r.getRenderTarget(), m = r.getMRT();
        r.setMRT(null);
        try { draw(); } finally { r.setRenderTarget(target); r.setMRT(m); }
      } });
    return { value: this._ae.exposure, texture: this._ae.texture };
  }

  /** Follow the engine's 'autoExposure' effect: its params are uniform writes. The effect off (source null) pins min = max = 1, the pin 3.x documents for a picture that must not depend on the clock:
   *  exposure is exactly 1 and only the adapt pass still runs (switching the metered graph on and off would rebuild the pipeline) */
  _syncExposure() {
    const p = this._expP;
    if (!p) return;
    const e = this.exposureSource();
    this._expAreas = e?.areas ?? null;
    const w = e ?? { ...AUTO_EXPOSURE, min: 1, max: 1 };
    for (const k of ['key', 'speedUp', 'speedDown', 'min', 'max', 'pivot', 'keepDark', 'keepBright']) p[k].value = w[k];
    this._expOn = !!e;
  }

  /** Snap auto exposure to the next frame's metered goal (after loading or initial GI bake finishes so an unbaked frame cannot poison exposure). */
  resetExposure() { this._exposureS?.reset(); }

  /** The exposure multiplier of the last drawn frame (GPU read-back: for tools such as bin/lookcheck.mjs, not for every frame). */
  async readExposure() {
    if (this.exposureOpt.fixed !== null) return this.exposureOpt.fixed;
    if (!this._exposureS?.started) return null;
    const px = await this.renderer.readRenderTargetPixelsAsync(this._exposureS.current, 0, 0, 1, 1);
    return px[0];
  }

  /** Render-resolution scale of the effect and the composite target follows the upscale preset (the scene pass is scaled by the upscaler itself). */
  _applyScale() {
    const s = this._upscale ? 1 / this._upscale.ratio : 1;
    this._aoSet?.setScale(s, this._aoRes);   // the shared AO follows the render size (engine/render/aoCore.js): prepass, denoised map, GTAO at s x the 'ao' effect's own level (gfx.ao)
    this._composite?.setResolutionScale(s);
  }

  /** Follow the engine's 'ao' effect: radius, intensity and resolution are uniform / target writes, on or off flips the gates (one _apply, only when it changed) */
  _syncAO() {
    const a = this.aoSource(), want = !!a;
    if (a) {
      this._gtao.radius.value = a.radius;
      this._aoStrength.value = a.intensity;
      if (a.resolutionScale !== this._aoRes) { this._aoRes = a.resolutionScale; this._applyScale(); }
    }
    if (want !== this._aoWanted) { this._aoWanted = want; this._apply(); }
  }

  /** ReSTIR road on or off for this scene. Off: the four compute passes are gated (they really do not run, the radiance is a zero stand-in), the clustered road and the
   *  pool's real lights take the local lights back. Both roads are in the shaders already, so this is only a node switch + uniforms. */
  _applyRestir(t) {
    if (!this.restirOn) return;
    const on = !!t.restir && this._restirFits;   // outside the buffers made at prepare the passes cannot run: the lights go clustered (describe().restir.fits says so)
    const was = this.restirActive;
    this.restirActive = on;
    if (this.lighting) this.lighting.restir = on;
    const pool = this.scene.userData.lightPool;
    if (pool && !this._written.pool && pool.restir !== on) this._written.pool = { pool, was: pool.restir };   // dispose() puts the pool's road back
    pool?.setRestir(on);   // ReSTIR samples the pool's records itself; otherwise its best sources hold the real lights
    this.renderer.frame.gate(this.restir.node, on, { why: `restir off (${this._restirFits ? 'not wanted' : 'render size outgrew its buffers'}: local lights go clustered)`, standIn: 'zero', outputs: [this.restir.radiance] });
    if (on && was === false) this.restir.reset();
  }

  /** Push the current levels into the runtime levers. Only uniforms, target sizes and probe state: no shader changes. */
  _apply() {
    this._lv = this._readLevels();
    this._sig = this._signature();
    const t = this.levers;
    const u = getRTUniforms();
    // AO off: prepass, GTAO and its denoise are not run at all and the scene pass samples a white stand-in (= no occlusion).
    // the first frames run the AO pass whatever the levels say: its pipeline compiles the first time it runs, and that must not happen in the middle of the game when a level change turns it on
    const wantAO = t.ao && this._aoWanted;
    const aoOn = wantAO || this._warm > 0;
    const aoWhy = t.ao ? "ao off (the 'ao' effect is off or removed)" : "ao off (the ray path's GI carries the occlusion)";
    this.renderer.frame.gate(this._gtao, aoOn, { why: aoWhy, standIn: null, outputs: [this._gtao.getTextureNode().value] });   // only the denoise reads it: no stand-in needed
    this.renderer.frame.gate(this._aoPrePass, aoOn, { why: aoWhy, standIn: null });   // only GTAO reads it
    this.renderer.frame.gate(this._aoDenoised, aoOn, { why: aoWhy, standIn: 'white' });
    this.renderer.frame.standIn(this._aoDenoised.renderTarget.texture, aoOn && !wantAO ? 'white' : null);   // warm-up frames: the passes run (compile), the picture still sees no occlusion
    if (this.lighting) { this.lighting.analyticSlots = t.lights; this.lighting.rayShadows = t.rtShadow; }   // NativeLightsNode.setLights re-scores against it every frame: fewer shadow-casting local lights keep a map and exact shading
    this._applyRestir(t);
    setRegirLevers(this.renderer, { mode: this.regirOpt, maxSlots: this._maxLevers.regir, slots: t.regir });
    if (this._upscale) { this._upscale.setQuality(this.res); this._applyScale(); }
    // the ray path's shadows (the sun's, point and spot lights': raytracing.js) come from rays, so their maps stop redrawing; the raster path draws them again.
    // The sun's map size and cascades are the engine's (render/lights.js, render/shadows.js), not written here
    this.scene.traverse(l => {
      if (!(l.isDirectionalLight || l.isPointLight || l.isSpotLight) || !l.castShadow || !l.shadow || l.userData.lightPoolReal) return;
      if (!t.rtShadow) { this._thaw(l); return; }
      if (this._written.shadows.has(l) || !l.shadow.autoUpdate) return;   // a map the game keeps static itself is not ours to switch
      const hold = this._holdShadow?.(l) ?? null;
      this._written.shadows.set(l, { hold });
      if (hold) hold.draw(false); else l.shadow.autoUpdate = false;
    });
  }

  /** Give a light's map back to drawing every frame after the ray path froze it @param {any} l */
  _thaw(l) {
    const w = this._written.shadows.get(l);
    if (!w) return;
    this._written.shadows.delete(l);
    if (w.hold) w.hold.release(); else { l.shadow.autoUpdate = true; l.shadow.needsUpdate = true; }
  }

  /** What _apply read: the levels and the resolution notches. render() compares it every frame (a handful of reads), so a preset, a player's pick or core's adaptive step lands at once. */
  _signature() { const l = this._lv; return `${l.shadows}|${l.lightShadows}|${l.gi}|${l.renderScale}|${this._resNotch}`; }

  /** The render resolution as one step of core's adaptive controller (nativeHost resolutionStep): down = the next coarser upscaler preset, up = back; the player's renderScale is the ceiling.
   *  No upscaler, no step (the picture's size is the window's). */
  resolutionStep() {
    const room = () => this._upscale && RES.indexOf(this.res) < RES.length - 1;
    return {
      down: () => { if (!room()) return false; this._resNotch++; this._apply(); return true; },
      up: () => { if (this._resNotch > 0) { this._resNotch--; this._apply(); } },
      lowered: () => this._resNotch > 0,
      text: () => `resolution preset ${presetForShare(this._lv.renderScale)} -> ${this.res}`,   // loweredText: the notice names it like the browser's resolution step
    };
  }

  /** Draw one frame of the scene through the managed pipeline, from `camera` (any camera of the projection it was prepared for). A scene other than the prepared one
   *  must be announced first (contentChanged(scene)). Before prepare() the frame is drawn plain. */
  render(scene, camera) {
    const r = this.renderer;
    if (!this.prepared) { r.render(scene, camera); return; }
    if (scene !== this.scene) throw codedError('native-quality-scene', `Quality.render: the scene is not the one the pipeline was prepared for; call quality.contentChanged(scene) when the game swaps its scene (engine.scene = s does)`);
    this._watch.sync();   // one size check when nothing entered
    if (this._contentDirty) { this._contentDirty = false; this.contentChanged(); }
    this.flushContent();
    this._syncCamera(camera);
    const backend = r.backend;
    if (this._focus) this._focus.setFromMatrixPosition(this.camera.matrixWorld);
    if (this.restir) {   // a window grown past the ReSTIR buffers hands the lights to the clustered road until it fits again
      const d = r.getDrawingBufferSize(_v2), [w, h] = renderSizeOf(this._upscale?.ratio ?? 1, d.width, d.height);
      const fits = this.restir.fits(w, h);
      if (fits !== this._restirFits) {
        this._restirFits = fits;
        this._applyRestir(this.levers);
        if (this.log) console.warn(`[quality] restir ${fits ? 'back on' : `off: render size ${w}x${h} exceeds its buffers (${this.restir.describe().bufferSize.join('x')}); local lights are clustered`}`);
      }
    }
    // 光追场景在这一帧所有 onBeforeDraw 回调之后、场景 pass 之前同步一次（这里是唯一的帧内入口）
    updateRaytracingScene(r, scene, { camera });
    // The temporal caches hold the light of the lighting they were filled under. When that changes at once (the sun or a lamp is added, removed or jumps: a scene that is
    // lit after its meshes went in, a light switch, a time skip) they start over instead of fading the old light out over many frames.
    // shortcut: the sky's radiance without a sun is not watched (a sky swapped at once keeps the old light fading out); upgrade when a game switches skies without a sun
    if (r.engineGI && this._lightingJumped()) this._onLightingJump();
    // the radiance cache is filled and resolved after the ray scene went up and before the scene pass reads it
    r.engineGI?.perPixel?.cache?.update(r, this.camera, this.levers.cache, CACHE_TABLE_DOWN);
    this._lv = this._readLevels();
    if (this._signature() !== this._sig) this._apply();
    this._syncAO();
    this._syncExposure();
    this._pipeline.render();
    if (this._warm > 0 && --this._warm === 0) this._apply();
  }

  /** The scene's content changed (assets loaded, a model hot-reloaded or its baked version swapped in) or the game swapped its scene: decide again what prepare() decided from
   *  the content. Re-decided: the GI wheel (made once the scene has meshes), the clustered light road, the sun's size. Not re-decidable: ReSTIR (restirWhy says so).
   *  Shaders: a decision that changes what materials compile (the GI wheel, a newly mounted light road) rebuilds them here, inside this call, which the
   *  engine makes at load / reload time; the same decisions again compile nothing. Several calls before the next frame are one re-decision (see flushContent()); the promise resolves with the list of what changed once that frame's flush ran.
   *  @param {import('three').Scene} [scene] the scene to draw from now on (default: the same one) */
  contentChanged(scene = this.scene) {
    if (!this.prepared) return Promise.resolve([]);   // prepare() has not run: it reads the content itself
    this.scene = scene;
    this.scenePass.scene = scene;
    this._aoPrePass.scene = scene;
    // Only marks: several changes before the next frame (a batch of models swapping in) are one re-decision, run by flushContent() at the start of render().
    if (!this._pending) {
      const p = this._pending = {};
      p.promise = new Promise(res => { p.resolve = res; });
    }
    return this._pending.promise;
  }

  /** 启动编译前（engine.js onPrepare，core startup 的 host.prepare）：prepare() 之后场景又进了灯或投影物（_contentDirty，常见于窗口模式下 prepare 在加载画面的
   *  第一帧就跑了），现在就重新决定（CSM、灯路、GI 轮），不等编译之后第一帧的 render()：那时决定改了什么，启动编译编过的材质就再编一遍 */
  async settle() {
    if (!this.prepared || this._disposed) return;
    if (this._contentDirty) { this._contentDirty = false; this.contentChanged(); }
    await this.flushContent();
  }

  /** Run the re-decision for every contentChanged() since the last flush, once. render() calls it at the start of each frame; call it yourself to apply a change without drawing.
   *  Resolves with what changed (also what the contentChanged() promises of that batch resolve with). */
  flushContent() {
    const p = this._pending;
    if (!p) return Promise.resolve([]);
    this._pending = null;
    // decided now, not in a later microtask: render() calls this right before it draws. A mesh first drawn before the decision would compile without the GI
    // wheel, and three caches that node builder state under a key the wheel is not part of: the mesh would keep no indirect light after the wheel came.
    const run = new Promise(res => res(this._redecide(this.scene)));
    p.resolve(run);
    return run;
  }

  _redecide(scene) {
    if (this._disposed || !this.prepared) return [];
    const r = this.renderer, changed = [];
    const sceneSwapped = scene !== this._lastDecidedScene;
    this._lastDecidedScene = scene;
    if (sceneSwapped) this._watchScene(scene);
    const sunSize = scene.userData.sunAngularSize;
    if (r.raytracing && sunSize !== undefined && sunSize !== r.raytracing.sunAngularSize) { this._writeRaytracing(sunSize); changed.push('sunAngularSize'); }
    const light = this._setupLighting(scene);
    if (light.lighting) changed.push('lighting');
    if (light.restirMissed) console.warn(`[quality] ${this.restirWhy}`);
    const gi = this._setupGI(scene);
    if (gi === 'built' || gi === 'dropped') changed.push('gi');
    const recompile = changed.length > 0;
    if (recompile) scene.traverse(o => { for (const m of [o.material].flat()) if (m) m.needsUpdate = true; });
    this._apply();
    if (this.scenePass && (sceneSwapped || recompile)) this._postBuild?.();
    this.content = { changes: this.content.changes + 1, last: { frame: r.info.frame, scene: scene.name || scene.uuid, changed, restirMissed: light.restirMissed } };
    return changed;
  }

  /** Put back everything this wrote on the renderer and on the game's objects, and free what it built. */
  dispose() {
    this._disposed = true;
    this._watch?.remove();
    const r = this.renderer;
    for (const n of [this.restir?.node, this._gtao, this._aoPrePass, this._aoDenoised]) if (n) r.frame.release(n);
    if (this._aoDenoised) r.frame.standIn(this._aoDenoised.renderTarget.texture, null);
    const ownsFramePass = this.scenePass && framePassOf(this.renderer) === this.scenePass;   // read before the field is cleared below
    if (this.scenePass) {
      delete this.scenePass.contextNode;
      this.scenePass.contextNode = null;
      this.scenePass.dispose?.();
    }
    for (const n of this._aoNodes ?? []) n.dispose?.();
    this.lighting?.dispose();
    this.restir?.dispose(); this._ae?.dispose(); this._exposureS?.dispose(); this._composite?.dispose(); this._upscale?.dispose(); this._pipeline?.dispose();
    this._lin?.dispose?.(); this._lin = null;   // the debug linear view target (linearView)
    if (this.camera) r.releaseRenderObjectsOf(this.camera);   // the game's meshes as this pipeline's passes drew them (three would keep them for the renderer's life)
    this._pipeline = this._baseOutputNode = this.scenePass = this._aoPrePass = this._gtao = this._aoDenoised = this._aoNodes = this._aoSet = this._composite = this._upscale = this._ae = this._exposureS = this.restir = this.lighting = null;
    setRegirLevers(r, null);
    // the GI wheel _setupGI built is this Quality's: freed here, not left to the renderer's caches (the renderer outlives it); one the game had set before is put back as it was
    if (r.engineGI && r.engineGI !== this._was.engineGI) r.engineGI.perPixel?.dispose?.();
    r.raytracing = this._was.raytracing; r.lighting = this._was.lighting; r.engineGI = this._was.engineGI; r.fogRayVisibility = this._was.fogRayVisibility;
    if (this._ownsShadowSwitch) r.shadowMap.enabled = this._was.shadowMap;
    const u = getRTUniforms();   // the ray gates are process-wide uniforms: back to their initial 1
    u.gateGI.value = 1;
    for (const l of [...this._written.shadows.keys()]) this._thaw(l);
    if (this._written.pool) { this._written.pool.pool.setRestir(this._written.pool.was); this._written.pool = null; }
    this._pending?.resolve([]); this._pending = null;   // a change nobody applied before dispose is dropped
    this.prepared = false;
    if (ownsFramePass) setFramePass(this.renderer, null);
  }

  /** The ReGIR grid as the last frame left it (raytracing.js owns it), plus its two passes' GPU time (regir.presample + regir.build) from the frame's pass table. */
  _describeRegir() {
    const d = describeRegir(this.renderer.backend);
    const f = d.on ? this.renderer.frame?.describe?.() : null;
    const ms = f ? (f.passes || f.nodes || []).filter(n => n.name?.startsWith('regir.') && n.gpuMs != null).map(n => n.gpuMs) : [];
    return { ...d, buildMs: ms.length ? +ms.reduce((a, b) => a + b, 0).toFixed(3) : null };
  }

  /** Has the game put engine GI volumes (GIPoolLight, mounted on the scene root by gi.js) in the scene? One answer for _path() and describe().levers.gi */
  _hasGIPool() { return !!this.scene?.children.some(o => o.isGIPool); }

  /** The indirect-light path that really runs, read from the state (not from the level tables): what the levels turn into on this GPU. Every lighting report prints it. */
  _path() {
    const rays = this.caps.path === 'rays', l = this.levers;
    const gi = this.renderer.engineGI?.perPixel ? 'rtGI (per-pixel rays, 1 traced bounce; bounce 2+ from the surface-hashed radiance cache)'
      : rays ? 'none (no mesh yet)'
      // 光栅路径上 Quality 不建 GI，但游戏放了体积时引擎的探针池灯（GIPoolLight，gi.js 挂在场景根上）照样照亮材质：报告要照实说，不然看报告的人以为室内没有间接光
      : this._hasGIPool() ? 'engine GI volumes (probe brick pool, GIPoolLight) + scene.environment + sun shadow + GTAO'
      : 'three (scene.environment + sun shadow + GTAO, no engine GI)';
    return { path: this.caps.path, gi, rayHardware: !!this.caps.rayQuery, gtao: !!l.ao, rtSpecular: rays && l.rtSpecular, rtShadow: rays && l.rtShadow, sunShadow: rays ? 'rays' : 'shadow maps' };
  }

  /** Debug only (examples/lighting-gate.mjs): on = the pipeline hands the frame, as it goes into tone mapping (exposed, linear), to a float target that readLinear() reads; off = the normal output.
   *  The next frame drawn after the switch is the one to read. */
  linearView(on) {
    if (!this._pipeline) return;
    this._lin ??= rtt(this._baseOutputNode, null, null, { type: FloatType, resolutionScale: 1 });
    this._pipeline.outputNode = on ? this._lin : this._baseOutputNode;
    this._pipeline.needsUpdate = true;
  }

  /** The float frame of linearView(true): { width, height, data } RGBA, row 0 = top (as the picture reads), at the drawing-buffer size. */
  async readLinear() {
    const target = this._lin.renderTarget, { width, height } = target;
    return { width, height, data: new Float32Array(await this.renderer.readRenderTargetPixelsAsync(target, 0, 0, width, height)) };
  }

  /** describe().gi: the engine's indirect-light set on this GPU ('none' on the raster path: three's own lighting). */
  _giInfo() {
    const egi = this.renderer.engineGI;
    return egi ? { set: egi.set, perPixel: !!egi.perPixel, cache: egi.perPixel?.cache?.describe?.() ?? null } : { set: 'none' };
  }

  describe() {
    return {
      levels: { ...this._readLevels(), resolutionNotches: this._resNotch },
      why: this.caps.why,
      levers: { ...this.levers, localLights: !this.restirOn ? (this.lighting ? 'clustered' : 'per-light') : this.restirActive ? 'restir' : 'clustered', upscaleMode: this.upscaleMode, upscalePreset: this.res, gi: this.renderer.engineGI?.perPixel ? 'per-pixel' : this._hasGIPool() ? 'volumes' : 'none' },
      lighting: this.lighting?.describe() || null,
      lightPool: this.scene?.userData.lightPool?.describe() || null,
      regir: this._describeRegir(),
      emitters: describeEmitters(this.renderer.backend),
      rayIgnoredNodes: describeIgnoredNodes(this.renderer.backend),
      restir: { why: this.restirWhy, compiled: this.restirOn, active: !!this.restirActive, fits: this._restirFits, ...this.restir?.describe() },
      content: { preparedAtFrame: this._preparedAt ?? null, ...this.content },
      exposure: this.exposureOpt.fixed !== null ? { mode: 'fixed', ev100: this.exposureOpt.ev100, value: this.exposureOpt.fixed } : { mode: this._expOn === false ? 'off (exposure 1)' : 'auto', key: this._expP?.key.value, range: this._expP ? [this._expP.min.value, this._expP.max.value] : null },
      path: this._path(),
      gi: this._giInfo(),
      caps: this.caps,
    };
  }
}
