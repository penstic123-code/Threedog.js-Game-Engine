// engine.gfx.areas: look data that belongs to a place, not to the whole game (the engine's post-process volume). An area is a box in the world carrying exposure
// settings (compensation in stops, the multiplier range min / max) and an ambient strength (the sky light that leaks through walls: scene.environmentIntensity and the
// lights handed to scale()). While the camera is inside, the area's values apply; across `blend` metres inside its edge they fade in from whatever applies outside, so
// walking through a doorway is a gradual change and never a switch. Later areas lie over earlier ones (add order is priority). The auto exposure effect reads the
// exposure part (exposureCore.js, in 3.x and in native alike); the ambient part is applied here, to the scene's environment and to the lights handed to scale().
// One owner: nothing else writes these values while an area is present, and with no area nothing is written at all.
import { Vector3, MathUtils } from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';

const gpuPositive = x => Number.isFinite(x) && Math.fround(x) > 0 && Number.isFinite(Math.fround(x));
const lerp = (/** @type {number} */ a, /** @type {number} */ b, /** @type {number} */ t) => t === 1 ? b : a + (b - a) * t;

/**
 * @typedef {{ name?: string, box: { min: number[], max: number[] }, blend?: number, exposure?: { compensation?: number, min?: number, max?: number }, ambient?: number }} AreaSpec
 */

export class Areas {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal the engine this belongs to */ this.e = engine;
    /** @type {{ spec: AreaSpec, weight: number }[]} */ this._list = [];
    this._comp = 0; this._ambient = 1;
    /** @type {Map<any, { base: number, wrote: number, count: number }>} */ this._lights = new Map();
    this._env = { scene: null, base: NaN, wrote: NaN };
    this._at = new Vector3();
    this._hook = engine.onBeforeDraw(ctx => this._frame(ctx.camera));
  }

  /**
   * Add an area. box: { min, max } corners in world units; blend: metres inside the edge over which it fades in (default 1; 0 = a hard edge);
   * exposure.compensation: stops added to the picture's target (+ brighter); exposure.min / max: hard multiplier bounds. Omitted bounds inherit unless they conflict with a later explicit bound.
   * ambient: factor on the sky light (scene.environmentIntensity and the lights handed to scale()), 1 = unchanged. set(patch) changes it in place.
   * @param {AreaSpec} spec
   * @returns {{ name: string, remove(): void, set(patch: Partial<AreaSpec>): void, readonly weight: number }}
   */
  add(spec) {
    const entry = { spec: this._validate(spec), weight: 0 };
    this._list.push(entry);
    return { name: /** @type {string} */ (entry.spec.name), get weight() { return entry.weight; },
      remove: () => { this._list = this._list.filter(a => a !== entry); },
      set: patch => {
        entry.spec = this._validate({ ...entry.spec, ...patch, exposure: { ...entry.spec.exposure, ...patch.exposure } });
      } };
  }

  /** @internal Validate the complete edit before replacing the live area. */
  _validate(spec) {
    const { box, blend = 1, exposure = {}, ambient } = spec ?? /** @type {any} */ ({});
    const bad = !box || ![box.min, box.max].every(v => Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)) || [0, 1, 2].some(i => box.min[i] > box.max[i]);
    if (bad) throw codedError('areas-option', `engine.gfx.areas.add({ box }): box is { min: [x, y, z], max: [x, y, z] } in world units with min <= max, got ${JSON.stringify(box)}`);
    if (!(blend >= 0) || !Number.isFinite(blend)) throw codedError('areas-option', `engine.gfx.areas.add({ blend }): metres, 0 or more, got ${blend}`);
    const { min, max, compensation = 0 } = exposure;
    if (!Number.isFinite(compensation) || !gpuPositive(2 ** compensation))
      throw codedError('areas-option', 'area exposure.compensation must give a finite positive GPU multiplier in EV stops');
    if ((min !== undefined && !gpuPositive(min)) || (max !== undefined && !gpuPositive(max)) || (min !== undefined && max !== undefined && max < min))
      throw codedError('areas-option', `engine.gfx.areas.add({ exposure }): min and max are multipliers above 0 with min <= max, got min ${min}, max ${max}`);
    if (ambient !== undefined && ambient !== 0 && !gpuPositive(ambient)) throw codedError('areas-option', `engine.gfx.areas.add({ ambient }): a factor of 0 or more, got ${ambient}`);
    return { ...spec, name: spec.name ?? `area${this._list.length + 1}`, blend,
      box: { min: [...box.min], max: [...box.max] }, exposure: { ...exposure } };
  }

  /**
   * Also scale this light's intensity by the areas' ambient factor (a hemisphere or ambient light of the game's; the engine's default ambient is scene.environment, already in).
   * Its intensity at the time is the 1.0 value; a later write by the game becomes the new one. remove() puts the intensity back.
   * @param {{ intensity: number }} light
   */
  scale(light) {
    let state = this._lights.get(light);
    if (!state) this._lights.set(light, state = { base: NaN, wrote: NaN, count: 0 });
    state.count++;
    let active = true;
    return { remove: () => {
      if (!active) return;
      active = false;
      if (--state.count || this._lights.get(light) !== state) return;
      this._lights.delete(light);
      if (state.wrote === light.intensity) this._writeAmbient(() => { light.intensity = state.base; });
    } };
  }

  /** @internal Probe invalidation and capture share the same unscaled light inputs. */
  worldIntensity(object) {
    const env = object === this.e.scene;
    const state = env ? this._env.scene === object && this._env : this._lights.get(object);
    const value = env ? object.environmentIntensity : object.intensity;
    return state && state.wrote === value ? state.base : value;
  }

  /** @internal Lift only this view's own writes during a synchronous world capture. */
  suspendAmbient() {
    if (this._ambient === 1) return null;
    const restored = [];
    const lift = (object, key, state) => {
      const value = object[key], base = this.worldIntensity(object);
      if (value !== base) { restored.push([object, key, value, base, state]); object[key] = base; }
    };
    const undo = () => this._writeAmbient(() => {
      for (const [object, key, value, base, state] of restored) {
        const owner = object === this.e.scene ? this._env : this._lights.get(object);
        if (owner === state && state.wrote === value && object[key] === base) object[key] = value;
      }
    });
    try {
      this._writeAmbient(() => {
        lift(this.e.scene, 'environmentIntensity', this._env);
        for (const [light, state] of this._lights) lift(light, 'intensity', state);
      });
    } catch (err) { undo(); throw err; }
    return undo;
  }

  /** The blended ambient factor now (1 = no area changes the sky light) @internal */
  get ambient() { return this._ambient; }

  /** The areas now: name and how much each applies (0..1) @returns {{ name: string, weight: number }[]} @internal */
  list() { return this._list.map(a => ({ name: /** @type {string} */ (a.spec.name), weight: a.weight })); }

  /**
   * What exposure should use now: compensation (stops), and min / max blended from `base` toward each area's, in log steps (a stop is a stop at either end of the range).
   * @param {{ min: number, max: number }} base the range outside every area
   * @returns {{ compensation: number, min: number, max: number }}
   * @internal
   */
  exposure(base) {
    let lo = Math.log2(base.min), hi = Math.log2(base.max);
    for (const { spec, weight } of this._list) {
      if (!weight) continue;
      const { min, max } = spec.exposure ?? {};
      if (min === undefined && max === undefined) continue;
      // Resolve a one-sided override against the inherited range before blending. Both endpoints
      // then approach a valid interval smoothly, even when the later area lies entirely outside it.
      const ceiling = max === undefined ? hi : Math.log2(max);
      const targetLo = min === undefined ? Math.min(lo, ceiling) : Math.log2(min);
      const targetHi = Math.max(ceiling, targetLo);
      lo = lerp(lo, targetLo, weight);
      hi = lerp(hi, targetHi, weight);
    }
    return { compensation: this._comp, min: 2 ** lo, max: Math.max(2 ** hi, 2 ** lo) };
  }

  /** @param {any} camera */
  _frame(camera) {
    if (!this._list.length && this._ambient === 1 && this._comp === 0) return;
    const p = camera.getWorldPosition(this._at);
    let comp = 0, ambient = 1;
    for (const a of this._list) {
      const { box, blend } = /** @type {{ box: any, blend: number }} */ (a.spec);
      const depth = Math.min(p.x - box.min[0], box.max[0] - p.x, p.y - box.min[1], box.max[1] - p.y, p.z - box.min[2], box.max[2] - p.z);
      a.weight = depth < 0 ? 0 : blend > 0 ? MathUtils.smoothstep(depth / blend, 0, 1) : 1;
      if (!a.weight) continue;
      if (a.spec.exposure?.compensation !== undefined) comp = lerp(comp, a.spec.exposure.compensation, a.weight);
      if (a.spec.ambient !== undefined) ambient = lerp(ambient, a.spec.ambient, a.weight);
    }
    this._comp = comp;
    const changed = ambient !== this._ambient;
    this._ambient = ambient;
    if (changed || ambient !== 1) this._applyAmbient(ambient);
  }

  /** Writes scale base x factor; whatever the scene holds that is not what was written here is a write by the game and becomes the new base */
  _writeAmbient(write) {
    const pic = this.e._picture, was = pic?.drawing;
    if (pic) pic.drawing = true;   // the engine's own write to the picture, not the game's (core/inspect/pictureWriters.js)
    try { write(); } finally { if (pic) pic.drawing = was; }
  }

  _applyAmbient(/** @type {number} */ f) {
    this._writeAmbient(() => {
      const put = (/** @type {any} */ o, /** @type {string} */ key, /** @type {{ base: number, wrote: number }} */ st, factor = f) => {
        if (o[key] !== st.wrote) st.base = o[key];
        const v = st.base * factor;
        if (o[key] !== v) o[key] = v;
        st.wrote = o[key];
      };
      const scene = this.e.scene, old = this._env;
      // Once the original intensity is restored, no future frame needs the old scene.
      if (scene !== old.scene || f === 1) {
        if (old.scene) put(old.scene, 'environmentIntensity', old, 1);
        this._env = { scene: f === 1 ? null : scene, base: NaN, wrote: NaN };
      }
      if (f !== 1) put(scene, 'environmentIntensity', this._env);
      for (const [light, st] of this._lights) put(light, 'intensity', st);
    });
  }

  /** @internal engine.dispose() */
  dispose() {
    this._hook.remove();
    this._list = [];
    if (this._ambient !== 1) this._applyAmbient(1);
    this._lights.clear();
  }
}
