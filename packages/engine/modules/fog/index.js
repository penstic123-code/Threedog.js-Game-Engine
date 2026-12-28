// Fog module (type 'picture', engine.gfx.fog): the one fog the picture is drawn with. It owns scene.fogNode, so the sky, the opaque and transparent draws,
// particles and water all read the same air.
//
//   engine.use(fog({ density: 0.02, height: 0, falloff: 0.1, anisotropy: 0.6 }));   // thin haze, thicker near the ground
//   engine.gfx.fog.density = 0.05;                  // the base density: engine.mod('fogDensity', { owner: 'game', set: 0.05 }); the weather multiplies it in the shader
//   engine.gfx.fog.set({ anisotropy: 0.75, albedo: 0xffffff, ambient: 1, end: 400 });
//   engine.gfx.fog.toEnd(dirNode)                   // TSL: (scattered radiance, transmittance) along a direction to the fog's end: a sky or background reads it
//   engine.gfx.fog.color                            // read only: the fog's colour as a THREE.Color (what the water's grazing colour and the horizon check match)
//
// The fog is exponential and thins with height: density * e^(-falloff * (y - height)) above `height`, density below it, integrated in closed form along
// each view ray (render/fx/fog.tsl.js). Light in it: the sun (the light named 'sun', or the engine's placeholder sun) along a Henyey-Greenstein phase
// (`anisotropy`: 0.6 and more shows the glow looking into the sun), and an isotropic sky light from the sky module's colours or the hemisphere light, scaled by `ambient`.
// Two ways to draw it, one medium:
//   volumetric  a grid over the main camera's view (render/fx/froxel.tsl.js): two compute passes a frame inject the medium and light per cell, with the sun's
//               visibility from its shadow map and the sky's from the share of sky the cell's air sees (skyCover.js: a room's air is not lit by the sky
//               its roof hides), and integrate each column; every fogged draw reads it at its world position. The light shafts come from here.
//               Each cell samples a new point every update and keeps e^(-dt / 0.16 s) of its history (the cells of the last update, reprojected; 0.9 a frame
//               at 60 fps): a still view settles in some 0.3 s whatever the frame rate, a moving one trails its shaft edges by about that long.
//               Point and spot lights glow in it too: each frame the LAMPS (16) nearest the camera (by the gap to their reach, `distance` when set) that are
//               shown and lit, with three's falloff and spot cone and the fog's phase. Up to SPOT_MAPS (4) of them that are shadow-casting spots read their own
//               shadow map, so an occluder cuts their cone; point lights are unshadowed in the fog (a cube map per light was more than the volume's whole cost).
//               Lamps glow only inside the volume: the analytic fog has none.
//   analytic    the closed form above: the WebGL2 backend (no 3D storage textures), shadows off, fog.enabled held off, the frames before the sun's
//               shadow maps are drawn, and everywhere outside the main camera's view or past `distance`. Turning the volume off keeps the same fog without shafts.
//               With no volume at all (WebGL2, WARP) its sun is still shadowed: each pixel averages the sun's visibility (render/fx/sunVisibility.tsl.js, the
//               volume's own test) at LEVEL_VOLUME.sunSteps jittered points along its ray inside the maps' reach, spaced by how much light each distance sends
//               to the eye (near air counts more: render/fx/fog.tsl.js meanVis), so a roofed room's air takes no sun and a
//               window's beam shows as a soft brightening. Only a new shape of the sun's shadows (one map, n cascades, VSM) rebuilds that fogNode (one recompile);
//               a new map or light of the same shape swaps in. describe().fog.analyticSun says what it reads.
// Every level runs the same volume: 'gfx.fog' only sets its precision (LEVEL_VOLUME: pixels per cell and how often the passes run), never the algorithm.
// Switching on and off is a uniform (no material recompiles, the volume's textures stay bound); only a backend change rebuilds the fogNode (one recompile).
// The sun's visibility reads its shadow maps: the cascades when it has them (engine.gfx.shadows.add({ kind: "cascades" }), the same cascade per point as the ground's shadows),
// else its one map (engine.gfx.shadows.add({ kind: "box" }) or the light's own); describe().fog.volume.visibility says which. Past `distance` the analytic fog's sun is scaled by
// the mean visibility of a few samples per column out to the maps' reach (the cascades' maxFar), so shadowed air beyond the volume stays dark.
// The history starts again (weight 0) at a camera cut (the camera:shot event, another engine.camera), a jump longer than the volume's thickest slice in one
// frame, a new grid or `distance`, and when the volume was off last frame; its time constant drops to 0.024 s for an update when the sun or the sky light changes by
// more than 30% (lightning, a lamp switched on), so a flash shows at once instead of easing in.
// fog.enabled is on by default (the fog row's switch, a cutscene or the game holds it off: engine.mod('fog.enabled', { owner: 'game', set: false })).
//
// Rules: a game that writes scene.fog or scene.fogNode while this module holds the 'fog' slot is reported by the picture writers (three draws only the fogNode);
// a different fog is engine.use(myFog(), { replaces: 'fog' }). Change a material's `blending` and set material.needsUpdate: the additive branch is chosen when the
// material compiles. Materials with their own outputNode, and MRT channels other than colour, are not fogged (as with three's fog); bloom shines through fog.
import * as THREE from 'three/webgpu';
import { readParams } from '../../core/base/params.js';
import { coded, codedError } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { fogNodes } from '../../render/fx/fog.tsl.js';
import { sunVisibility, sunShape } from '../../render/fx/sunVisibility.tsl.js';
import { skyCover } from './skyCover.js';
import { froxelVolume, jitterOf, CELL, MAX_W, MAX_H, Z, VOLUMES, KNEE, LAMPS, SPOT_MAPS, RAY_LAMP_SLOTS } from '../../render/fx/froxel.tsl.js';
import { pointSpotLights } from '../../core/scene/gameLights.js';
import { isShown } from '../../core/base/util.js';
import { valueNode } from '../../render/fx/uniforms.tsl.js';
import { sceneLights } from '../../render/backend.js';
import { drawnShadowMap } from '../../render/threeCompat.js';
import { renderSize } from '../../core/scene/pixelRatio.js';
/** @import { ModuleDef } from '../../types/core' */

const PARAMS = {
  bandWidth: { type: 'number', optional: true, min: 0.01, desc: 'confine the medium to a vertical band this many metres wide (opt in at install)' },
  bandCenter: { type: 'number', default: 0, desc: 'signed metres along the horizontal band normal' },
  bandAngle: { type: 'number', default: 0, desc: 'band normal in radians from +Z toward +X' },
  density: { type: 'number', default: 0.02, min: 0, desc: 'extinction per metre at `height` before the weather (0.02: 5% of the light left after 150 m)' },
  height: { type: 'number', default: 0, desc: 'metres: the fog thins above this height' },
  falloff: { type: 'number', default: 0.1, min: 0, desc: 'how fast it thins above `height` per metre (0 = the same density at every height)' },
  albedo: { type: 'any', default: 0xffffff, desc: 'the share of the extinction that scatters, as a colour' },
  anisotropy: { type: 'number', default: 0.6, min: -0.95, max: 0.95, desc: 'Henyey-Greenstein g: how much the fog glows looking into the sun (0.6 and more shows it)' },
  ambient: { type: 'number', default: 1, min: 0, desc: 'multiplier on the sky light scattered by the fog' },
  aerialPerspective: { type: 'number', optional: true, min: 0, max: 1, desc: 'blend distance fog in-scatter toward directional sky colors (0..1; default 0.55 when sky() is mounted, 0 without sky)' },
  lampScatter: { type: 'number', default: 1, min: 0, desc: 'multiplier on local point/spot light volumetric fog in-scattering (1 = full physical scatter; lower to tame unshadowed fill lights, or set light.userData.volumetricFogEnergy per light)' },
  distance: { type: 'number', default: 96, min: 1, desc: 'metres the volume covers from the camera; the analytic fog goes on from there' },
  end: { type: 'number', optional: true, min: 1, desc: 'metres: where the fog ends for the sky and the far tail; left out it follows camera.far (the view range), so the sky fades as far as the world is drawn' },
};
const STRINGS = {
  hadNode: "fog(): scene.fogNode was already set when the fog module was installed, and the module now owns it (its node replaces yours). Delete that write, or keep your own fog and leave fog() out",
  notBuilt: 'the volume is built when the renderer has started (module init)',
};
const VIS = {
  map: 'the sun\'s shadow map',
  cascades: n => `the sun's ${n} shadow cascades`,
  ray: 'rayQuery inline shadow rays (4-frame interleaved, + up to 4 local lights ray-shadowed)',
  none: 'none: the sun is unshadowed in the fog (no shafts)',
  noSun: 'there is no sun (a DirectionalLight named \'sun\' or the engine\'s placeholder)',
  noCast: 'the sun casts no shadow (castShadow is false)',
  noMap: 'the sun\'s shadow map is not drawn yet',
  noCascades: 'the sun\'s cascade maps are not drawn yet',
  otherCamera: 'the cascades are placed for another camera than engine.camera, so their per-point pick would be wrong for the volume',
};
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _size = new THREE.Vector2(), _lamps = [], _env = new THREE.Color();
// How fast the cells forget: the weight last update's cells keep is e^(-dt / tau), dt the seconds since that update, so the fog settles in the same time at
// 30 fps updating every second frame as at 144 fps updating every frame. HISTORY_TAU is UE's 0.9 a frame at 60 fps; FLASH_TAU (0.5 a frame at 60 fps) for an
// update whose light jumped more than FLASH
const HISTORY_TAU = 1 / (60 * Math.log(1 / 0.9)), FLASH_TAU = 1 / (60 * Math.log(2)), FLASH = 0.3;
// What the 'gfx.fog' level changes in the volume: pixels per cell side (a coarser grid) and frames per update of the passes (the fog trails a camera move by that many frames).
// Same medium, same light, same history blend; low is high's picture at a quarter of the cells every second frame.
// sunSteps: where there is no volume (WebGL2, WARP), the sun's visibility samples per pixel along the view ray inside the shadow maps' reach (fewer: noisier, same mean)
const LEVEL_VOLUME = { high: { cell: CELL, every: 1, sunSteps: 12 }, medium: { cell: CELL * 1.5, every: 2, sunSteps: 8 }, low: { cell: CELL * 2, every: 2, sunSteps: 6 } };
const SEARCH_EVERY = 30;   // frames between two scene searches for a light that is not in the scene (a scan every frame would walk the whole scene)

/** The fog's two shared values: made once (a second install finds them) and left defined, as every engine point is @param {any} e */
function definePoints(e, base) {
  const density = e.mod.has('fogDensity') ? e.mod.get('fogDensity') : e.mod.define('fogDensity', { base, min: 0, save: false }).point;
  if (density.base !== base) density.setBase(base);
  // fog.enabled: the switch of the 'gfx.fog' row: off holds the volume off (the analytic fog stays, so the far scene still fades)
  const volumetric = e.mod.has('fog.enabled') ? e.mod.get('fog.enabled') : e.mod.define('fog.enabled', { kind: 'value', base: true, save: false }).point;
  return { density, volumetric };
}

/** engine.gfx.fog */
export class Fog {
  /** @internal @param {any} e @param {Record<string, any>} o @param {{ density: any, volumetric: any }} points */
  constructor(e, o, points) {
    /** @internal */ this.engine = e;
    /** @internal */ this._points = points;
    /** @internal */ this._frames = 0; this._sun = null; this._hemi = null;
    // the next frame each light may be searched for again, one per light: a shared one let the sun's search hold the sky light's off for SEARCH_EVERY frames
    /** @internal */ this._searchAt = { _sun: 0, _hemi: 0 };
    // what the shader reads (render/fx/fog.tsl.js): live { value } objects, density straight from the shared point so every writer is in it
    /** @internal */ this._S = {
      ...(o.bandWidth == null ? {} : {
        bandWidth: { value: o.bandWidth }, bandCenter: { value: o.bandCenter }, bandAngle: { value: o.bandAngle },
      }),
      density: { get value() { return points.density.value(); } },
      height: { value: o.height }, falloff: { value: o.falloff }, anisotropy: { value: o.anisotropy }, end: { value: o.end ?? e.camera.far },
      albedo: { value: new THREE.Color(o.albedo) },
      ambient: { value: new THREE.Color() }, sunRadiance: { value: new THREE.Color() }, sunDirection: { value: new THREE.Vector3(0, 1, 0) },
      aerialPerspective: { value: o.aerialPerspective ?? (e.has('sky') ? 0.55 : 0) },
      ambientScale: { value: o.ambient },
      skyTop: { value: new THREE.Color() }, skyMid: { value: new THREE.Color() }, skyHorizon: { value: new THREE.Color() },
      skyGlow: { value: new THREE.Color() }, skyMie: { value: 0 }, skyAmbient: { value: 1 }, skyStylized: { value: 0 }, skyNight: { value: 0 },
    };
    /** @internal */ this._ambientScale = o.ambient;
    /** @internal */ this._lampScatter = o.lampScatter;
    /** @internal */ this._ownAerial = o.aerialPerspective;
    /** @internal the end the game gave (option or set()); undefined: S.end follows camera.far each frame */ this._ownEnd = o.end;
    /** @internal seconds of frames since the volume's last update: the history weight decays over them */ this._sinceSeconds = 0;
    // the volume's values (render/fx/froxel.tsl.js): the main camera this frame, the grid in use, the on switch, jitter and the visibility switch (tests turn those two off)
    /** @internal */ this._P = {
      distance: { value: o.distance }, grid: { value: new THREE.Vector2(1, 1) }, camPos: { value: new THREE.Vector3() },
      projInv: { value: new THREE.Matrix4() }, camWorld: { value: new THREE.Matrix4() }, viewProj: { value: new THREE.Matrix4() },
      on: { value: 0 }, jitter: { value: 1 }, shadowed: { value: 1 }, tailFar: { value: 0 }, frame: { value: 0 },
      seq: { value: new THREE.Vector3(0.5, 0.5, 0.5) }, raySeq: { value: new THREE.Vector3(0.5, 0.5, 0.5) },
      prevViewProj: { value: new THREE.Matrix4() }, prevCamPos: { value: new THREE.Vector3() }, history: { value: 0 },
    };
    // the lamps the inject pass reads (froxel.tsl.js lampLight), refilled every frame by _lampFrame
    const v4 = () => Array.from({ length: LAMPS }, () => new THREE.Vector4());
    /** @internal */ this._L = { count: { value: 0 }, pos: v4(), col: v4(), dir: v4(), cone: v4() };
    /** @internal the shadowed spots' LightShadows this frame, and the lamp total for the flash test */ this._spots = []; this._lampSum = 0;
    // what last frame's cells were made with, to tell whether the history still fits: ran (the passes ran), the camera, grid, distance and light totals
    /** @internal */ this._last = { ran: false, camera: null, gw: 0, gh: 0, distance: 0, sun: 0, sky: 0, lamps: 0 };
    /** @internal set by a camera:shot event: the next frame starts the history again */ this._cut = false;
    /** @internal frames the volume has run, for the jitter sequence */ this._jitterFrame = 0;
    /** @internal */ this._hadRayGate = false;
    /** @internal the sky's cover over the volume (skyCover.js), made with it */ this._cover = null;
    /** @internal */ this._vol = null; this._sinceRun = 0; this._srcMaps = null; this._mode = 'analytic'; this._visWhy = VIS.none; this._timers = {};
    /** The fog's colour: what a far thing fades to, for parts that match something to the fog (read only; a new Color is made, never replaced) */
    this.color = new THREE.Color();
    /** @internal the reach the option asked for (undefined: the module's own) and the default last put in `distance` (a reach the game set since is left alone when the path changes) */ this._ownDistance = undefined; this._baseDistance = o.distance; this._startAt = o.distance;
    /** @internal the renderer's ray visibility the volume was built against (froxel.tsl.js reads it when built) */ this._ray = null;
    // the analytic fog's sun shadow where there is no volume (fog.tsl.js fogNodes `sun`): samples per pixel (0 = unshadowed) and the shadow maps' reach in metres,
    // and the source and maps the fogNode was built for (another builds it again: a material recompile, only when the shadows themselves change)
    // camPos / camForward: engine.camera's, which the cascades are laid out along (their per-point pick), whatever camera draws
    /** @internal */ this._sunShadow = { steps: { value: 0 }, reach: { value: 0 }, camPos: { value: new THREE.Vector3() }, camForward: { value: new THREE.Vector3(0, 0, -1) } };
    /** @internal */ this._analyticSrc = null; this._analyticShape = null; this._sunVis = null; this._stand = null;
    this._build('analytic');
    this._update();
  }

  /** @internal What the fogNode is built as now: volumetric on WebGPU (every tier), except on the software WARP adapter */
  _wanted() {
    const e = this.engine, b = e.renderer?.backend;
    return e.renderer.initialized && b?.isWebGPUBackend && !b?.parameters?.warp ? 'volumetric' : 'analytic';
  }

  /** @internal Build the fogNode (and the volume for 'volumetric') and put it on the scene: every material recompiles once, so only at install, init, when the
   *  backend or the render path changes, and on the analytic path when the sun's shadows change shape (_analyticFrame) */
  _build(mode) {
    const e = this.engine, held = !this.node || e.scene.fogNode === this.node;
    this._dropVolume();
    this._sunVis?.dispose();
    // a remembered source whose maps three has freed since is not read again: the stand-in takes its place until the sun has maps
    if (this._analyticSrc && !this._analyticSrc.shadows.every(s => drawnShadowMap(e.renderer, s))) this._analyticSrc = null;
    if (mode === 'volumetric') {
      this._cover = skyCover(e);
      this._vol = froxelVolume(e, this._S, this._P, this._L, valueNode, (p, turn) => this._cover.node(p, turn));
      this._timers = { inject: e.dev?.timeCompute(this._vol.inject), integrate: e.dev?.timeCompute(this._vol.integrate), tailCopy: e.dev?.timeCompute(this._vol.tailCopy) };
    }
    // the analytic path always reads a source, the stand-in until the sun's maps are there: its program then fits the common case (one map, three's compare
    // mode), so the first real map swaps in without a recompile, and steps stay 0 while there is none
    const src = mode === 'analytic' ? (this._analyticSrc ?? this._standIn()) : null;
    this._sunVis = src ? sunVisibility(e, src, { camPos: valueNode(this._sunShadow.camPos), camForward: valueNode(this._sunShadow.camForward), uniformOf: read => valueNode({ get value() { return read(); } }) }) : null;
    this._analyticShape = src ? sunShape(src) : null;
    const sun = src ? { vis: this._sunVis, steps: valueNode(this._sunShadow.steps), reach: valueNode(this._sunShadow.reach) } : null;
    const { fogNode, toEnd } = fogNodes(e, this._S, this._vol, sun);
    // fogLook (render/fogLook.js) reads a fog node's colour from .fogColor: the picture parts that match something to the fog follow this one
    fogNode.fogColor = this.color;
    // Expose live fog mode via userData so core describe('picture') stays free of module names (R25)
    fogNode.userData = { ...fogNode.userData, fogMode: () => (this.volumetric ? 'volumetric' : 'analytic') };
    /** @internal */ this.node = fogNode;
    /** TSL: (scattered radiance, transmittance) along the unit direction `dir` from the camera to `end`; the sky multiplies its colour by the transmittance and adds the radiance */
    this.toEnd = toEnd;
    this._mode = mode;
    this._ray = e.renderer?.fogRayVisibility ?? null;
    if (held) e.scene.fogNode = fogNode;
    // the dome built its fog layer with the old toEnd: give it the layer again so it reads the new one
    if (this._skyLayer && e.has('sky')) e.gfx.sky.layer('fog', this.skyLayer);
  }

  /** @internal The reach the fog starts with: the option, else the ray path's own (renderer.fogRayVisibility.defaultDistance), else the module's default */
  _startDistance() { return this._ownDistance ?? this.engine.renderer?.fogRayVisibility?.defaultDistance ?? this._baseDistance; }

  /** @internal Build again when what the volume was built for changed: the backend, or the render path (a native switch between ray and raster replaces renderer.fogRayVisibility; the volume
   *  captured the old one: after a switch to raster it still queried a frozen TLAS, after a switch to rays it had no ray visibility). The default reach follows the path unless the game set one. */
  _rebuildIfStale() {
    const mode = this._wanted();
    if (mode === this._mode && (mode !== 'volumetric' || this._ray === (this.engine.renderer?.fogRayVisibility ?? null))) return;
    this._build(mode);
    if (this._P.distance.value === this._startAt) this._P.distance.value = this._startAt = this._startDistance();
  }

  /** @internal */
  _dropVolume() {
    for (const t of Object.values(this._timers)) t?.remove();
    this._timers = {};
    this._vol?.dispose(); this._vol = null; this._P.on.value = 0;
    this._last.ran = false; this._sinceRun = 0; this._sinceSeconds = 0;
    this._cover?.dispose(); this._cover = null;
  }

  /** @internal The analytic fog's source before the sun's maps exist: one map shaped as three makes the sun's (a 1-texel depth texture in the renderer's compare
   *  mode, none for VSM, as ShadowNode sets it). Its visibility is never read (steps 0); it only gives the program its slots */
  _standIn() {
    if (this._stand) return this._stand;
    const r = this.engine.renderer, depthTexture = new THREE.DepthTexture(1, 1);
    depthTexture.compareFunction = r.shadowMap?.type === THREE.VSMShadowMap ? null : r.reversedDepthBuffer ? THREE.GreaterEqualCompare : THREE.LessEqualCompare;
    // shadowNode: the engine sun's own node fades at its box edge (render/shadowFade.tsl.js), so the program is built for a fading map and the sun's first
    // map swaps in without a recompile; a sun that does not fade builds once more
    return (this._stand = { shadows: [{ matrix: new THREE.Matrix4(), mapSize: new THREE.Vector2(1, 1), camera: new THREE.OrthographicCamera(), shadowNode: { isFadeShadowNode: true, _fade: true }, map: { depthTexture } }] });
  }
  /** @internal */ _dropStandIn() { this._stand?.shadows[0].map.depthTexture.dispose(); this._stand = null; }

  /** @internal The shadow maps the fog reads for the sun ({ shadows, cascades } for froxelVolume.visibility), or null with the reason in _visWhy.
   *  Three's cascade node makes its cascade lights at its first build and each map at its own first draw: until all are there the sun is unshadowed */
  _shadowSource(sun) {
    const e = this.engine;
    if (!sun) return this._noVis(VIS.noSun);
    if (!sun.castShadow) return this._noVis(VIS.noCast);
    const ray = e.renderer?.fogRayVisibility;
    if (ray) {
      this._visWhy = VIS.ray;
      return { shadows: [], ray };
    }
    const csm = e.gfx.shadows.csm?.light === sun ? e.gfx.shadows.csm : (sun.shadow?.shadowNode?.cascades && sun.shadow.shadowNode.lights ? sun.shadow.shadowNode : null);
    if (csm) {
      const shadows = csm.lights?.map(l => l.shadow) ?? [];
      if (!shadows.length || shadows.some(s => !drawnShadowMap(e.renderer, s))) return this._noVis(VIS.noCascades);
      // the pick reads the volume camera's depth against ranges laid out along csm.camera: they must be one camera (CascadeNode / Quality.camera)
      if (csm.camera !== e.camera && csm.camera !== e.quality?.camera) return this._noVis(VIS.otherCamera);
      this._visWhy = VIS.cascades(shadows.length);
      return { shadows, cascades: csm };
    }
    if (!drawnShadowMap(e.renderer, sun.shadow)) return this._noVis(VIS.noMap);   // none yet, or one three freed (a resize, castShadow off) that light.shadow.map still names
    this._visWhy = VIS.map;
    return { shadows: [sun.shadow] };
  }
  /** @internal */ _noVis(why) { this._visWhy = why; return null; }

  /** @internal How far from the camera the sun's shadow maps reach, in metres (0 with none): the cascades' end; one map's box, to its farthest corner from the
   *  camera. A point past it is lit, so visibility samples are spent inside it. Never past the fog's end */
  _shadowReach(src, cam) {
    if (!src) return 0;
    if (src.cascades) return Math.min(src.cascades.maxFar, cam.far, this._S.end.value);
    const c = src.shadows[0].camera;
    c.updateMatrixWorld();
    // the box's centre (the shadow camera looks down its -z between near and far) and its half diagonal
    _a.set((c.left + c.right) / 2 / c.zoom, (c.top + c.bottom) / 2 / c.zoom, -(c.near + c.far) / 2).applyMatrix4(c.matrixWorld);
    const half = 0.5 * Math.hypot((c.right - c.left) / c.zoom, (c.top - c.bottom) / c.zoom, c.far - c.near);
    return Math.min(cam.getWorldPosition(_b).distanceTo(_a) + half, this._S.end.value);
  }

  /** @internal Where there is no volume (WebGL2, WARP): the analytic fog's sun reads the same shadow maps (sunVisibility.tsl.js), sampled along each pixel's ray.
   *  The program fits the source's shape (sunShape: one map or n cascades, fade, compare mode) and only a new shape builds it again; the maps themselves, the
   *  samples, the reach and the switch are written each frame. With no source (none yet, a map not drawn, no shadow) the program stays and steps are 0 */
  _analyticFrame() {
    const e = this.engine, cam = e.camera, found = this._shadowSource(this._sunNow), src = found?.ray ? null : found;
    if (src && sunShape(src) !== this._analyticShape) {
      this._analyticSrc = src;
      this._build('analytic');
    } else if (src) { this._analyticSrc = src; this._sunVis?.bind(src); }
    else { this._analyticSrc = null; this._sunVis?.unbind(); }   // the slots must not keep naming a map three freed
    const on = src && this.density > 0 && this._points.volumetric.value();
    this._sunShadow.steps.value = on ? LEVEL_VOLUME[e.mod.get('gfx.fog').value()].sunSteps : 0;
    this._sunShadow.reach.value = this._shadowReach(src, cam);
    cam.getWorldPosition(this._sunShadow.camPos.value); cam.getWorldDirection(this._sunShadow.camForward.value);
  }

  /**
   * @internal The volume's precision: the cell size follows the 'gfx.fog' level, the update interval its auto step (fog.rate, at most the level's).
   * Both are read every frame into uniforms (P.grid) and the frame skip, so neither a level change nor a step rebuilds the fogNode or recompiles.
   */
  _tierVolume() { return { cell: LEVEL_VOLUME[this.engine.mod.get('gfx.fog').value()].cell, every: LEVEL_VOLUME[this._rate?.level() ?? this.engine.mod.get('gfx.fog').value()].every }; }

  /** @internal The volume this frame: camera, grid, visibility source and the two passes, or the switch off */
  _volumeFrame() {
    const e = this.engine;
    this._rebuildIfStale();
    const v = this._vol, P = this._P;
    if (!v) { this._analyticFrame(); return; }
    // the sun's shadow maps are drawn inside renderer.render and exist (empty: everything lit) from before their first draw, so a map is read from the frame after
    // the one that first saw it: before that every cell would take the whole sun, and the history would keep that light for some 0.3 s. Those
    // frames draw the closed form instead
    const src = this._shadowSource(this._sunNow), maps = src ? (src.shadows ?? []).map(s => s.map) : null, was = this._srcMaps;
    this._srcMaps = maps;
    const drawn = maps && was && was.length === maps.length && maps.every((m, i) => m === was[i]);
    const waiting = src ? !drawn : this._visWhy === VIS.noMap || this._visWhy === VIS.noCascades;
    const run = this.volumetric && this.density > 0 && !waiting;   // density 0: no fog, no passes
    P.on.value = run ? 1 : 0;
    if (!run) { this._last.ran = false; this._sinceRun = 0; return; }
    // the tier's update rate: between two updates the cells, and the camera they were made for, stay as they were (the fog trails a move by that many frames)
    if (this._last.ran && !this._cut && ++this._sinceRun < this._tierVolume().every) return;
    this._sinceRun = 0;
    // the scene pass's size, not the drawing buffer's: the cells are read in the scene pass, whose screenSize is the render resolution (buffer x s) when the
    // post chain upscales (core/scene/pixelRatio.js); a grid made from the buffer would put the cells off by 1 / s there
    const cam = e.camera, size = renderSize(e, _size);
    cam.updateMatrixWorld();
    // last frame's camera for the reprojection, before this frame's replaces it
    P.prevViewProj.value.copy(P.viewProj.value); P.prevCamPos.value.copy(P.camPos.value);
    P.camPos.value.setFromMatrixPosition(cam.matrixWorld);
    P.projInv.value.copy(cam.projectionMatrixInverse); P.camWorld.value.copy(cam.matrixWorld);
    P.viewProj.value.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
    // one cell per `cell` pixels (the tier's), at most 160 x 90: beyond that each cell covers more pixels instead of the cost growing
    const cell = this._tierVolume().cell;
    P.grid.value.set(Math.min(MAX_W, Math.ceil(size.x / cell)), Math.min(MAX_H, Math.ceil(size.y / cell)));
    const ray = e.renderer?.fogRayVisibility;
    const rgOn = !!ray;
    this._lampFrame(cam);
    const weight = this._historyWeight(cam);
    P.history.value = !this._hadRayGate && rgOn ? 0 : weight;   // the first frame on the ray path has no history of its visibility
    this._sinceSeconds = 0;
    this._hadRayGate = rgOn;
    const jf = this._jitterFrame++;
    P.frame.value = jf & 3;
    jitterOf(jf, P.seq.value);
    jitterOf(jf >> 2, P.raySeq.value);
    // how far the tail's visibility samples reach
    P.tailFar.value = src?.ray ? this._S.end.value : this._shadowReach(src, cam);
    if (v.visibility(src, this._spots)) { this._timers.inject?.remove(); this._timers.inject = e.dev?.timeCompute(v.inject); }
    // the sky's cover over the volume's reach (skyCover.js): the farthest cell plus the farthest horizon tap
    this._cover.draw(P.camPos.value, P.distance.value + 12);
    // the shadow map is drawn inside renderer.render, after this: the passes read last frame's map, whose matrix moved with it (one frame late, unseen on a still scene)
    v.run(e.renderer, P.grid.value.x, P.grid.value.y, this._timers);
  }

  /** @internal The lamps this frame into _L: the LAMPS point and spot lights nearest the camera (the gap from the camera to their reach; no reach =
   *  their position), shown, on the camera's layers (as three lights a surface) and lit; the first SPOT_MAPS shadow-casting spots whose map is drawn get a map index.
   *  The renderer's shadows off = no map */
  _lampFrame(cam) {
    const L = this._L, camPos = this._P.camPos.value, r = this.engine.renderer, maps = r.shadowMap.enabled;
    const rayLamps = !!r.fogRayVisibility;
    // the shadow that holds a spot's drawn map: three draws a light's own; native's many-light road (NativeLighting) draws a shadowed spot through a stand-in slot
    // and names that slot's shadow (null while the slot has drawn no map for it)
    const lighting = r.lighting, shadowOf = lighting.shadowFor ? (/** @type {any} */ l) => lighting.shadowFor(l) : (/** @type {any} */ l) => l.shadow;
    _lamps.length = 0;
    for (const l of pointSpotLights(this.engine)) {
      if (!isShown(l) || !l.layers.test(cam.layers) || !(l.intensity > 0)) continue;
      l.getWorldPosition(_a);
      _lamps.push({ l, gap: Math.max(0, _a.distanceTo(camPos) - (l.distance > 0 ? l.distance : 0)), x: _a.x, y: _a.y, z: _a.z });
    }
    _lamps.sort((a, b) => a.gap - b.gap);
    const n = Math.min(LAMPS, _lamps.length);
    this._spots = []; this._lampSum = 0;
    for (let i = 0; i < n; i++) {
      const { l, x, y, z } = _lamps[i];
      const raySlot = rayLamps && i < RAY_LAMP_SLOTS ? i : -1;
      // Full physical lamp scattering by default (lampScatter = 1); games/AI can dial fog({ lampScatter }) globally or light.userData.volumetricFogEnergy per light.
      const volGain = typeof l.userData?.volumetricFogEnergy === 'number' ? Math.max(0, l.userData.volumetricFogEnergy) : this._lampScatter;
      L.pos[i].set(x, y, z, l.distance);
      L.col[i].set(l.color.r * l.intensity * volGain, l.color.g * l.intensity * volGain, l.color.b * l.intensity * volGain, l.decay);
      this._lampSum += L.col[i].x + L.col[i].y + L.col[i].z;
      if (l.isSpotLight) {
        l.target.getWorldPosition(_b);
        L.dir[i].set(_b.x - x, _b.y - y, _b.z - z, 0).normalize();
        const shadow = maps && l.castShadow ? shadowOf(l) : null;
        const mapped = !!drawnShadowMap(r, shadow) && this._spots.length < SPOT_MAPS;
        L.cone[i].set(Math.cos(l.angle), Math.cos(l.angle * (1 - l.penumbra)), mapped ? this._spots.length : -1, raySlot);
        if (mapped) this._spots.push(shadow);
      } else L.cone[i].set(-2, -1, -1, raySlot);
    }
    L.count.value = n;
    _lamps.length = 0;
  }

  /** @internal How much of last update's cells this one keeps: 0 when they no longer fit (see the header), else e^(-seconds since then / tau), tau FLASH_TAU when the light jumped */
  _historyWeight(cam) {
    const P = this._P, last = this._last, S = this._S, D = P.distance.value, gw = P.grid.value.x, gh = P.grid.value.y;
    const sun = S.sunRadiance.value.r + S.sunRadiance.value.g + S.sunRadiance.value.b, sky = S.ambient.value.r + S.ambient.value.g + S.ambient.value.b;
    // the thickest slice (the last): a move longer than that in one frame lands no cell near where it was, a jump, not a camera moving through the air
    const thickest = D - KNEE * (2 ** (Math.log2(1 + D / KNEE) * (Z - 1) / Z) - 1);
    const fits = last.ran && !this._cut && last.camera === cam && last.gw === gw && last.gh === gh && last.distance === D
      && P.camPos.value.distanceTo(P.prevCamPos.value) <= thickest;
    const jumped = (a, b) => Math.abs(a - b) > FLASH * Math.max(b, 1e-4);
    const lamps = this._lampSum;
    const tau = jumped(sun, last.sun) || jumped(sky, last.sky) || jumped(lamps, last.lamps) ? FLASH_TAU : HISTORY_TAU;
    const w = fits ? Math.exp(-this._sinceSeconds / tau) : 0;
    Object.assign(last, { ran: true, camera: cam, gw, gh, distance: D, sun, sky, lamps });
    this._cut = false;
    return w;
  }

  /** The base density (metres^-1) before the weather: engine.mod('fogDensity', { owner: 'game', set }) */
  /** The scattering colour the fog tints with (a live THREE.Color: setting it recolours the fog; the picture check turns it black and white) */
  get albedo() { return this._S.albedo.value; }

  get density() { return this._points.density.value(); }
  set density(v) { this.engine.mod('fogDensity', { owner: 'game', set: readParams('fog.density', { density: PARAMS.density }, { density: v }).density }); }

  /**
   * Change fog values together: density, height, falloff, albedo, anisotropy, ambient, distance, end (checked like the options of fog()).
   * @param {Partial<Record<keyof typeof PARAMS, any>>} o
   * @example engine.gfx.fog.set({ falloff: 0, anisotropy: 0.7 });
   */
  set(o) {
    const given = Object.keys(o ?? {}), v = readParams('fog.set', Object.fromEntries(given.filter(k => k in PARAMS).map(k => [k, PARAMS[k]])), o ?? {});
    const S = this._S;
    if (given.some(k => k.startsWith('band'))) {
      if (!S.bandWidth || given.some(k => k.startsWith('band') && !Number.isFinite(v[k])))
        throw codedError('module-params', 'fog.set needs a finite band and fog({ bandWidth }) at install');
      if (given.some(k => k.startsWith('band') && S[k].value !== v[k])) this._cut = true;
    }
    for (const k of given) {
      if (k === 'density') this.density = v.density;
      else if (k === 'albedo') S.albedo.value.set(v.albedo);
      else if (k === 'ambient') { this._ambientScale = v.ambient; S.ambientScale.value = v.ambient; }
      else if (k === 'lampScatter') { this._lampScatter = v.lampScatter; }
      else if (k === 'aerialPerspective') { this._ownAerial = v.aerialPerspective; S.aerialPerspective.value = v.aerialPerspective ?? (this.engine.has('sky') ? 0.55 : 0); }
      else if (k === 'distance') { this._P.distance.value = v.distance }
      else if (k === 'end') { this._ownEnd = v.end; S.end.value = v.end ?? this.engine.camera.far; }
      else S[k].value = v[k];
    }
  }

  /** The sky dome's last layer (engine.gfx.sky.layer('fog', fog.skyLayer)): blends horizon seamlessly while attenuating on high dome elevation so zenith sky and volumetric clouds remain crisp @internal */
  get skyLayer() {
    return this._skyLayer ??= {
      order: 1e9,
      tsl: ({ dir, color, tsl }) => {
        const air = this.toEnd(dir);
        const horizonWeight = tsl.smoothstep(0.0, 0.32, dir.y).oneMinus();
        const fogged = color.mul(air.a).add(air.rgb);
        return tsl.vec4(tsl.mix(color, fogged, horizonWeight), 1);
      },
    };
  }

  /** Whether the picture is drawn with volumetric fog shafts now (`fog.enabled` toggles volumetric shafts only; analytic height fog stays active); reasons when off: describe().fog.why */
  get volumetric() { return this._why().length === 0; }

  /** @internal what keeps the volumetric fog off, in words */
  _why() {
    const e = this.engine, b = e.renderer?.backend, why = [];
    if (!this._points.volumetric.value()) why.push('fog.enabled is held off (the switch of the fog row, a cutscene or the game: describe().shared says who)');
    if (b?.parameters?.warp) why.push('the renderer is on the software WARP adapter');
    if (!e.renderer.backend?.isWebGPUBackend) why.push('the renderer is on WebGL2, which cannot write the 3D storage textures the volume needs');
    if (!e.gfx.shadows.enabled) why.push('shadows are off, so the sun has no visibility to read');
    if (!why.length && !this._vol) why.push(STRINGS.notBuilt);
    return why;
  }

  /** @internal The sun and sky light this frame: radiance, direction and the fog's colour; also once at install */
  _update() {
    const e = this.engine, S = this._S;
    this._frames++;
    if (this._ownEnd === undefined) S.end.value = e.camera.far;   // the view range's owner is view.far.base (core/scene/view.js): the fog only reads it
    const sun = this._find('_sun', e.gfx.lights?.sun, o => o.isDirectionalLight && o.name === 'sun');
    /** @internal the sun this frame (the placeholder or the scene's), whose shadow map the volume reads */ this._sunNow = sun?.visible ? sun : null;
    if (sun && sun.visible) {
      S.sunRadiance.value.copy(sun.color).multiplyScalar(sun.intensity);
      sun.getWorldPosition(_a); sun.target.getWorldPosition(_b);
      S.sunDirection.value.copy(_a.sub(_b)).normalize();
    } else S.sunRadiance.value.setRGB(0, 0, 0);
    // the sky light: the sky module's drawn colours (they follow the time of day), else what the scene's ambient gives as the radiance of an isotropic sky:
    // a game's hemisphere light by its colours, plus an environment map that states its mean radiance (the engine's default map, render/lights.js)
    const amb = S.ambient.value;
    if (e.has('sky')) {
      const u = e.gfx.uniforms, su = e.gfx.sky?.uniforms;
      amb.copy(u.uSkyTop.value).add(u.uSkyHorizon.value).multiplyScalar(0.5);
      S.aerialPerspective.value = this._ownAerial ?? 0.55;
      S.skyTop.value.copy(u.uSkyTop.value);
      S.skyHorizon.value.copy(u.uSkyHorizon.value);
      if (su?.uMid?.value) S.skyMid.value.copy(su.uMid.value);
      else S.skyMid.value.copy(u.uSkyHorizon.value).lerp(u.uSkyTop.value, 0.45);
      if (su?.uGlow?.value) S.skyGlow.value.copy(su.uGlow.value);
      else S.skyGlow.value.copy(u.uSkyHorizon.value);
      S.skyMie.value = su?.uMie?.value ?? 0.35;
      S.skyAmbient.value = su?.uSkyAmbient?.value ?? 1;
      S.skyStylized.value = su?.uSkyStylized?.value ?? 0;
      S.skyNight.value = su?.uNight?.value ?? 0;
    } else {
      S.aerialPerspective.value = this._ownAerial ?? 0;
      const h = this._find('_hemi', null, o => o.isHemisphereLight), mean = e.scene.environment?.userData.meanRadiance;
      if (h && h.visible) amb.copy(h.color).add(h.groundColor).multiplyScalar(0.5 * h.intensity / Math.PI); else amb.setRGB(0, 0, 0);
      if (mean) amb.add(_env.copy(mean).multiplyScalar(e.scene.environmentIntensity));
    }
    amb.multiplyScalar(this._ambientScale);
    // the colour at a right angle to the sun: what a far thing seen across the light fades to
    const g = S.anisotropy.value, sunTerm = (1 - g * g) / (4 * Math.PI * (1 + g * g) ** 1.5);
    this.color.copy(S.sunRadiance.value).multiplyScalar(sunTerm).add(amb).multiply(S.albedo.value);
  }

  /** @internal A light: the engine's placeholder while it is in the scene, else one the scene holds that `match` accepts (searched again every SEARCH_EVERY frames while none is held) */
  _find(key, placeholder, match) {
    if (placeholder?.parent) return placeholder;
    const held = this[key];
    if (held?.parent) return held;
    if (this._frames < this._searchAt[key]) return null;
    this._searchAt[key] = this._frames + SEARCH_EVERY;
    let found = null;
    for (const o of sceneLights(this.engine.scene)) if (match(o)) { found = o; break; }
    return (this[key] = found);
  }
}

export const handRolled = 'none: a fog of your own is plain three.js (scene.fog or a scene.fogNode), used on purpose';

/**
 * Fog: exponential height fog with the sun's glow, the scene's one fogNode -> engine.gfx.fog.
 * Note: shared point `fog.enabled` toggles volumetric fog shafts only (analytic height fog stays active); set `density = 0` or `engine.unuse('fog')` to disable fog completely.
 * @param {Partial<{ density: number, bandWidth: number, bandCenter: number, bandAngle: number, height: number, falloff: number, albedo: import('three').ColorRepresentation, anisotropy: number, ambient: number, aerialPerspective: number, lampScatter: number, distance: number, end: number }>} [opts]
 * @returns {ModuleDef<Fog>}
 */
export function fog(opts = {}) {
  const o = /** @type {Record<string, any>} */ (readParams('fog', PARAMS, opts));
  if (o.bandWidth == null && (opts.bandAngle !== undefined || opts.bandCenter !== undefined))
    throw codedError('module-params', 'fog bandCenter and bandAngle require bandWidth');
  /** @type {Fog | null} */ let f = null;
  return {
    name: 'fog', skipKind: 'none', type: 'picture', mount: 'gfx.fog', label: 'Fog', params: PARAMS, options: opts, stage: 'environment',
    // the one fog: a game's own fog module takes over with engine.use(myFog(), { replaces: 'fog' })
    provides: ['fog'],
    // sky: the dome's fog layer; settings: the graphics row (both are skipped when absent)
    optional: ['sky', 'settings'],
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.fog': '雾' }, en: { 'module.fog': 'fog' } });
      const previous = e.scene.fogNode;
      if (previous) warnOnce(coded('picture-held', STRINGS.hadNode), 'fog-had-node');
      const points = definePoints(e, o.density);   // the switch before the level: the level's coming tells the settings menu, which reads the row's switch then
      ctx.track(e.mod.define('gfx.fog', { levels: ['low', 'medium', 'high'], switch: 'fog.enabled' }));   // before Fog: its first volume reads the level; leaves with the module
      f = new Fog(e, o, points);   // puts its node on scene.fogNode
      // auto quality moves only how often the passes run (a frame skip), never the grid: nothing to rebuild, so a step back costs nothing
      f._rate = ctx.track(e.gfx.quality.addAutoStep('gfx.fog', { name: 'fog.rate', at: 'lighting', apply: () => {} }));
      ctx.track({ remove: () => { if (e.scene.fogNode === f?.node) e.scene.fogNode = previous; f?._dropVolume(); f?._sunVis?.dispose(); f?._dropStandIn(); } });
      ctx.track(e.onBeforeDraw(c => { if (!f) return; f._sinceSeconds += c.dt; f._update(); f._volumeFrame(); }));
      // a cut: last frame's cells show another place, the next frame starts the history again
      ctx.track(e.events.on('camera:shot', () => { if (f) f._cut = true; }));
      return f;
    },
    // after every module is installed: the settings row (a settings() installed after this one finds it) and the sky's fog. The dome gets the fog as its last layer: it
    // multiplies the sky drawn so far by the transmittance to the fog's end and adds the scattered light, the same fog the scene's fogNode draws
    init(e, ctx) {
      // the renderer has started: a ray-visibility renderer names its own default reach (the option, when given, wins)
      f._ownDistance = opts.distance;
      f._P.distance.value = f._startAt = f._startDistance();
      f._rebuildIfStale();   // the renderer has started: the backend is known, so the volume is built before the startup compile
      // a sky installed after this init takes the layer itself (sky's install asks engine.gfx.fog.skyLayer), so either order draws the fogged dome
      if (e.has('sky')) e.gfx.sky.layer('fog', f.skyLayer);
      ctx.track({ remove: () => { if (e.has('sky')) e.gfx.sky.layer('fog', null); } });
    },
    describe(e, ctx) {
      if (!f) return;
      const w = Math.max(e.gfx.uniforms.uWeatherFog.value, 0.1), S = f._S;
      const ray = e.renderer?.fogRayVisibility, ultraLamps = !!ray;   // the ray path ray-shadows the nearest local lights
      const coreMs = Object.entries(e.dev?.computeMs ?? {}).filter(([k]) => k.startsWith('fog.'));
      const nativeMs = !coreMs.length ? (e.renderer?.frame?.describe?.()?.passes ?? e.renderer?.frame?.describe?.()?.nodes ?? []).filter(p => p.name?.startsWith('fog.') && p.gpuMs != null).map(p => [p.name, +p.gpuMs.toFixed(3)]) : [];
      ctx.out.fog = {
        mode: f.volumetric ? 'volumetric' : 'analytic', volumetric: f.volumetric, why: f._why(),
        density: { base: f.density, weather: +(1 / w).toFixed(3), effective: +(f.density / w).toFixed(5) },
        ...(S.bandWidth && { bandWidth: S.bandWidth.value, bandCenter: S.bandCenter.value, bandAngle: S.bandAngle.value }),
        height: S.height.value, falloff: S.falloff.value, anisotropy: S.anisotropy.value, ambient: f._ambientScale, distance: f._P.distance.value, end: S.end.value,
        volume: f._vol ? { grid: [f._P.grid.value.x, f._P.grid.value.y, Z], computing: f._P.on.value === 1, visibility: f._visWhy, skyCover: f._cover?.info() ?? null, history: f._P.history.value,
          lamps: { lit: f._L.count.value, shadowedSpots: ultraLamps ? 0 : f._spots.length, rayShadowed: ultraLamps ? Math.min(RAY_LAMP_SLOTS, f._L.count.value) : 0,
            limits: ultraLamps ? `${LAMPS} nearest point / spot lights, ${RAY_LAMP_SLOTS} ray-shadowed local lights` : `${LAMPS} nearest point / spot lights, ${SPOT_MAPS} shadowed spots; point lights unshadowed` },
          gpuMs: Object.fromEntries(coreMs.length ? coreMs : nativeMs),
          memoryMB: +((VOLUMES * 8 + (ray ? 10 : 0)) * MAX_W * MAX_H * Z / 1048576).toFixed(1) } : null,
        color: '#' + f.color.getHexString(),
        sun: S.sunRadiance.value.r + S.sunRadiance.value.g + S.sunRadiance.value.b > 0,
        // with no volume: what shadows the closed form's sun (the same source the volume would read), samples per pixel (0: unshadowed) and the maps' reach in metres
        analyticSun: f._vol ? null : { visibility: f._visWhy, samples: f._sunShadow.steps.value, reach: +f._sunShadow.reach.value.toFixed(1) },
        notes: ['the sky dome reads engine.gfx.fog.toEnd; a game that draws its own background calls it too (scene.background alone is not fogged)',
          'point and spot lights glow only inside the volume (the analytic fog has none)',
          'the volume follows engine.camera: other cameras (reflections, a second viewport) see the analytic fog outside its view; past `distance` it is analytic too',
          'after changing a material.blending set material.needsUpdate: the additive branch is chosen when the material compiles',
          'materials with their own outputNode and MRT channels other than colour are not fogged; bloom shines through fog'],
      };
    },
  };
}
