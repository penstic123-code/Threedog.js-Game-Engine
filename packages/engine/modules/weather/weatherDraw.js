// The drawing half of weather() (type 'picture', engine.gfx.weather): what the current weather looks and sounds like. It only reads engine.weather
// (the state half, Weather.js) and never changes it, so a game can replace this half (engine.use(myRain(), { replaces: 'weatherDraw' })) and keep the
// weather table, its save and its events.
//   shared points: sky tint, snow cover
//   rain / snow particles that follow the camera (particles.js) and stop at the first static surface overhead (overhead.js), audio rule conditions
const WEATHER_COUNT = { low: 1500, medium: 3000, high: 6000 };
import { readParams, keysSchema } from '../../core/base/params.js';
import { isOptions } from '../../core/base/util.js';
import { codedError } from '../../core/base/errorHints.js';
/** @import { WeatherParticles, WeatherParticleSystem } from '../../types/world' */
import { makeSystem, updateSystem, dropSystem, RAIN, SNOW } from './particles.js';
import { overhead } from './overhead.js';
import { Vector3 } from 'three/webgpu';

const camPos = new Vector3();

const DRAW_PARAMS = keysSchema(['particles', 'area', 'rain', 'snow']);   // the picture options of weather(): the rest are the state's
const BASE = { rain: RAIN, snow: SNOW };

/** engine.gfx.weather: particles and picture effects of the current weather @experimental */
export class WeatherDraw {
  /**
   * @internal
   * @param {any} engine
   * @param {{ particles?: number, area?: number, rain?: any, snow?: any }} [opts]
   */
  constructor(engine, { particles, area = 40, rain = {}, snow = {} } = {}) {
    /** @internal */ this.engine = engine;
    // the weather's entries on the shared sky points: taken once through ctx.mod (owned by this module, gone with it) and rewritten every frame with
    // handle.change (core/ops/sharedPoint.js), so a frame adds no entry and no cleanup handle. ctx is set by the module's install
    /** @internal */ this._ctx = null; /** @internal */ this._h = {};
    /** @internal */ this._tint = { color: null, amount: 0, horizon: 0 };
    /** Particles each system's buffer holds: weather({ particles }), else the top level's count (WEATHER_COUNT.high). A lower level draws a share of it (_share) @type {number} */
    this.particles = particles ?? WEATHER_COUNT.high;
    /** @internal the game gave no count: the drawn count follows the level and the weather.count auto step (_share) */ this._countFollows = particles == null;
    /** @internal */ this.area = area;
    /**
   * The particle systems drawn now, by field: rain and snow when the table has them, plus what defineField() added. Each has material (the node
   * material: read it, or set your own node material, drawn as given; null gives the engine's back), uniforms ({ value } objects the engine writes each frame;
   * uColor, uLen, uPx, uMaxPx, uSwayAmp are yours to write), spec (opacity, speed, slant, density are read each
   * frame, plain writes), object (the three.js object)
   * @example engine.gfx.weather.systems.get('rain').spec.speed = 30;
   * @example engine.gfx.weather.systems.get('rain').uniforms.uColor.value.set(0xa8b8d0);
   * @type {Map<string, WeatherParticleSystem>}
   */
    this.systems = new Map();
    /** @internal the topmost static surface over the particle box (overhead.js): every system's particles stop there. Made with the first system, drawn only while one shows */
    this._over = null;
    // zero cost when unused: a table where nothing ever rains or snows builds no particle meshes
    if (!isOptions(rain)) throw codedError('weather-option', `weather({ rain }): expected an options object, got ${JSON.stringify(rain)}`);
    if (!isOptions(snow)) throw codedError('weather-option', `weather({ snow }): expected an options object, got ${JSON.stringify(snow)}`);
    const { cover, ...snowGiven } = snow;
    /** @internal field -> the defineField handle that owns it (remove() of an older one does nothing) @type {Map<string, any>} */ this._owners = new Map();
    /** @internal what weather({ rain, snow }) gave: a defineField handle's remove() goes back to it */ this._given = { rain, snow: snowGiven };
    for (const k of Object.keys(BASE)) if (this._used(k)) this._build(k, this._given[k], BASE[k]);
    // snow cover: foliage / ground season tint moves toward the snow colors as current.snow rises (ground.cover)
    if (cover !== undefined) {
      if (!isOptions(cover)) throw codedError('weather-option', "weather({ snow: { cover } }) needs a color for foliage and / or ground, e.g. cover: { foliage: 0xf2f4f6, ground: 0xeef0f2, strength: 0.8 }");
      readParams('weather({ snow: { cover } })', keysSchema(['foliage', 'ground', 'strength']), cover);
      if (cover.foliage == null && cover.ground == null) throw codedError('weather-option', "weather({ snow: { cover } }) needs a color for foliage and / or ground, e.g. cover: { foliage: 0xf2f4f6, ground: 0xeef0f2, strength: 0.8 }");
      /** @internal */ this._cover = { strength: cover.strength ?? 0.8 };
      /** @internal */ this._coverMod = { foliage: cover.foliage ?? null, ground: cover.ground ?? null, amount: 0 };
    }
  }

  /**
   * @internal the share of a system's buffer drawn now: the default count of the level the weather runs at ('gfx.weather', lowered by the weather.count auto
   * step) over the buffer, read every frame into the draw range. Why not a new buffer per level: a rebuild makes new materials (a compile) and loses nothing
   * a draw range does not. A count the game gave (weather({ particles }) or a type's count) is drawn whole. @param {any} sys
   */
  _share(sys) { return !this._countFollows || sys.spec.count ? 1 : WEATHER_COUNT[this.engine.gfx.quality.running('gfx.weather')] / WEATHER_COUNT.high; }

  /** @internal the weather table (state half) */
  get types() { return this.state.types; }
  /** @internal the state half, read only and read live: a replaced weather module must not leave the picture on the old one */
  get state() { return this.engine.weather; }
  /** @internal does any type have this field above 0 */
  _used(field) { return Object.values(this.types).some(v => v[field] > 0); }

  /**
   * Draw a field of the weather table with particles: your own (ash, petals, sparks) or rain / snow in place of the built-in ones. The amount each
   * frame is weather.current[field], so they fade with the weather. spec takes the keys of weather({ rain }). The handle's remove() gives rain / snow back
   * to weather({ rain, snow }) and removes any other field; its system is the drawn particle system (material, uniforms). A system of your own (an InstancedMesh, say) is not given here: add its Object3D yourself and read weather.current[field]. Defining a field again replaces it. A field no type has throws with the table's fields
   * @example engine.gfx.weather.defineField('ash', { shape: 'soft', color: 0x555555, size: 14, speed: 0.8, sway: 3 });
   * @param {string} field
   * @param {WeatherParticles} spec
   * @returns {{ name: string, system: WeatherParticleSystem, remove(): void }}
   */
  defineField(field, spec) {
    const fields = [...new Set(Object.values(this.types).flatMap(t => Object.keys(t)))];
    if (!fields.includes(field)) throw codedError('weather-option', `gfx.weather.defineField('${field}'): no weather type has this field; add it to a type in weather({ types }) (e.g. ashfall: { ${field}: 1 }), or use one of ${fields.join(', ')}`);
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) throw codedError('weather-option', `gfx.weather.defineField('${field}', spec): spec is an object, e.g. { shape: 'soft', color: 0x555555 } or { create }; to give the field back call remove() on the handle; see recipes/18-sky-weather-water.md §"Particles of the game's own weather"`);
    const system = this._build(field, spec, BASE[field]);
    const h = {
      name: field, system,
      remove: () => {
        if (this._owners.get(field) !== h) return;   // defined again: that system is someone else's
        this._owners.delete(field);
        if (BASE[field] && this._used(field)) { this._build(field, this._given[field], BASE[field]); return; }
        const s = this.systems.get(field);
        if (s) { dropSystem(this.engine, s); this.systems.delete(field); }
      },
    };
    this._owners.set(field, h);
    return h;
  }

  /** @internal */
  _build(field, spec, base) {
    const sys = makeSystem(this.engine, field, spec, { area: this.area, count: this.particles, base, over: this._over ??= overhead(this.engine) });   // first: a bad spec throws with the old system still drawn
    const old = this.systems.get(field);
    if (old) dropSystem(this.engine, old);
    sys.base = base;   // the renderer swap builds it again over the same defaults
    this.systems.set(field, sys);
    return sys;
  }

  /**
   * @internal build the systems again (fallback 'webgl'): systems built before start() carry WebGPURenderer node materials; rebuild them for the renderer in use, keeping what
   * the game wrote since (spec numbers, uniforms, its material).
   */
  _rebuild() {
    for (const [f, sys] of [...this.systems]) {
      const given = sys.given;
      const next = this._build(f, sys.spec, sys.base);
      // only what the game gave: a value the old slot owns (particles.tsl.js mapSlot's white stand-in, `.own`) is freed with the old material
      for (const k in sys.uniforms) if (next.uniforms[k] && !sys.uniforms[k].own) next.uniforms[k].value = sys.uniforms[k].value;
      if (given) next.material = given;
    }
  }

  /**
   * Write the current weather into its signals and shared sky points and move rain / snow with the camera (the module calls this every frame)
   * @param {any} camera
   * @returns {void}
   * @internal
   */
  apply(camera, dt = 0) {
    const c = this.state.current, e = this.engine, T = this._tint;
    T.color = this.state.overcastColor;
    T.amount = c.grey; T.horizon = c.grey * 0.8; this._put('sky.tint', T);
    if (this._cover) { this._coverMod.amount = (c.snow ?? 0) * this._cover.strength; this._put('ground.cover', this._coverMod); }
    const on = !!e.mod.get('weather.enabled').value();   // the weather row's switch: off draws no rain or snow (the sky's tint and the sound stay)
    let shown = false;
    for (const sys of this.systems.values()) { updateSystem(sys, on ? c[sys.field] ?? 0 : 0, camera, e.time.frozen ? 0 : dt, c.wind, this._share(sys)); shown ||= sys.object.visible; }
    // the map is a render: drawn from ready on, as every render (engine.ready); before that nothing is culled
    if (shown && e.ready) this._over.update(camera.getWorldPosition(camPos), this.area);
    else this._over?.stale();   // null: no system was ever built
  }
  /** @internal one contribution to a shared point: taken on first use, then changed in place */
  _put(point, v) {
    // change() is false when the entry is gone (a point cleared on a new session): take it again, as the old per-frame take did anyway
    if (this._h[point]?.change(v)) return;
    // no sky module: the point does not exist and nothing reads it; a game's own sky reads weather.current.grey, or defines the point itself
    if (!this.engine.mod.has(point)) return;
    this._h[point] = this._ctx ? this._ctx.mod(point, { value: v }) : this.engine.mod(point, { value: v, owner: 'weatherDraw' });   // tint / cover are data points (value)
  }
}

/**
 * @internal the drawing half of weather(opts) (weather() returns both; install them together)
 * @param {{ particles?: number, area?: number, rain?: any, snow?: any }} opts
 */
export function weatherDrawModule(opts) {
  readParams('weather (drawing half)', DRAW_PARAMS, opts);
  let L = null;
  return {
    name: 'weatherDraw', skipKind: 'none', type: 'picture', mount: 'gfx.weather', provides: ['weatherDraw'], label: 'Weather drawing', params: DRAW_PARAMS, options: opts, requires: ['weather'], optional: ['sky'], stage: 'environment', before: ['sky'], after: ['weather'],
    install(e, ctx) { e.i18n.set({ 'zh-CN': { 'module.weatherDraw': '天气外观' }, en: { 'module.weatherDraw': 'weather drawing' } });
      ctx.track(e.mod.define('weather.enabled', { kind: 'value', base: true, save: false }));
      ctx.track(e.mod.define('gfx.weather', { levels: ['low', 'medium', 'high'], switch: 'weather.enabled' }));   // both leave with the module
      ctx.track(e.gfx.quality.autoStep('gfx.weather', { name: 'weather.count', at: 'effects' }));   // draws fewer drops of the same buffer: nothing rebuilds
      L = new WeatherDraw(e, opts);
      L._ctx = ctx;   // the weather's entries on the shared points go with this module (ctx.mod)
      ctx.track(e.audio.condition('weather', v => [].concat(v).includes(e.weather.name)));   // audio rule condition { weather: 'rain' | ['rain', 'storm'] }
      for (const k of ['rain', 'snow', 'wind']) ctx.track(e.audio.measure(k, () => e.weather.current[k]));   // data rules: { rain: { lt: 0.2 } }, volume add: { rain: 0.22 }
      return L;
    },
    frame(dt, e) { L.apply(e.camera, dt); },
    dispose(e) { for (const s of L.systems.values()) dropSystem(e, s); L.systems.clear(); L._over?.dispose(); },
    describe: () => ({ rainVisible: !!L.systems.get('rain')?.object.visible, snowVisible: !!L.systems.get('snow')?.object.visible, overhead: L._over?.info() ?? null }),
  };
}
