// Sky module: signals (engine.gfx.uniforms: uSunDir, uSunColor, uSkyTop, uSkyHorizon, season, cover; uDaylight / uTimeOfDay come from render/daylight.js) and the dome (gradient + sun + moon + stars).
// It is the one writer of the engine sun light, the placeholder background and scene.environment (the sky-view table and the environment map are engine.jobs work, light.js / environment.js);
// it writes no fog or exposure: the game's picture/ folder reads the signals and writes those in three.js (recipes/21). A game that writes one of its three itself takes it (describe().owned).
// Per-time colors of your own are engine.gfx.sky.override({ keyframes: rows }) (light.js); moon, star, gradient and dome cloud numbers are engine.gfx.sky.uniforms values (write .value, both renderers);
// the engine only holds neutral fallbacks.
//
// The time it draws is the calendar's (engine.calendar, modules/calendar): day, season and clock time are gameplay and live there, so a game
// without a sky (indoors) or with its own sky keeps its schedules. Without a calendar the sky draws one fixed time of day:
// engine.use(sky({ time: '17:30' }));                                    // a fixed sunset (arena, dungeon, a painted backdrop)
// engine.use(calendar({ time: 0.3, dayLength: 360 }), sky());            // a day-night cycle: the sky follows engine.calendar.timeOfDay
// Season tint: engine.gfx.sky.seasonTints = { spring: { foliage: 0xffffff, ground: 0xffffff }, autumn: { foliage: 0xffb070 }, ... }, blended smoothly by the
//   calendar's season (season.js); no calendar or no seasons = no tint
// Clouds: sky({ clouds: { color, shade, coverage: 1, scale: 0.35, speed: [x, z], kind, ... } }) (coverage follows weather; see clouds.js); your own function: engine.gfx.sky.clouds(spec)
// three.js objects: dome (dome Mesh), sunDir (Vector3 toward the sun). Dome layers: domeLayers.js
// Skybox: engine.gfx.sky.replace('sky.jpg') (equirectangular panorama) replaces the gradient sky; brightness follows time
import { engineOwned } from '../../core/scene/things.js';
import * as THREE from 'three/webgpu';
import { coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { readParams } from '../../core/base/params.js';
import { makeSkyUniforms, makeDome } from './shader.js';
import { SkyLight } from './light.js';
import { defineSkyPoints } from './tint.js';
import { environmentMethods } from './environment.js';
import { updateSky, watchOwned } from './frame.js';
import { prepareDome, domeEntries } from './dome.js';
import { skyRadianceColor } from '../../render/skyRadiance.js';
import { parseClock, sunHeightAt } from '../../core/time/dayTime.js';
// sky({ dim }) (SkyPictureOptions.dim in types/world.d.ts): each picture decision the sky makes for every game, on unless the game turns it off (engine.gfx.sky.dim is the live value)
const DIM_PARAMS = {
  tint: { type: 'bool', default: true, desc: 'a sky.tint color (weather grey, a cave tint) dims with the sky\'s own light, so a grey rain tint stays dark at night' },
  stars: { type: 'bool', default: true, desc: 'stars fade with the weather\'s cloud cover (uWeatherCloud), not only behind drawn clouds' },
};
/** @internal Detach and dispose a sky dome mesh (handles single or array materials) */
export function disposeDome(dome) {
  if (!dome) return;
  dome.removeFromParent();
  dome.geometry?.dispose();
  [dome.material].flat().forEach(m => m?.dispose());
}

/** @import { Object3D, Vector3 } from '../../types/common' */
/** engine.gfx.sky */
export class Sky {
  /** @internal */
  constructor(engine, { time = 0.33, ...over } = {}) {
    /** @internal */ this.engine = engine;
    const st = over;
    /**
     * The time of day drawn while no calendar is installed (0-1; sky({ time: '17:30' }) or applyState({ time })); with engine.calendar the sky
     * draws the calendar's time and this is unused @type {number}
     */
    this.fixedTime = parseClock(time) % 1;
    /**
     * What each calendar season tints the plants and ground, read every frame, or null for no tint: plain data the game's picture/ code writes
     * @type {import('../../types/world').SeasonTints | null}
     */
    this.seasonTints = null;
    /** @internal the light environment: analytic stylized 0..4 sky (default) or Hillaire 2020 physical atmosphere (light.js) */
    this.light = new SkyLight(this, st);
    /** @internal the sky.tint color dimmed by the sky's light this frame (frame.js) */ this._tintLit = new THREE.Color();
    /**
     * What the sky dims for every game, plain fields read each frame (a fantasy sky can stay bright at night, keep its stars through clouds):
     * tint false keeps a sky.tint color at full strength at any hour, stars false keeps the stars through the weather's cover @type {{ tint: boolean, stars: boolean }}
     */
    this.dim = readParams('sky.dim', DIM_PARAMS, st.dim ?? {});
    const scene = engine.scene;

    const domeParts = prepareDome(this, st);   // backdrop, dome layers (dome.js)
    /**
     * The dome's { value } objects, live on both renderers: the built-in ones (moon, stars, gradient, dome clouds: the only place those numbers live; the sun, time and weather ones are engine.gfx.uniforms' own TSL nodes, the same objects) and the uniforms
     * given to engine.gfx.sky.clouds() and engine.gfx.sky.layer(), which join here once the call has run @type {Record<string, { value: any }>}
     */
    this.uniforms = { ...makeSkyUniforms(st, engine.gfx.uniforms, this.light.uniforms), ...domeParts.uniforms };
    /** Dome mesh @type {Object3D} */
    this.dome = makeDome(this.uniforms, st, domeParts, engine);
    // Skybox (panorama) while engine.gfx.sky.replace gave one
    /** @internal */ this.skybox = null;

    /**
     * Sun orbit: tilt = north-south tilt, sway = east-west swing, distance = light distance (meters) @type {{ tilt: number, sway: number, distance: number }}
     */
    this.orbit = { tilt: 0.45, sway: 0.8, distance: 160 };
    /** @internal sky.flash / sky.tint / ground.cover (tint.js) */ this._points = defineSkyPoints(engine);
    /** @internal the tint holders blended this frame */ this._tintNow = { color: new THREE.Color(0x888888), amount: 0, horizon: 0 };
    /** @internal */ this._env = null;
    // what the sky still moves on its own, each yielding to a direct write (frame.js)
    /** @internal */ this._owned = watchOwned(this);
    /** @internal clouds / layer / replace (dome.js) */ this._entries = domeEntries(this, st);
    // last, what the scene and the sun show: a throw above leaves nothing drawn (a dome in the scene with no sky behind it is a black sky)
    // the sun: the sky only gives it a direction (frame.js); its shadow is the engine's cascades (render/shadows.js sunPolicy). createEngine({ lights: false }) keeps
    // the engine sun out of the scene (the game brings its own lights), so only a named warning says there is no sun shadow
    if (!engine.gfx.lights.sun.parent) {
      warnOnce(coded('sky-no-sun', 'sky() drives the engine sun, which is absent. To use it pass createEngine({ lights: true }). If you light the scene yourself, keep your lights. For a sky reflection map use engine.gfx.sky.addEnvironment({ into: engine.scene }). Recipes 18 and 23.'));
    }
    scene.add(engineOwned('sky', this.dome));
  }

  /**
   * The physical atmosphere's planet (fields of atmosphere.js EARTH: bottomRadius, height, groundAlbedo, sunIlluminance ...), earth by default. Setting it builds the tables again (about 0.3 s): a
   * setting, not a per-frame call.
   * @example engine.gfx.sky.atmosphere = { bottomRadius: 3000, groundAlbedo: 0.1 };
   * @type {Record<string, any>}
   */
  get atmosphere() { return this.light.planet; }
  set atmosphere(planet) { this.light.setPlanet(planet); }

  /**
   * Update stylized sky palette & night dome parameters live without rebuilding the dome.
   * Pass `null` for any palette key (`zenith`, `mid`, `horizon`, `glow`, `mie`, `sunIntensity`, `ambient`) to restore the automatic time-of-day curve.
   * @param {Partial<{ zenith: any, mid: any, horizon: any, glow: any, mie: number | null, sunIntensity: number | null, ambient: number | null, starDensity: number, moonColor: any, moonBrightness: number }>} spec
   * @example engine.gfx.sky.set({ zenith: 0x0a1020, horizon: 0x263448, starDensity: 0.008 });
   * @returns {void}
   */
  set(spec) {
    if (!spec || typeof spec !== 'object') return;
    this.light.setStylized(spec);
    const u = this.uniforms;
    if (spec.starDensity != null) u.uStars.value = spec.starDensity;
    if (spec.moonColor != null) u.uMoonColor.value.set(spec.moonColor);
    if (spec.moonBrightness != null) u.uMoonBrightness.value = spec.moonBrightness;
  }

  /**
   * Put your own values over the physical sky, for a stylized game; the model stays the default and the rest of its values stay. Each part is optional:
   * sun { color, illuminance (scene units, render/units.js), dir }: color and illuminance are a value or a function ({ dir, elevation, model }) => value, called each frame (your own day cycle);
   * sky { tint (rgb multiplier), gain }; the sky's colours, either radiance (a tsl function ({ dir, sunDir, radiance, ... }) => vec3 node, scene units) or keyframes (rows [time 0-1, zenith, horizon,
   * sunColor, ambient] sorted from 0 to 1, the same colours as scene-unit radiance; they bring the sun colour too, and the ambient column scales the sky's light); name (what describe().sky shows as the source).
   * Newer overrides win per value; of radiance and keyframes the newest draws the sky. Throws, changing nothing, on a bad part. remove() on the handle gives the model's values back.
   * @example const toon = engine.gfx.sky.override({ name: 'toon', sun: { color: 0xffe0b0, illuminance: 3 }, sky: { gain: 0.6 } }); toon.remove();
   * @example engine.gfx.sky.override({ keyframes: [[0, 0x101828, 0x202838, 0x8090b0, 0.3], [0.5, 0x4080c0, 0xc0d8e8, 0xffffff, 1.2], [1, 0x101828, 0x202838, 0x8090b0, 0.3]] });
   * @param {{ name?: string, sun?: { color?: any, illuminance?: number | Function, dir?: Vector3 }, sky?: { tint?: any, gain?: number }, radiance?: Function, keyframes?: import('../../types/world').SkyKeyframe[] }} spec
   * @returns {{ readonly name: string, remove(): void }}
   */
  override(spec) { return this.light.override(spec); }

  /**
   * The sun now, read-only: dir (unit vector toward it), elevation (radians), color (linear rgb, luminance 1), illuminance (scene units, on a plane facing the sun), horizontal, irradiance and
   * source ('model' or 'override:<name>' for color, illuminance and dir). The light engine.gfx.lights.sun carries color x illuminance.
   * @type {{ dir: Vector3, elevation: number, color: number[], illuminance: number, horizontal: number, irradiance: number[], source: { color: string, illuminance: string, dir: string } }}
   */
  get sun() { return this.light.sun; }

  /**
   * Sun direction (unit vector toward the sun): the same vector as engine.gfx.uniforms.uSunDir. Computed each frame from the time and orbit until a game writes either,
   * then the value is the game's (the sun at a compass direction of your choice); engine.view.manual('sunDir', false) gives it back.
   * @type {Vector3}
   */
  get sunDir() { return this.uniforms.uSunDir.value; }
  set sunDir(v) { this.uniforms.uSunDir.value.copy(v); }

  /**
   * Your own cloud function on the dome: tsl is (ctx) => vec4 node (rgb, alpha) with ctx = { dir, time, sunDir, night, lit, shade, cover, clouds, uniforms, fx, tsl } (modules/sky/clouds.js).
   * null gives the built-in kind back.
   * Recompiles the dome once: a scene change, not every frame.
   * @example engine.gfx.sky.clouds({ tsl: c => c.tsl.vec4(c.lit, c.tsl.step(0.5, c.tsl.mx_noise_float(c.dir.xz.mul(4), 1, 0.5)).mul(c.cover)) });
   * @param {{ tsl?: Function, uniforms?: object } | null} spec
   * @returns {{remove: () => boolean}} Restores the previous cloud hook if this installation still owns the dome.
   */
  clouds(spec) { return this._entries.clouds(spec); }

  /**
   * Add, change or remove (null) a named dome layer drawn after the clouds and stars: tsl is (ctx) => vec4 node (rgb, amount),
   * ctx = { dir, time, sunDir, night, color, uniforms, fx, tsl } (modules/sky/domeLayers.js). Recompiles the dome once.
   * @example engine.gfx.sky.layer('aurora', { tsl: c => c.tsl.vec4(0.2, 1.0, 0.5, c.night.mul(c.tsl.smoothstep(0.1, 0.6, c.dir.y)).mul(0.4)), blend: 'add' });
   * @param {string} name
   * @param {{ tsl?: Function, uniforms?: object, order?: number, blend?: 'mix' | 'add' } | null} spec
   * @returns {void}
   */
  layer(name, spec) { this._entries.layer(name, spec); }

  /**
   * Replace or hide the dome: a skybox asset name (equirectangular panorama), a THREE.Texture / CubeTexture, or your own THREE.Object3D sky; null gives the dome back,
   * false draws no sky (the scene shows its base background, the signals keep running).
   * The engine never writes your object: it hides the dome, adds your object to the scene only when it has no parent, puts a plain texture's panorama
   * mapping on a clone, and keeps feeding engine.gfx.uniforms (uSunDir, uWind ...).
   * @example engine.gfx.sky.replace(new SkyMesh());
   * @example engine.gfx.sky.replace(null);
   * @param {string | import('three/webgpu').Texture | Object3D | null | false} sky
   * @returns {void}
   */
  replace(sky) { this._entries.replace(sky); }

  /**
   * One flat color in place of the dome, a THREE.Color while on, else null (sky({ backdrop }) starts with one). Set any THREE.Color input, null gives the dome back.
   * @type {any}
   */
  get backdrop() { return this._backdrop?.color ?? null; }
  set backdrop(v) { this._entries.backdrop(v); }

  /** Time of day being drawn, 0-1: engine.calendar.timeOfDay, or fixedTime without a calendar. Read-only: the time itself is the calendar's @experimental @internal */
  get drawnTime() { return this.engine.calendar?.timeOfDay ?? this.fixedTime; }
  /** Sun elevation -1 (midnight) ... 0 (horizon) ... 1 (noon) of the drawn sun (the calendar's daylight is the gameplay value) @experimental */
  get sunHeight() { const calendar = this.engine.calendar; return calendar ? calendar.sunHeight : sunHeightAt(this.fixedTime); }
  /** Whether the drawn sun is above the horizon (picture functions: ({ sky }) => sky.isDay ? ...; gameplay reads engine.calendar.isDay) */
  get isDay() { return this.sunHeight > 0; }
  /** Daylight of the drawn sun 0-1 (0 at night, 1 at noon); only the sky's own fallback measure reads it, a game reads engine.calendar.daylight @internal */
  get daylight() { return Math.max(0, this.sunHeight); }

  /**
   * Update the signals and the dome every frame (called by the module each frame)
   * @returns {void}
   * @internal
   */
  update() { updateSky(this); }

  /**
   * Render the sky into an environment map. Only after this call is anything built: a PMREM target, rebuilt when the sky changed and interval seconds passed
   * (default 1, 4 on a low-tier device). With into, that object's .environment gets the map at each rebuild (a map you wrote there yourself stays); without it nothing
   * is written anywhere and you read handle.texture. handle.remove() takes the map off and frees it. One at a time. Intensity and rotation are three.js: scene.environmentIntensity.
   * @example const env = engine.gfx.sky.addEnvironment({ into: engine.scene });
   * @example env.remove();
   * @param {{ into?: { environment: any }, interval?: number }} [options]
   * @returns {{ readonly texture: import('three/webgpu').Texture | null, remove(): void }}
   */
  addEnvironment(options) { return environmentMethods._envStart.call(this, options); }

  /**
   * Live GPU TSL `vec3` color scaled to this physical sky's radiance (keeps unlit clouds/particles/emissives from turning gray under auto-exposure).
   * @param {any} [tint=0xffffff]
   * @param {{ mode?: 'sunlit' | 'sky' | 'emissive', boost?: number, tintBySky?: number }} [opts]
   */
  radianceColor(tint = 0xffffff, opts) { return skyRadianceColor(this.engine, tint, opts); }
}
// Mixed in from environment.js; methods the class already defines are kept
for (const [k, f] of Object.entries(environmentMethods)) if (!Object.hasOwn(Sky.prototype, k)) Sky.prototype[k] = f;
