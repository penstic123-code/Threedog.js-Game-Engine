// The light environment of the sky (helper of Sky.js): the physical atmosphere (atmosphere.js, one CPU implementation shared with native) turned into
// what the picture reads: the sun's colour and illuminance, the sky-view table as a texture the dome samples, and the overrides a stylized game puts on top.
// Design: docs/plans/native/2026-12-08-light-environment-design.md §3, §4 (step S2).
// Why on the CPU: the sun light needs its colour and illuminance on the CPU, and a Node check can read the very same functions the GPU table was built from.
// Why sliced: the sky-view table costs 70-110 ms to build in one go; it is rebuilt when the sun has moved LUT_STEP_DEG (an angle, not a frame count) and
// the rows are an engine.jobs generator (a third of a row per step), so the frame budget of engine.jobs, shared with every other build job (the environment map included), decides how many fit.
import * as THREE from 'three/webgpu';
import { createAtmosphere, EARTH, SKYVIEW_SIZE, SUN_ANGULAR_DIAMETER_DEG } from './atmosphere.js';
import { codedError } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { luminance, lumaOf } from '../../render/fxNumbers.js';
import { resetExposure } from '../../render/exposureCore.js';
import { checkKeyframes } from './shader.js';

/** The sun may move this far (degrees of elevation) before the sky-view table is built again. A physical limit of the eye is about 0.5 degree of sky colour change; 0.25 keeps it below that. */
const LUT_STEP_DEG = 0.25;
/** Steps per sky-view row: engine.jobs ends a frame's run after the step that crosses its budget, so a frame overshoots by up to one step. A whole row is about
 *  1.2 ms on a desktop CPU (2.4 ms at the 99th percentile), on a budget of 2.4-3 ms: a third of a row keeps the overshoot near 0.4 ms */
const ROW_PARTS = 3;
/** A sun whose elevation changed this far (degrees) between two frames was not moving: the time was set (a skip, a load, a scenario). The table is then built whole, once, like at loading: sliced it would show the old sky for a second. Real motion is a fraction of a degree per frame, a day of 40 s about 0.3. */
const JUMP_DEG = 5;
const DEG = Math.PI / 180;
/** The sun disc is drawn into a half float: its true luminance (about 1.6e9 cd/m2) would overflow, so the disc is capped at 6e4 cd/m2 (design §4). Only the picture of the disc, never the light. */
const DISC_CAP = 6e4 / 1000;   // scene units (render/units.js UNIT)
const OVERRIDE_KEYS = ['name', 'sun', 'sky', 'radiance', 'keyframes'];
const tables = new Map();      // planet fields (JSON) -> atmosphere: the transmittance and multiple-scattering tables take ~0.3 s and depend on the planet only

// A caller may edit the two RGB arrays. Keep both the shared Earth defaults and cached tables independent of those edits.
function copyPlanet(planet) {
  const p = { ...planet };
  if (p.rayleighScattering) p.rayleighScattering = p.rayleighScattering.slice();
  if (p.ozoneAbsorption) p.ozoneAbsorption = p.ozoneAbsorption.slice();
  return p;
}

const atmosphereFor = planet => {
  const key = JSON.stringify(planet);
  let a = tables.get(key);
  if (!a) { a = createAtmosphere(planet); tables.set(key, a); }
  return a;
};

// Shared 1x1 dummy sky-view texture for stylized mode (zero 192x108 LUT allocation & 0 ms CPU startup).
const DUMMY_SKYVIEW = (() => {
  const t = new THREE.DataTexture(new Uint16Array([0, 0, 0, 0x3c00]), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.generateMipmaps = false;
  t.needsUpdate = true;
  t.name = 'sky-view-dummy';
  return t;
})();

function skyViewTexture() {
  const [W, H] = SKYVIEW_SIZE;
  // Half floats let every GPU filter the table linearly.
  const texture = new THREE.DataTexture(new Uint16Array(W * H * 4), W, H, THREE.RGBAFormat, THREE.HalfFloatType);
  texture.minFilter = texture.magFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  texture.name = 'sky-view';
  return texture;
}

const drawsSky = o => o.radiance !== undefined || o.keyframes !== undefined;

// Analytic stylized day/dusk/blue-hour/midnight stops keyed by sin(sunElevation) in [-1, 1].
// All values sit in normalized 0..4 PBR space so PointLight(2..8), emissiveIntensity(1..3) and bloom(1.05) work out of the box.
const _cTmp = new THREE.Color();
const hexLin = h => { _cTmp.setHex(h); return [_cTmp.r, _cTmp.g, _cTmp.b]; };
const STYLIZED_STOPS = [
  { e: -0.45, zenith: hexLin(0x090f1d), mid: hexLin(0x131e30), horizon: hexLin(0x212f44), glow: hexLin(0x3e5270), mie: 0.14, sun: hexLin(0x9bb2d6), sunI: 0.18 }, // R39: analytic sky palette curve
  { e: -0.18, zenith: hexLin(0x0d1629), mid: hexLin(0x1a2840), horizon: hexLin(0x2d3f59), glow: hexLin(0x4f6687), mie: 0.18, sun: hexLin(0xa8bfe0), sunI: 0.24 }, // R39: analytic sky palette curve
  { e: -0.04, zenith: hexLin(0x142147), mid: hexLin(0x3b3563), horizon: hexLin(0x8f5243), glow: hexLin(0xd97343), mie: 0.40, sun: hexLin(0xff9d5c), sunI: 0.85 }, // R39: analytic sky palette curve
  { e:  0.08, zenith: hexLin(0x1b305e), mid: hexLin(0x554970), horizon: hexLin(0xd47640), glow: hexLin(0xf08c3a), mie: 0.48, sun: hexLin(0xffad61), sunI: 1.85 }, // R39: analytic sky palette curve
  { e:  0.22, zenith: hexLin(0x23447d), mid: hexLin(0x635d85), horizon: hexLin(0xd98f55), glow: hexLin(0xf0a658), mie: 0.40, sun: hexLin(0xffc985), sunI: 2.15 }, // R39: analytic sky palette curve
  { e:  0.48, zenith: hexLin(0x2968bf), mid: hexLin(0x6aa3e0), horizon: hexLin(0xb8d1eb), glow: hexLin(0xf5e6c8), mie: 0.24, sun: hexLin(0xfff6e8), sunI: 2.55 }, // R39: analytic sky palette curve
  { e:  1.00, zenith: hexLin(0x2362ba), mid: hexLin(0x63a0e0), horizon: hexLin(0xbad4ed), glow: hexLin(0xf5ebd6), mie: 0.20, sun: hexLin(0xfffaf0), sunI: 2.70 }, // R39: analytic sky palette curve
];
const lerp3 = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
function evalStylizedCurve(sinElev) {
  const S = STYLIZED_STOPS;
  if (sinElev <= S[0].e) return S[0];
  if (sinElev >= S[S.length - 1].e) return S[S.length - 1];
  let i = 0;
  while (i < S.length - 2 && sinElev > S[i + 1].e) i++;
  const a = S[i], b = S[i + 1], t = (sinElev - a.e) / (b.e - a.e);
  const st = t * t * (3 - 2 * t);
  return {
    zenith: lerp3(a.zenith, b.zenith, st),
    mid: lerp3(a.mid, b.mid, st),
    horizon: lerp3(a.horizon, b.horizon, st),
    glow: lerp3(a.glow, b.glow, st),
    mie: a.mie + (b.mie - a.mie) * st,
    sun: lerp3(a.sun, b.sun, st),
    sunI: a.sunI + (b.sunI - a.sunI) * st,
  };
}

/** A colour an override gives, as linear rgb: a THREE.Color, hex number, css string or [r, g, b] array (already linear, scene units) */
const rgbOf = (v, where) => {
  if (Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) return v.slice();
  if (typeof v === 'number' || typeof v === 'string' || v?.isColor) { const c = new THREE.Color(v); return [c.r, c.g, c.b]; }   // THREE.Color converts hex / css from sRGB to linear itself
  throw codedError('sky-option', `engine.gfx.sky.override(${where}): a colour is a THREE.Color, 0xrrggbb, a css string or a linear [r, g, b]; got ${JSON.stringify(v)}`);
};
const numOf = (v, where) => {
  if (!(typeof v === 'number' && v >= 0 && Number.isFinite(v))) throw codedError('sky-option', `engine.gfx.sky.override(${where}): a number of 0 or more (scene units, render/units.js); got ${JSON.stringify(v)}`);
  return v;
};

/**
 * Keyframe rows [time 0-1, zenith, horizon, sunColor, ambient] as colours, checked, with the two numbers the picture reads from them: the brightest row's sky light (ambient x the
 * mean luminance of zenith and horizon) and its ambient column. A weather tint (grey rain) is a colour under that brightest sky, so it follows the sky's light as a share of the peak (frame.js);
 * a skybox is at full brightness at the peak ambient. The colours are linear scene-unit radiance, like the model's (a hex number is read as sRGB and converted).
 */
function parseKeyframes(rows) {
  checkKeyframes(rows);
  const parsed = rows.map(k => [k[0], new THREE.Color(k[1]), new THREE.Color(k[2]), new THREE.Color(k[3]), k[4]]);
  return { rows: parsed, lightPeak: Math.max(...parsed.map(k => skyLight(k[1], k[2], k[4]))), ambientPeak: Math.max(...parsed.map(k => k[4])) };
}

/** Brightness of the sky's ambient light for one colour pair: ambient x the mean luminance of the zenith and horizon colours (linear) */
export const skyLight = (top, horizon, ambient) => ambient * (lumaOf(top) + lumaOf(horizon)) / 2;

export class SkyLight {
  /** @param {any} sky @param {object} [opts] sky() options ({ mode, atmosphere, zenith, mid, horizon, glow, mie, sunIntensity, ambient }) */
  constructor(sky, opts = {}) {
    this.sky = sky;
    const mode = opts.mode ?? (opts.atmosphere != null ? 'physical' : 'stylized');
    if (mode !== 'stylized' && mode !== 'physical') {
      throw codedError('sky-option', `sky({ mode: ${JSON.stringify(mode)} }): mode must be 'stylized' or 'physical'`);
    }
    this.mode = mode;
    this._planet = copyPlanet(opts.atmosphere);
    this.stylized = {
      zenith: opts.zenith != null ? rgbOf(opts.zenith, 'sky({ zenith })') : null,
      mid: opts.mid != null ? rgbOf(opts.mid, 'sky({ mid })') : null,
      horizon: opts.horizon != null ? rgbOf(opts.horizon, 'sky({ horizon })') : null,
      glow: opts.glow != null ? rgbOf(opts.glow, 'sky({ glow })') : null,
      mie: opts.mie != null ? numOf(opts.mie, 'sky({ mie })') : null,
      sunIntensity: opts.sunIntensity != null ? numOf(opts.sunIntensity, 'sky({ sunIntensity })') : null,
      ambient: opts.ambient != null ? numOf(opts.ambient, 'sky({ ambient })') : 0.85,
    };
    this.atm = mode === 'physical' ? atmosphereFor(this._planet) : null;
    this.texture = this.atm ? skyViewTexture() : DUMMY_SKYVIEW;
    /** The dome's { value } objects of the light environment: sky.uniforms takes them (shader.js reads them back each render) */
    this.uniforms = {
      uSkyView: { value: this.texture }, uSkyViewMap: { value: new THREE.Vector3() },
      uSkyMode: { value: this.mode === 'physical' ? 1 : 0 },
      uSkyStylized: { value: this.mode === 'stylized' ? 1 : 0 },
      uMid: { value: new THREE.Color(0x888888) },
      uGlow: { value: new THREE.Color(0xffffff) },
      uMie: { value: 0.6 },
      uSkyAmbient: { value: this.stylized.ambient },
      uSunRadiance: { value: new THREE.Vector3() }, uSunCosEdge: { value: Math.cos(SUN_ANGULAR_DIAMETER_DEG / 2 * DEG) }, uSunDisc: { value: 1 },
      uSkyGain: { value: new THREE.Vector3(1, 1, 1) }, uCloudLight: { value: 1 },
      uTintLuma: { value: 1 }, uTintTop: { value: 0 }, uTintHorizon: { value: 0 }, uTintNorm: { value: new THREE.Vector3(1, 1, 1) }, uFlash: { value: new THREE.Vector2() },
    };
    /** @type {any} the finished table (RGB floats, buildSkyView's shape) the texture and the readings come from */ this.view = null;
    this.cloudLight = 1;                  // what a white cloud shows (scene units); the dome's uCloudLight takes it while the model draws the sky (frame.js)
    this._pending = null;                 // { elevation, next, ctl }: the job building a table, row by row; ctl.abort() drops it
    this.version = 0;                     // +1 for each finished table
    /** @type {{ name: string, sun?: any, sky?: any, radiance?: Function, keyframes?: any }[]} later entries win */ this._overrides = [];
    /** @type {number[] | null} the active keyframes' sun colour this frame (normalised to luminance 1, frame.js) */ this.keyframeSun = null;
    /** @type {{ top: number[], horizon: number[], ambient: number } | null} the active keyframes' zenith / horizon colours and ambient now (linear rgb, frame.js) */ this.keyframeSky = null;
    /** @type {{ zenith: number[], mid: number[], horizon: number[], glow: number[], mie: number, ambient: number } | null} */ this.stylizedSky = null;
    this._irr = null;                     // the cached sky irradiance of this.view (describe)
    /** What the last frames cost: the proof that the table is never built in one frame */
    this.stats = { builds: 0, frameRows: 0, maxRowsInFrame: 0, buildMs: this.atm ? this.atm.buildMs : 0 };
    this.sun = { dir: new THREE.Vector3(0, 1, 0), elevation: Math.PI / 2, color: [1, 1, 1], illuminance: 0, irradiance: [0, 0, 0], horizontal: 0,
      source: { color: 'model', illuminance: 'model', dir: 'model' } };
    this.skySource = { gain: 'model', tint: 'model', radiance: 'model' };
  }

  /** Live stylized palette & lighting update; pass null for any key to return it to the automatic time-of-day curve. */
  setStylized(spec) {
    if (!spec || typeof spec !== 'object') return;
    const st = this.stylized;
    for (const k of ['zenith', 'mid', 'horizon', 'glow']) {
      if (k in spec) st[k] = spec[k] == null ? null : rgbOf(spec[k], `sky.set({ ${k} })`);
    }
    for (const k of ['mie', 'sunIntensity']) {
      if (k in spec) st[k] = spec[k] == null ? null : numOf(spec[k], `sky.set({ ${k} })`);
    }
    if ('ambient' in spec) st.ambient = spec.ambient == null ? 0.85 : numOf(spec.ambient, 'sky.set({ ambient })');
    this.version++;
    if (this.sky._env) this.sky._env.deferred = true;
  }

  /** Planet of the atmosphere (engine.gfx.sky.atmosphere): a new one rebuilds the tables (about 0.3 s) and the sky-view table at once. A one-off setting call, not for every frame */
  setPlanet(planet) {
    const next = copyPlanet(planet), atm = atmosphereFor(next);
    if (this.texture === DUMMY_SKYVIEW) {
      const texture = skyViewTexture();
      try { this.sky._entries.radiance(this._shape?.radiance ?? null, texture); }
      catch (err) { texture.dispose(); throw err; }
      this.texture = this.uniforms.uSkyView.value = texture;
    }
    this._planet = next;
    this.mode = 'physical';
    this.atm = atm;
    this.stats.buildMs = this.atm.buildMs;
    this.view = null; this._irr = null; this._abort();
    this._applyShape();
  }
  get planet() {
    return copyPlanet({ ...EARTH, ...this._planet });
  }

  /** Overrides in force, newest last (their names are what describe().sky lists) */
  get overrides() { return this._overrides.map(o => o.name); }

  /**
   * Put values over the model: { sun: { color, illuminance, dir }, sky: { tint, gain }, radiance: (ctx) => node, keyframes: rows, name }. Each key is optional; a key not given stays the model's.
   * sun.color and sun.illuminance are a value or a function ({ dir, elevation, model }) => value, called each frame (a day cycle of your own). radiance and keyframes are two ways to
   * give the sky's colours (a shader function / rows by time of day): the newest override that has either one draws the sky.
   * Several overrides stack, the newest wins per value. Returns a handle: remove() takes this one away and the model's values (or an older override's) are back.
   */
  override(spec) {
    if (!spec || typeof spec !== 'object') throw codedError('sky-option', 'engine.gfx.sky.override({ sun?, sky?, radiance? }): pass an object; each part is optional');
    for (const k of Object.keys(spec)) if (!OVERRIDE_KEYS.includes(k)) throw codedError('sky-option', `engine.gfx.sky.override({ ${k} }): the parts are sun { color, illuminance, dir }, sky { tint, gain }, radiance (a tsl function dir -> radiance in scene units) and keyframes (rows [time, zenith, horizon, sunColor, ambient])`);
    const o = { name: spec.name ?? 'override' };
    if (spec.sun) {
      const bad = Object.keys(spec.sun).find(k => !['color', 'illuminance', 'dir'].includes(k));
      if (bad) throw codedError('sky-option', `engine.gfx.sky.override({ sun: { ${bad} } }): the sun's values are color, illuminance (scene units) and dir`);
      o.sun = {};
      // a function is called once now with the sun as it is, so a function that returns a bad value throws here and changes nothing, not from inside a frame
      if (spec.sun.color !== undefined) { o.sun.color = spec.sun.color; rgbOf(this._val(o.sun.color), '{ sun: { color } }'); if (typeof o.sun.color !== 'function') o.sun.color = rgbOf(o.sun.color, '{ sun: { color } }'); }
      if (spec.sun.illuminance !== undefined) { o.sun.illuminance = spec.sun.illuminance; numOf(this._val(o.sun.illuminance), '{ sun: { illuminance } }'); }
      if (spec.sun.dir !== undefined) {
        const d = new THREE.Vector3().copy(spec.sun.dir);
        if (!(d.lengthSq() > 0)) throw codedError('sky-option', 'engine.gfx.sky.override({ sun: { dir } }): dir is a vector toward the sun, not zero');
        o.sun.dir = d.normalize();
      }
    }
    if (spec.sky) {
      const bad = Object.keys(spec.sky).find(k => !['tint', 'gain'].includes(k));
      if (bad) throw codedError('sky-option', `engine.gfx.sky.override({ sky: { ${bad} } }): the sky's values are tint (multiplies the radiance per channel) and gain (multiplies its brightness)`);
      o.sky = {};
      if (spec.sky.tint !== undefined) o.sky.tint = rgbOf(spec.sky.tint, '{ sky: { tint } }');
      if (spec.sky.gain !== undefined) o.sky.gain = numOf(spec.sky.gain, '{ sky: { gain } }');
    }
    if (spec.radiance !== undefined) {
      if (typeof spec.radiance !== 'function') throw codedError('sky-option', 'engine.gfx.sky.override({ radiance }): a tsl function ({ dir, sunDir, ... }) => vec3 node, radiance in scene units');
      o.radiance = spec.radiance;
    }
    if (spec.keyframes !== undefined) o.keyframes = parseKeyframes(spec.keyframes);
    this._setOverrides([...this._overrides, o]);
    return { name: o.name, remove: () => { if (this._overrides.includes(o)) this._setOverrides(this._overrides.filter(v => v !== o)); } };
  }

  // A rejected hook must leave the previous entries in force, including a handle whose removal exposed a bad hook.
  _setOverrides(next) {
    this.sky._entries.radiance(next.findLast(drawsSky)?.radiance ?? null);
    this._overrides = next;
    this._applyShape();
  }

  /** Analytic normalized sun model for stylized mode */
  _stylizedSunAt(elevation) {
    const cur = evalStylizedCurve(Math.sin(elevation));
    const y = luminance(cur.sun[0], cur.sun[1], cur.sun[2]);
    const color = y > 0 ? [cur.sun[0] / y, cur.sun[1] / y, cur.sun[2] / y] : [1, 1, 1];
    const illuminance = this.stylized.sunIntensity ?? cur.sunI;
    return { color, illuminance, curve: cur };
  }

  /** A sun value that is a function of the sun (override sun.color / illuminance), called with the sun now; any other value as it is */
  _val(x) {
    const model = this.mode === 'physical' ? this.atm.sunAt(this.sun.elevation) : this._stylizedSunAt(this.sun.elevation);
    return typeof x === 'function' ? x({ dir: this.sun.dir, elevation: this.sun.elevation, model }) : x;
  }

  /** The newest override that gives `pick(o)`, or null */
  _latest(pick) {
    for (let i = this._overrides.length - 1; i >= 0; i--) { const v = pick(this._overrides[i]); if (v !== undefined) return { v, name: this._overrides[i].name }; }
    return null;
  }

  /** The newest override that gives the sky's colours, by radiance or by keyframes (one source for the dome: the newest wins), or null */
  get _shape() { return this._overrides.findLast(drawsSky) ?? null; }

  /** The keyframes drawing the sky now ({ rows, lightPeak, ambientPeak, name }), or null while the model or a radiance function does */
  get kf() { return this._shape?.keyframes ?? null; }

  /** Publish the mode and gains once the dome has accepted the new texture or radiance hook. */
  _applyShape() {
    const o = this._shape;
    if (o?.keyframes) {
      this.uniforms.uSkyMode.value = 0;
      this.uniforms.uSkyStylized.value = 0;
    } else if (o?.radiance) {
      this.uniforms.uSkyMode.value = 1;
      this.uniforms.uSkyStylized.value = 0;
    } else if (this.mode === 'stylized') {
      this.uniforms.uSkyMode.value = 0;
      this.uniforms.uSkyStylized.value = 1;
    } else {
      this.uniforms.uSkyMode.value = 1;
      this.uniforms.uSkyStylized.value = 0;
    }
    if (!o?.keyframes) { this.keyframeSun = null; this.keyframeSky = null; }
    this._applySky();
  }

  _applySky() {
    const g = this._latest(o => o.sky?.gain), t = this._latest(o => o.sky?.tint);
    const gain = g?.v ?? 1, tint = t?.v ?? [1, 1, 1];
    this.uniforms.uSkyGain.value.set(tint[0] * gain, tint[1] * gain, tint[2] * gain);
    this.skySource = { gain: g ? `override:${g.name}` : 'model', tint: t ? `override:${t.name}` : 'model', radiance: this._shape ? `override:${this._shape.name}` : 'model' };
  }

  /** The sun for a sun at `d` (unit vector toward the sun): model values, with the newest overrides over them. Writes this.sun */
  _sun(d) {
    const elevation = Math.asin(Math.max(-1, Math.min(1, d.y)));
    const m = this.mode === 'physical' ? this.atm.sunAt(elevation) : this._stylizedSunAt(elevation);
    const s = this.sun;
    // the keyframes' sun colour is an override value like sun.color: the newest override that gives one wins
    const c = this._latest(o => o.sun?.color ?? (o.keyframes && o.keyframes === this.kf ? this.keyframeSun ?? undefined : undefined)), i = this._latest(o => o.sun?.illuminance);
    s.dir.copy(d); s.elevation = elevation;
    s.color = c ? rgbOf(this._val(c.v), 'sun.color') : m.color;
    s.illuminance = i ? numOf(this._val(i.v), 'sun.illuminance') : m.illuminance;
    // the model's colour is irradiance / illuminance (luminance 1): an override of only one of them keeps the other's meaning
    s.irradiance = [s.color[0] * s.illuminance, s.color[1] * s.illuminance, s.color[2] * s.illuminance];
    s.horizontal = s.illuminance * Math.max(0, Math.sin(elevation));
    s.source = { color: c ? `override:${c.name}` : 'model', illuminance: i ? `override:${i.name}` : 'model', dir: this._latest(o => o.sun?.dir) ? `override:${this._latest(o => o.sun?.dir).name}` : 'model' };
    if (this.mode === 'stylized') {
      const cur = m.curve, st = this.stylized;
      this.stylizedSky = {
        zenith: st.zenith ?? cur.zenith,
        mid: st.mid ?? cur.mid,
        horizon: st.horizon ?? cur.horizon,
        glow: st.glow ?? cur.glow,
        mie: st.mie ?? cur.mie,
        ambient: st.ambient,
      };
    }
    return s;
  }

  /** Disc radiance (scene units) of the sun from its irradiance, capped for the half float (see DISC_CAP); the disc is one colour, drawn on the dome only */
  _disc() {
    if (this.mode === 'stylized' && !this._shape?.radiance) {
      const dayVis = Math.max(0, Math.min(1, (Math.sin(this.sun.elevation) + 0.04) / 0.14));
      const discScale = 3.2 * dayVis;
      this.uniforms.uSunRadiance.value.set(this.sun.color[0] * discScale, this.sun.color[1] * discScale, this.sun.color[2] * discScale);
      return;
    }
    const half = SUN_ANGULAR_DIAMETER_DEG / 2 * DEG, omega = 2 * Math.PI * (1 - Math.cos(half)), irr = this.sun.irradiance;
    const L = irr.map(v => v / omega), k = Math.min(1, DISC_CAP / Math.max(...L, 1e-30));
    this.uniforms.uSunRadiance.value.set(L[0] * k, L[1] * k, L[2] * k);
  }

  /**
   * Every frame: take the sun's direction, give the sun its values and keep the sky-view table in step with it. Returns this.sun.
   * In stylized mode: 0 ms analytic update (no 192x108 LUT build). In physical mode: first table built whole, later ones sliced via engine.jobs.
   */
  update(dir) {
    const s = this._sun(dir);
    this.stats.frameRows = 0;
    const stepped = this._lastElevation === undefined || Math.abs(s.elevation - this._lastElevation) > JUMP_DEG * DEG;
    const hadLast = this._lastElevation !== undefined;
    this._lastElevation = s.elevation;
    if (this.mode === 'stylized') {
      const jumped = this._jumped;
      if (jumped || (hadLast && stepped)) {
        this._jumped = false;
        this.version++;
        // A direct clock edit can cross the same threshold without a skip
        // event. Ask for a budgeted check alongside the exposure reset.
        const env = this.sky._env;
        if (env && (jumped || env.automaticInterval)) env.deferred = true;
        resetExposure(this.sky.engine);
      } else if (this.version === 0) {
        this.version = 1;
      }
      // Track stylized cloud illumination across day/dusk/night (no double-dimming with nightDim in shader).
      const nightT = Math.min(1, Math.max(0, -Math.sin(s.elevation) * 4));
      this.cloudLight = 1 - nightT * 0.74;
      this._disc();
      return s;
    }
    if (!this.view || this._jumped || stepped) {
      const wasReady = !!this.view;
      this._jumped = false;
      this.settle(s.elevation);
      if (this.sky._env) this.sky._env.deferred = true;
      if (wasReady) resetExposure(this.sky.engine);
    }
    else if (!this._pending && Math.abs(s.elevation - this.view.sunElevation) > LUT_STEP_DEG * DEG) this._build(s.elevation);
    this._disc();
    return s;
  }

  /** Queue the table for `elevation` as a job: a part of a row per step (ROW_PARTS), so engine.jobs packs as many rows into a frame as its budget allows, next to whatever else is queued; the last step publishes it */
  _build(elevation) {
    if (this.mode !== 'physical') return;
    const L = this, [W, H] = SKYVIEW_SIZE, st = this.stats, ctl = new AbortController(), p = this._pending = { elevation, next: 0, ctl };
    this.sky.engine.jobs.add(function* skyViewTable() {
      let view = null;
      while (p.next < H) {
        for (let k = 0; k < ROW_PARTS; k++) {
          view = L.atm.buildSkyView(elevation, { rows: [p.next, p.next + 1], cols: [Math.round(k * W / ROW_PARTS), Math.round((k + 1) * W / ROW_PARTS)], into: view });
          if (k < ROW_PARTS - 1) yield;
        }
        p.next++; st.frameRows++; st.maxRowsInFrame = Math.max(st.maxRowsInFrame, st.frameRows);
        yield;
      }
      L._pending = null;
      L._publish(view);
    }, { signal: ctl.signal, valid: () => true })   // valid: a save load must not drop it half built (the table would then never finish); settle() aborts it when the time jumped
      .catch(err => { if (L._pending === p) L._pending = null; reportError(L.sky.engine, err, 'sky-view table'); });
  }

  /** Drop the table being built, if any */
  _abort() { this._pending?.ctl.abort(); this._pending = null; }

  /** Finish the table now, whole: loading, a scene state replaced (a jump in time) and tests; never from a frame's update once the first table exists */
  settle(elevation = this.sun.elevation) {
    if (this.mode !== 'physical') { this.version++; return; }
    this._abort();
    this._publish(this.atm.buildSkyView(elevation));
  }

  /** A scene state replaced (a load, a scenario): the next frame builds the table whole at the new sun, even when it is near the old one's (the sky around it changed too) */
  jump() { this._jumped = true; }

  /** A finished table becomes the texture the dome samples; the readings that depend on it are made again when asked */
  _publish(view) {
    const [W, H] = SKYVIEW_SIZE, src = view.data, dst = this.texture.image.data, toHalf = THREE.DataUtils.toHalfFloat, one = toHalf(1);
    for (let i = 0, n = W * H; i < n; i++) {
      dst[i * 4] = toHalf(src[i * 3]); dst[i * 4 + 1] = toHalf(src[i * 3 + 1]); dst[i * 4 + 2] = toHalf(src[i * 3 + 2]); dst[i * 4 + 3] = one;
    }
    this.texture.needsUpdate = true;
    this.view = view; this._irr = null; this.version++; this.stats.builds++;
    this.uniforms.uSkyViewMap.value.set(view.dip, view.rangeUp, view.rangeDown);
    // the clouds are lit by the sun on a horizontal plane and by the whole sky: the Lambert radiance of a white cloud (a coarse 24 x 24 sky integral, the cloud's colour multiplies it)
    const sky = this.atm.skyIrradiance(view, 24);
    this.cloudLight = (this.sun.horizontal + luminance(sky[0], sky[1], sky[2])) / Math.PI;
  }

  /** Sky radiance (scene units, linear rgb) toward elevation / azimuth-from-the-sun, radians, from the table in use (with the sky overrides' gain and tint) */
  radiance(elevation, azimuth, out = [0, 0, 0]) {
    if (this.mode === 'stylized') {
      const st = this.stylizedSky;
      if (!st) { out[0] = out[1] = out[2] = 0; return out; }
      const y = Math.max(0, Math.sin(elevation));
      const g = this.uniforms.uSkyGain.value;
      const amb = st.ambient;
      for (let c = 0; c < 3; c++) {
        const lower = st.horizon[c] + (st.mid[c] - st.horizon[c]) * Math.min(1, y / 0.35);
        const col = y < 0.35 ? lower : st.mid[c] + (st.zenith[c] - st.mid[c]) * Math.min(1, (y - 0.35) / 0.65);
        out[c] = col * amb * (c === 0 ? g.x : c === 1 ? g.y : g.z);
      }
      return out;
    }
    this.atm.skyRadiance(this.view, elevation, azimuth, out);
    const g = this.uniforms.uSkyGain.value;
    out[0] *= g.x; out[1] *= g.y; out[2] *= g.z;
    return out;
  }

  /** Illuminance of the whole sky on an upward plane (scene units rgb), atmosphere.js's own integral of the table in use, cached per table */
  get skyIrradiance() {
    const g = this.uniforms.uSkyGain.value, shape = this._shape;
    // a radiance function is shader code: it cannot be integrated on the CPU, so there is no reading (the environment map and the dome carry it)
    if (shape?.radiance) return null;
    if (shape?.keyframes) {
      const k = this.keyframeSky;
      if (!k) return null;
      // the cosine integral of a gradient that is linear in sin(elevation) from the horizon colour H to the zenith colour Z: pi * (H / 3 + 2 Z / 3); the ambient column scales it
      return k.top.map((z, c) => Math.PI * (k.horizon[c] / 3 + 2 * z / 3) * k.ambient * [g.x, g.y, g.z][c]);
    }
    if (this.mode === 'stylized') {
      const st = this.stylizedSky;
      if (!st) return null;
      const gain = [g.x, g.y, g.z];
      return [0, 1, 2].map(c => Math.PI * (st.horizon[c] * 0.28 + st.mid[c] * 0.42 + st.zenith[c] * 0.30) * st.ambient * gain[c]);
    }
    if (!this.view) return null;
    this._irr ??= this.atm.skyIrradiance(this.view);
    return [this._irr[0] * g.x, this._irr[1] * g.y, this._irr[2] * g.z];
  }

  /** Where the sky irradiance reading comes from: the model, the override that draws the sky (a radiance function adds that it is not integrated), and the gain / tint over either */
  _irradianceSource() {
    const k = this.skySource, shape = this._shape, base = shape ? `override:${shape.name}${shape.radiance ? ' (a shader function: not integrated)' : ''}` : this.mode;
    return k.gain === 'model' && k.tint === 'model' ? base : `${base} x override (gain: ${k.gain}, tint: ${k.tint})`;
  }

  /** The readings of describe().sky: each value with where it comes from */
  describe(extra = {}) {
    const s = this.sun, r = x => +x.toPrecision(6), rgb = a => a.map(r), v = this.view;
    return {
      mode: this.mode,
      model: this.mode === 'physical' ? 'Hillaire 2020 (modules/sky/atmosphere.js)' : 'Analytic 3-band + Mie stylized sky (modules/sky/light.js)',
      sun: {
        elevationDeg: r(s.elevation / DEG), dir: rgb(s.dir.toArray()),
        color: { value: rgb(s.color), source: s.source.color },
        illuminance: { value: r(s.illuminance), source: s.source.illuminance },
        dirSource: s.source.dir,
        horizontalIlluminance: r(s.horizontal),
      },
      skyIrradiance: { value: this.skyIrradiance && rgb(this.skyIrradiance), source: this._irradianceSource() },
      radiance: { source: this.skySource.radiance },
      table: { version: this.version, elevationDeg: v ? r(v.sunElevation / DEG) : null, building: !!this._pending, rowsBuilt: this._pending?.next ?? null, stepDeg: LUT_STEP_DEG },
      overrides: this.overrides,
      cost: { builds: this.stats.builds, maxRowsInFrame: this.stats.maxRowsInFrame, atmosphereMs: r(this.stats.buildMs) },
      ...extra,
    };
  }

  dispose() { this._abort(); if (this.texture !== DUMMY_SKYVIEW) this.texture.dispose(); }
}
