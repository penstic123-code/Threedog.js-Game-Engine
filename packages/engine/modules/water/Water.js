// Water module: draws the global water plane (sea, big lakes; snaps to a grid following the focus so it doesn't "swim") and independent water bodies (mountain lakes, ponds, each with its own level).
// water({...}) takes the structural choices (sea, level, flat, size, segments, ripples). The picture is plain three.js on the module (recipes/18):
//
// engine.use(water());                                      // global water only (level taken from the terrain water level)
// engine.use(water({ sea: false }));                         // no global water
// engine.use(water({ level: 4, size: 1200 }));
// engine.gfx.water.material.color.set(0x3070a0);                // the neutral material: plain three.js writes
// engine.gfx.water.uniforms.uWave.value = 1.5;                  // uWave uWaveScale uWaveSpeed uFresnel, live
// engine.gfx.water.ripple([12, 0, -4], { strength: 1 });        // concentric surface wave packet (characters wading and raindrops emit automatically)
// engine.gfx.water.material = applyEffects(new THREE.MeshPhongMaterial({ color: 0x3070a0, shininess: 90 }), { patches: engine.gfx.water.patches });   // your own material, waves kept
// engine.gfx.water.setShader({ foam: true, depthColor: { shallow: 0x55ddcc, deep: 0x082040 } });   // the water's look (also wave: { waveMax })
// engine.gfx.water.normalMap('water-n', { scale: 0.4, repeat: 0.05, speed: [0.01, 0.006] });
// const lake = engine.ground.addWater({ position: [120, 0, -40], radius: 25, level: 18 });   // add a mountain lake (can be added any time); lake.remove()
//
// three.js objects: engine.gfx.water.sea (global water Mesh, may be null), material (shared by all water), bodies (Map: water body → its Mesh)
import * as THREE from 'three/webgpu';
import { placeholderTexture, trackPhase, wrapAdd } from '../../render/effects.js';
import { dielectricMaterial } from '../../render/neutral.js';
import { patchMaterial, unpatchMaterial } from '../../render/patches.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { waterShader, wavesPatch, surfacePatch, WAVE_NODES } from './surface.js';
import { codedError } from '../../core/base/errorHints.js';
import { RIPPLE, WAVE_PERIOD } from '../../render/fxNumbers.js';
import { needMaterial } from '../../core/base/validate.js';
import { xzOf, yOf } from '../../core/base/math.js';
import { mulberry32 } from '../../core/base/mulberry32.js';

const BLACK = new THREE.Color(0);
/** @import { ModuleDef } from '../../types/core' */
/** @import { Material, Vector3, Texture, PositionLike } from '../../types/common' */
/** @import { WaterBody, WaterOptions, WaterShaderOptions } from '../../types/world' */
// Options accepted by water(): the structural choices only
const WATER_OPTIONS = ['sea', 'level', 'flat', 'size', 'segments', 'ripples'];
const WATER_PARAMS = keysSchema(WATER_OPTIONS, {}, {
  size: { type: 'number', min: Number.MIN_VALUE, optional: true, desc: 'edge length of the global sea plane in meters' },
  segments: { type: 'int', min: 1, optional: true, desc: 'mesh subdivisions per side of the global sea' },
  ripples: { type: 'bool', optional: true, desc: 'automatic wading wakes and raindrop rings (default true)' },
});
const SHADER_PARAMS = keysSchema(['wave', 'depthColor', 'foam']);
const NORMAL_PARAMS = { scale: { type: 'number', min: 0, optional: true, desc: 'normal map strength' }, repeat: { type: 'number', min: 0, optional: true, desc: 'tiles per meter' },
  speed: { type: 'position', optional: true, desc: 'scroll [x, z] per second' } };
const RIPPLE_PARAMS = {
  strength: { type: 'number', default: 1, min: 0, desc: 'peak ring amplitude' },
  speed: { type: 'number', default: 2.6, min: 0.1, desc: 'ring expansion speed in m/s' },
  duration: { type: 'number', default: 2.2, min: 0.1, desc: 'seconds until the ring fades out' },
};

/** engine.gfx.water */
export class Water {
  /** @internal */
  constructor(engine, opts = {}, track) {
    /** @internal */ this.engine = engine;
    /** @internal */ this.st = { flat: false, size: 900, segments: 150, ripples: true, ...opts };
    const st = this.st;
    /** @internal */ this.cell = st.size / st.segments;
    /** @internal the normal map's name and how it tiles */ this._normal = { name: null, scale: 0.4, repeat: 0.05, speed: [0.01, 0.006] };
    /**
     * The loaded normal map (null = none): a game material takes it as its own normalMap. Its offset scrolls and its repeat tiles the water UVs (world meters) whatever material draws
     * @type {Texture | null}
     */
    this.normalTexture = null;
    /** @internal the uniforms shader() keeps across rebuilds, so a game's handle to one stays live */
    this._tune = { uWave: { value: 1 }, uWaveScale: { value: 1 }, uWaveSpeed: { value: 1 }, uFresnel: { value: 0.5 } };
    /** @internal 8-slot ripple ring buffer: CPU state + live Vector4 uniforms */
    this._rippleUniforms = { uRippleCount: { value: 0 } };
    /** @internal */ this._ripplePool = Array.from({ length: RIPPLE.slots }, (_, i) => {
      const vec = new THREE.Vector4(0, 0, 0, 0);
      this._rippleUniforms[`uRipple${i}`] = { value: vec };
      return { vec, age: 0, duration: 0, rate: 2.6, strength: 0, active: false };
    });
    /** @internal */ this._rippleNext = 0;
    /** @internal wading wake state keyed by actor object/record */
    this._wakers = new WeakMap();
    /** @internal visual-only PRNG for raindrop rings (never advances gameplay engine.random) */
    this._rainRng = { state: 5371811 };
    /** @internal */ this._rainAcc = 0;
    track?.(engine.events.on('state:replaced', () => {
      for (const s of this._ripplePool) { s.active = false; s.age = 0; s.strength = 0; s.vec.set(0, 0, 0, 0); }
      this._rippleUniforms.uRippleCount.value = 0;
    }));
    /** @internal what shader() was given so far */ this._shader = {};
    const built = this._build(this._shader);
    /**
     * The engine's water shader patches (waves, waterSurface when asked for, fresnel), so a game material keeps the behavior: applyEffects(mat, { patches: engine.gfx.water.patches })
     * @type {import('../../render/patches.js').ShaderPatch[]}
     */
    this.patches = built.patches;
    /**
     * Shader values, written directly and live: uWave, uWaveScale, uWaveSpeed, uFresnel, uWavePhase; with depthColor / foam uWaterShallow, uWaterDeep, uWaterCurve,
     * uFoamColor, uFoamStart, uFoamEnd, uFoamOpacity
     * @type {Record<string, { value: any }>}
     */
    this.uniforms = built.uniforms;
    /** @internal the engine's own material; a game's sits in _material instead */
    // One dielectric lobe receives the scene's real lights, shadow and filtered environment.
    // Transparency here is blending. It does not pretend to trace a refracted ray.
    const surface = dielectricMaterial('water', {
      color: 0x888888, ior: 1.333, roughness: 0.18, transparent: true, opacity: 0.85,
      depthWrite: false, flatShading: st.flat,
    });
    this._own = patchMaterial(surface, this.patches);
    /** @internal */ this._material = this._own;
    /**
     * Water body → mesh
     * @type {Map<WaterBody, THREE.Mesh>}
     */
    this.bodies = new Map();

    /**
     * Global water mesh (null when absent)
     * @type {THREE.Mesh | null}
     * @experimental
     */
    this.sea = null;
    /** @internal */ this._seaChecked = st.sea === false;   // global water is built on the first frame: terrain (water level) is installed by then, so no dependence on install order
    for (const b of engine.ground.waterBodies) this._addBody(b);
    track(trackPhase(engine, 'uWavePhase', () => this._tune.uWaveSpeed.value, WAVE_PERIOD));   // wave time x speed, advanced by effects.js
    track(engine.events.on('water:add', b => this._addBody(b)));
    track(engine.events.on('water:remove', b => { const m = this.bodies.get(b); if (m) { this._drop(m); this.bodies.delete(b); } }));
  }

  /** Number of currently expanding ripple rings (0..8) @type {number} @internal */
  get activeRipples() { return this._rippleUniforms.uRippleCount.value; }

  /**
   * Spawn an expanding concentric ripple ring at `position` (`[x, y, z]`, `{ x, z }`, `Vector3` or `Object3D`), visible on both the global sea and water bodies.
   * @example engine.gfx.water.ripple(engine.players.local.character.position, { strength: 1.2, duration: 2.5 });
   * @param {PositionLike} position
   * @param {{ strength?: number, speed?: number, duration?: number }} [opts]
   * @returns {void}
   */
  ripple(position, opts = {}) {
    if (!position) throw codedError('water-option', 'engine.gfx.water.ripple(position, opts): position is required');
    const o = readParams('engine.gfx.water.ripple', RIPPLE_PARAMS, opts);
    if (o.strength <= 0) return;
    const [x, z] = xzOf(position);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return;
    let slot = this._ripplePool.find(s => !s.active);
    if (!slot) {
      slot = this._ripplePool[this._rippleNext];
      this._rippleNext = (this._rippleNext + 1) % RIPPLE.slots;
    }
    slot.active = true; slot.age = 0; slot.duration = o.duration; slot.rate = o.speed; slot.strength = o.strength;
    slot.vec.set(x, z, 0, o.strength);
    let count = 0;
    for (let i = 0; i < RIPPLE.slots; i++) if (this._ripplePool[i].active) count++;
    this._rippleUniforms.uRippleCount.value = count;
  }

  /** One water mesh out of the scene. The material is shared by all water, so not engine.remove (which would dispose it); the ray registration goes too @internal */
  _drop(m) { const e = this.engine; m.removeFromParent(); e.rays?.forget(m); m.geometry.dispose(); }
  /** The module goes: its meshes and what it made leave with it; a game's material stays the game's @internal */
  dispose() {
    for (const m of [this.sea, ...this.bodies.values()]) if (m) this._drop(m);
    this.sea = null; this.bodies.clear(); this._own.dispose(); this.normalTexture?.dispose(); this.normalTexture = null;
  }

  /**
   * Water material, shared by all water. Reading gives the plain three.js material in use (set null to restore the built-in surface); setting swaps it on every
   * water mesh and draws it as given: no engine patch is added, so a material that should keep the waves goes through applyEffects(m, { patches: engine.gfx.water.patches })
   * @returns {Material}
   */
  get material() { return this._material; }
  /** @param {Material | null} m */
  set material(m) {
    if (m === null) m = this._own;
    needMaterial('water-option', 'engine.gfx.water.material', m, '; e.g. engine.gfx.water.material = applyEffects(new THREE.MeshPhongMaterial({ color: 0x3070a0 }), { patches: engine.gfx.water.patches })');
    if (m === this._material) return;
    this._show(m);
  }

  /**
   * The water's shader look: depth color, crest foam, wave peak. Keys left out keep what an earlier call gave; null takes one back to the built-in. Refreshes engine.gfx.water.patches and engine.gfx.water.uniforms
   * and patches the engine's own material again (one recompile). A game's material is the game's to patch again. uWave, uWaveScale, uWaveSpeed and uFresnel stay the same objects
   * @example
   * engine.gfx.water.setShader({ depthColor: { shallow: 0x55ddcc, deep: 0x082040 }, foam: true });
   * engine.gfx.water.setShader({ wave: { waveMax: 0.4 }, foam: { start: 0.5 } });
   * @param {WaterShaderOptions} [opts]
   * @returns {void}
   */
  setShader(opts = {}) {
    readParams('engine.gfx.water.setShader', SHADER_PARAMS, opts);
    const next = { ...this._shader, ...opts }, built = this._build(next);   // a wrong value throws here, with nothing changed
    this._shader = next; this.patches = built.patches; this.uniforms = built.uniforms;
    for (const name of ['waves', 'waterSurface', 'waterRipples', 'fresnel']) unpatchMaterial(this._own, name);   // patchMaterial only adds: foam taken back must leave the program
    patchMaterial(this._own, this.patches);
  }

  /**
   * Normal map by asset name (null = none): a flat-normal placeholder until the asset loads, then it takes the asset's image source (shared, not copied; goes through asset
   * management, so it can be preloaded and released). Goes on the engine's own material; a game's material takes the returned texture (also engine.gfx.water.normalTexture).
   * The tiling and the scroll apply whatever material draws. Keys left out keep their value (defaults scale 0.4, repeat 0.05, speed [0.01, 0.006])
   * @example
   * engine.gfx.water.normalMap('water-n', { scale: 0.6, repeat: 0.1, speed: [0.02, 0.01] });
   * @param {string | null} name
   * @param {{ scale?: number, repeat?: number, speed?: [number, number] }} [opts] scale: strength; repeat: tiles per meter; speed: scroll [x, z] per second
   * @returns {Texture | null}
   */
  normalMap(name, opts = {}) {
    if (name != null && typeof name !== 'string') throw codedError('water-option', `engine.gfx.water.normalMap(name, { scale, repeat, speed }): name is an asset name or path, or null for none; got ${typeof name}`);
    const o = readParams('engine.gfx.water.normalMap', NORMAL_PARAMS, opts), n = this._normal, own = /** @type {THREE.MeshPhysicalMaterial} */ (this._own);
    for (const k of ['scale', 'repeat', 'speed']) if (o[k] !== undefined) n[k] = o[k];
    if ((name ?? null) !== n.name) {
      n.name = name ?? null;
      const t = name ? placeholderTexture('normal') : null;
      this.normalTexture?.dispose();   // the one this replaces: the engine made it, so it frees it (its asset callback ignores it from now on)
      this.normalTexture = own.normalMap = t;
      own.needsUpdate = true;
      if (t) {
        t.wrapS = t.wrapT = THREE.RepeatWrapping;
        this.engine.assets.useTexture(name, a => { if (this.normalTexture === t) { t.source = a.source; t.needsUpdate = true; } }, { where: 'water normalMap', instead: 'the generated ripples stay', opts: { color: false } });
      }
    }
    own.normalScale.set(n.scale, n.scale);
    this.normalTexture?.repeat.set(n.repeat, n.repeat);   // the meshes' uv are meters (_anchorUv), so the texture's own matrix tiles them
    return this.normalTexture;
  }

  /** Hand a material to every water mesh @internal */
  _show(m) {
    this._material = m;
    for (const mesh of [this.sea, ...this.bodies.values()]) if (mesh) mesh.material = m;
  }
  /** A mesh's uv = its world x and -z in meters: a normal map tiles through texture.repeat and stays put in the world when the sea hops to a new grid spot @internal */
  _anchorUv(mesh) {
    const vertices = mesh.geometry.attributes.position, uv = mesh.geometry.attributes.uv, { x, z } = mesh.position;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, vertices.getX(i) + x, -(vertices.getZ(i) + z));
    uv.needsUpdate = true;
  }
  /** The patches and uniforms for what shader() was given @internal */
  _build(given) {
    const e = this.engine, water = this, shader = waterShader(given), surface = surfacePatch(e, shader), waves = wavesPatch(e, this._tune, shader, !!surface), { uFresnel } = this._tune;
    const uFresnelColor = { get value() { return water._reflects(); } };
    const ripUniforms = { ...this._rippleUniforms, uRippleTint: uFresnelColor };
    const waterRipples = { name: 'waterRipples', needs: { patches: ['waves'] }, uniforms: ripUniforms, slot: 'output',
      tsl: c => {
        const T = c.tsl, n = WAVE_NODES.get(c.material), U = k => c.fx.patchUniform(ripUniforms[k]);
        if (!n?.xz) return c.output;
        const slots = Array.from({ length: RIPPLE.slots }, (_, i) => U(`uRipple${i}`));
        const rip = c.fx.waterRipple(n.xz, U('uRippleCount'), slots);
        const ripLight = T.clamp(T.dot(c.output.rgb, T.vec3(0.333, 0.333, 0.333)).mul(2), 0, 1);
        const trough = c.output.rgb.mul(T.float(1).add(rip.mul(0.14)));
        const crest = T.clamp(rip.mul(RIPPLE.sheen), 0, 0.45);
        const highlight = U('uRippleTint').mul(1.12).add(T.vec3(0.18, 0.18, 0.18)).mul(ripLight);
        return T.vec4(T.mix(trough, highlight, crest), c.output.a);
      } };
    // Only fill the missing surroundings. An environment already includes Fresnel in the BRDF.
    const missingEnvironment = material => ({ get value() {
      return e.scene.environment || material.envMap ? 0 : 1;
    } });
    const fresnel = { name: 'fresnel', uniforms: { uFresnel, uFresnelColor }, slot: 'output',
      tsl: c => (c.material.isMeshBasicMaterial || c.material.isMeshBasicNodeMaterial ? c.output : c.tsl.vec4(c.fx.waterFresnel(c.output.rgb, c.tsl.normalView, c.tsl.positionViewDirection,
        c.fx.patchUniform(uFresnel).mul(c.fx.patchUniform(missingEnvironment(c.material))), c.fx.patchUniform(uFresnelColor)), c.output.a)) };
    return { patches: surface ? [waves, surface, waterRipples, fresnel] : [waves, waterRipples, fresnel], uniforms: { ...waves.uniforms, ...surface?.uniforms, uFresnel } };
  }
  /** The sky is incoming light. View fog is applied separately along the camera ray. @internal */
  _reflects() {
    const e = this.engine;
    if (e.has('sky')) return e.gfx.uniforms.uSkyHorizon.value;
    return e.scene.background?.isColor ? e.scene.background : BLACK;
  }
  /** @internal */
  _prep(mesh) { mesh.receiveShadow = true; mesh.renderOrder = 1; this._anchorUv(mesh); }
  /** @internal */
  _addBody(b) {
    if (b.query) return;   // the game's own water (addWaterBody({ query })): it draws the mesh
    const seg = Math.max(4, Math.round((b.radius ? b.radius * 2 : Math.max(b.hw, b.hd) * 2) / this.cell));
    const geo = b.radius ? new THREE.CircleGeometry(b.radius, Math.max(16, seg * 2)).rotateX(-Math.PI / 2) : new THREE.PlaneGeometry(b.hw * 2, b.hd * 2, seg, seg).rotateX(-Math.PI / 2);
    const m = new THREE.Mesh(geo, this._material);
    m.position.set(b.x, b.level - 0.1, b.z);
    this._prep(m);
    this.engine.add(m, { owner: 'engine:water' });
    this.bodies.set(b, m);
  }
  /** @internal */
  _makeSea() {
    this._seaChecked = true;
    const st = this.st, level = st.level ?? (Number.isFinite(this.engine.ground.waterLevel) ? this.engine.ground.waterLevel : null);
    if (level == null) return;
    this.sea = new THREE.Mesh(new THREE.PlaneGeometry(st.size, st.size, st.segments, st.segments).rotateX(-Math.PI / 2), this._material);
    this.sea.position.y = level - 0.2;
    this._prep(this.sea);
    this.engine.add(this.sea, { owner: 'engine:water' });
  }
  /** @internal Whether an actor emitted a wake. A record first seen without a body may already be standing in water. */
  _checkWaker(keyObj, x, y, z, body = true) {
    const lv = this.engine.ground.water(x, z, y);
    const inWater = Number.isFinite(lv) && y <= lv + 0.18 && y >= lv - 2.0;
    const st = this._wakers.get(keyObj);
    if (!st) {
      if (body && !inWater) return false;
      this._wakers.set(keyObj, { x, z, inWater });
      if (!body) return false;
      this.ripple([x, lv, z], { strength: 0.85, duration: 2.0 });
      return true;
    }
    if (!inWater) { st.inWater = false; return false; }
    if (!st.inWater) {
      st.inWater = true; st.x = x; st.z = z;
      this.ripple([x, lv, z], { strength: 0.9, duration: 2.2 });
      return true;
    }
    const d2 = (x - st.x) * (x - st.x) + (z - st.z) * (z - st.z);
    if (d2 >= 0.72) {
      st.x = x; st.z = z;
      this.ripple([x, lv, z], { strength: 0.55, duration: 1.8 });
      return true;
    }
    return false;
  }
  /** @internal advance ripple packets and sample wading / raindrop wakes */
  _stepRipples(focus, dt) {
    if (dt <= 0 || this.engine.time.still) return;
    let count = 0;
    for (let i = 0; i < RIPPLE.slots; i++) {
      const s = this._ripplePool[i];
      if (!s.active) continue;
      s.age += dt;
      if (s.age >= s.duration) { s.active = false; s.vec.set(0, 0, 0, 0); continue; }
      const k = 1 - s.age / s.duration;
      s.vec.z = s.age * s.rate;
      s.vec.w = s.strength * k * k;
      count++;
    }
    this._rippleUniforms.uRippleCount.value = count;
    if (!this.st.ripples || this.engine.time.frozen) return;
    if (!this.sea && !this.bodies.size) return;
    let left = RIPPLE.slots;
    const local = this.engine.players?.local, p = local?.character, world = this.engine.world;
    if (p?.position && this._checkWaker(p, p.position.x, p.position.y, p.position.z)) left--;
    world?.forEachNear(focus, 40, r => {
      if (!left || r.id === local?.body || (r.kind !== 'npc' && r.kind !== 'player') || !world.inZone(r)) return;
      const ch = this.engine.control?.characterOf(r.id);
      const pos = ch?.position ?? r.position;
      const rx = pos.x, rz = pos.z, ry = yOf(pos);
      if (!Number.isFinite(rx) || !Number.isFinite(rz) || !Number.isFinite(ry)) return;
      if (this._checkWaker(r, rx, ry, rz, !!ch)) left--;
    });
    const rain = Math.min(1, this.engine.gfx.uniforms.uRain.value);
    if (rain > 0.15) {
      // Six samples per second at full rain. Drop whole samples beyond this frame's remaining slots, even after a long pause.
      const total = this._rainAcc + dt * rain * 6, samples = Math.min(left, Math.floor(total));
      this._rainAcc = Number.isFinite(total) ? total % 1 : 0;
      for (let i = 0; i < samples; i++) {
        const rx = focus.x + (mulberry32(this._rainRng) - 0.5) * 28;
        const rz = focus.z + (mulberry32(this._rainRng) - 0.5) * 28;
        const lv = this.engine.ground.water(rx, rz);
        if (Number.isFinite(lv) && lv >= this.engine.ground.height(rx, rz) - 0.05) {
          this.ripple([rx, lv, rz], { strength: 0.22 * rain, speed: 1.8, duration: 1.1 });
        }
      }
    }
  }
  /**
   * Per-frame update: global water snaps to the focus grid, normal map scrolls, ripples expand (called by the module itself each frame)
   * @param {Vector3} focus
   * @param {number} dt
   * @returns {void}
   * @internal
   */
  update(focus, dt) {
    if (!this._seaChecked) this._makeSea();
    if (this.sea) {
      const c = this.cell * 4;
      const x = Math.round(focus.x / c) * c, z = Math.round(focus.z / c) * c;
      if (x !== this.sea.position.x || z !== this.sea.position.z) { this.sea.position.x = x; this.sea.position.z = z; this._anchorUv(this.sea); }
    }
    if (this.normalTexture && !this.engine.time.still) { const s = this._normal.speed; const o = this.normalTexture.offset; o.x = wrapAdd(o.x, s[0] * dt, 1); o.y = wrapAdd(o.y, s[1] * dt, 1); }   // wrapped: the texture repeats every 1, an offset that only grows loses precision
    this._stepRipples(focus, dt);
  }
}

/**
 * Water → engine.gfx.water. Global level defaults to the terrain water level; independent bodies use engine.ground.addWater()
 * @param {WaterOptions} [opts]
 * @returns {ModuleDef<Water>}
 */
export function water(opts = {}) {
  readParams('water', WATER_PARAMS, opts);
  let w = null;
  return {
    name: 'water',
    skipKind: 'none',
    type: 'picture',
    mount: 'gfx.water',
    label: 'Water',
    params: WATER_PARAMS,
    options: opts,
    stage: 'environment',
    optional: ['sky', 'world', 'characters'],
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.water': '水面' }, en: { 'module.water': 'water' } });
      w = new Water(e, opts, ctx.track);
      return w;
    },
    frame(dt, e) { w.update(e.view.focus, dt); },
    dispose() { w.dispose(); },
    describe() {
      const r = v => Math.round(v * 10) / 10, s = w.sea;
      const bodies = [...w.bodies.keys()].map(b => ({ x: r(b.x), z: r(b.z), level: r(b.level), ...(b.radius ? { radius: r(b.radius) } : { size: [r(b.hw * 2), r(b.hd * 2)] }) }));
      return { sea: s ? { level: r(s.position.y + 0.2), size: w.st.size } : null, bodies, ripples: w.activeRipples };
    },
  };
}

export const handRolled = 'none: water of its own is plain three.js, used on purpose';
