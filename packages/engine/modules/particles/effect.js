// One particle effect (helper of Particles.js): a ring buffer of particles drawn as instanced sprites, updated on the CPU every frame.
import * as THREE from 'three/webgpu';
import { needMaterial, warnOnce } from '../../core/base/validate.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { drawOnly } from '../../core/scene/drawOnly.js';
import * as gpu from '../../render/fx/particles.tsl.js';

export const NEUTRAL = {
  max: 120, lifetime: [1, 2], rate: 10, speed: [0.5, 1.5], direction: [0, 1, 0], spread: 0.5, area: 0,
  gravity: -2, drag: 0.5, wind: 0, windDir: null, size: [0.3, 0.3], color: [0xcccccc, 0xcccccc], opacity: [0.8, 0],
  texture: null, blending: 'normal', spin: 0, worldSpace: true, fog: true, maxPixels: 512, ratePerMeter: 0, soft: 0, lit: false,
};
export const KEYS = Object.keys(NEUTRAL);
const pair = v => Array.isArray(v) ? v : [v, v];
/** Numbers per stop of the values that change over life */
export const OVER_LIFE = { size: 1, opacity: 1, color: 3 };
const _col = new THREE.Color();
/**
 * A value over life as { v, constant, terp }: v the stops' numbers (w per stop), terp a THREE.LinearInterpolant over stop times (0 birth, 1 death). Given as one value, [birth, death], evenly spaced
 * [a, b, c...] or timed [[0, a], [0.2, b], [1, c]] (before the first time and after the last the end stop holds). Throws on anything else.
 * @param {keyof typeof OVER_LIFE} key @param {any} given @param {string} where
 */
export function curve(key, given, where) {
  const list = Array.isArray(given) ? given : [given, given], timed = Array.isArray(list[0]), n = list.length, w = OVER_LIFE[key], t = [], v = [];
  const bad = why => codedError('module-params', `${where}: ${key} ${why}. It is one value, [birth, death], evenly spaced stops [a, b, c], or timed stops [[0, a], [0.2, b], [1, c]]; got ${JSON.stringify(given)}`);
  if (n < 2) throw bad('needs two stops or more');
  list.forEach((s, i) => {
    if (Array.isArray(s) !== timed || timed && s.length !== 2) throw bad('mixes the forms');
    const at = timed ? s[0] : i / (n - 1), val = timed ? s[1] : s;
    if (!(at >= (i ? t[i - 1] : 0) && at <= 1)) throw bad('needs stop times from 0 to 1, in order');
    t.push(at);
    if (w === 3) { _col.set(val); v.push(_col.r, _col.g, _col.b); }   // three converts to linear color space automatically
    else if (Number.isFinite(val)) v.push(val);
    else throw bad('needs numbers');
  });
  let constant = true;
  for (let i = w; i < v.length; i++) if (v[i] !== v[i % w]) { constant = false; break; }
  return { v, constant, terp: constant ? null : new THREE.LinearInterpolant(t, v, w) };   // the interpolant holds the end stop before the first time and after the last
}
/** One channel of c at life fraction k */
function sample(c, k, ch = 0) {
  return c.constant ? c.v[ch] : c.terp.evaluate(k)[ch];
}
/** All 3 channels of a color curve at life fraction k, written into out[offset..offset+2] */
function sample3(c, k, out, offset = 0) {
  const r = c.constant ? c.v : c.terp.evaluate(k);   // evaluate returns a buffer shared by this curve: read it straight away
  out[offset] = r[0]; out[offset + 1] = r[1]; out[offset + 2] = r[2];
}

export class Effect {
  /** @param {any} sys @param {string} name @param {any} o @param {number} [cap] buffer slots, at least o.max: room for a default max that follows 'gfx.particles' (_resize) */
  constructor(sys, name, o, cap) {
    this.sys = sys; this.name = name; this.o = o;
    const N = this.cap = Math.max(1, Math.round(Math.max(cap ?? 0, o.max)));
    /** slots in use (spawn's ring, the update loop): o.max, at most cap */ this.max = Math.max(1, Math.round(o.max));
    this.pos = new Float32Array(N * 3); this.vel = new Float32Array(N * 3);
    this.age = new Float32Array(N); this.life = new Float32Array(N).fill(0);   // life 0 = empty slot
    this.spinV = new Float32Array(N);
    this.overLife = { size: new Array(N), opacity: new Array(N), color: new Array(N) };   // each particle's curves, shared by its batch (emit may override)
    this.extra = new Float32Array(N * 3);   // gravity, drag, wind (emit may override)
    this._curves = {};   // the last curve of each kind: most batches reuse the effect's own, like the merged params of a handle
    this.head = 0; this.alive = 0;
    /** @internal clear() zeroed slots the GPU copy still shows: the next upload reaches this far */ this._stale = 0;
    /** @internal the game's material while one is set */ this._given = null;
    this._build();
    if (o.texture) this._loadTexture(o.texture);
  }

  /** The plain three.js material drawn; set yours and it is drawn as given, null gives the engine's back */
  get material() { return this._given ?? this._own; }
  set material(m) {
    if (m != null) needMaterial('module-params', `particles '${this.name}': material`, m, " (null gives the engine's back)");
    if (m && this._own.isNodeMaterial && !m.isNodeMaterial) throw codedError('module-params', `particles '${this.name}': on WebGPURenderer the material is a node material (PointsNodeMaterial from 'three/webgpu'), got ${m.type}`);
    this._given = m || null;
    // WebGPU: the effect is one quad drawn N times, and where each one goes and how big is the engine material's nodes. Without them every particle sits on the origin
    if (m && this._own.isNodeMaterial) { m.positionNode ??= this._own.positionNode; m.sizeNode ??= this._own.sizeNode; }
    this.points.material = m ?? this._own;
  }
  /** The engine material's { value } objects (uMap, uHasMap, uScale, uMaxPx, and uSoft with soft on): the engine writes them whichever material is drawn, a ShaderMaterial of yours can share them */
  get uniforms() { return this._own.uniforms; }

  /** @internal engine.remove disposes what the object draws, so the game's material comes off first: it stays the game's */
  _drop() { this.points.material = this._own; this.sys.engine.remove(this.points); }

  /** @internal The geometry, material and draw object (sprite quads via render/fx/particles.tsl.js) */
  _build() {
    const sys = this.sys, o = this.o, N = this.cap, name = this.name;
    const g = this.geometry = new THREE.BufferGeometry();
    const attr = (n, size) => { const a = new THREE.InstancedBufferAttribute(new Float32Array(N * size), size); a.setUsage(THREE.DynamicDrawUsage); g.setAttribute(n, a); return a; };
    this.aPos = attr('position', 3); this.aSize = attr('aSize', 1); this.aAlpha = attr('aAlpha', 1); this.aAngle = attr('aAngle', 1); this.aColor = attr('aColor', 3); this.aLife = attr('aLife', 1);
    this._attrs = [this.aPos, this.aSize, this.aAlpha, this.aColor, this.aAngle, this.aLife];
    const soft = o.soft > 0 ? o.soft : 0;
    ({ material: this._own, object: this.points } = gpu.particles({ count: N, fog: o.fog !== false, additive: o.blending === 'additive',
      maxPixels: o.maxPixels, soft, lit: !!o.lit, attrs: { aPos: this.aPos, aSize: this.aSize, aAlpha: this.aAlpha, aAngle: this.aAngle, aColor: this.aColor, aLife: this.aLife } }));
    // On the WebGL2 backend three's depth copy works from a multisampled target only, so the canvas and a plain target give no fade. The backend is known at the first draw
    if (soft) this.points.onBeforeRender = r => {
      if (r.backend.isWebGLBackend) warnOnce(coded('module-params', `particles '${name}': soft has no fade on WebGPURenderer's WebGL2 backend unless post draws with antialias; the particles draw hard`), 'particles-soft-webgl2');
    };
    this.points.frustumCulled = false; this.points.visible = false; this.points.renderOrder = 10;
    // a lit effect receives shadows at every 'gfx.particles' level: a level lowers the count, it does not take the shadow out of the picture
    this.points.receiveShadow = !!this.o.lit;
    this.points.matrixAutoUpdate = false;
    drawOnly(this.points);
    sys.engine.add(this.points, { owner: 'engine:particles' });
  }

  /** @internal */
  _useTexture(tex) { if (this._disposed) return; this._tex = tex; this.uniforms.uMap.value = tex; this.uniforms.uHasMap.value = 1; }

  _loadTexture(t) {
    if (t.isTexture) this._useTexture(t);
    else this.sys.engine.assets.useTexture(t, tex => this._useTexture(tex), { where: `particles '${this.name}'`, instead: 'a round dot shows instead' });
  }

  /** curve(), read again only when the value given is another one @internal */
  _curve(key, given, where) {
    const last = this._curves[key];
    return last?.given === given ? last : (this._curves[key] = { ...curve(key, given, where), given });
  }

  /**
   * Emit count particles. origin {x,y,z}; o is the merged params; frame optional: particle direction rotates with the object.
   * path optional { from, first, step }: particle n is born that fraction of the way from `from` to origin (first + n * step); over max, the newest stay
   */
  spawn(origin, count, o, quat, path = null) {
    // presentation: particle scatter
    const N = this.max, rnd = Math.random, life = pair(o.lifetime), spd = pair(o.speed), where = `particles '${this.name}'`;
    const size = this._curve('size', o.size, where), opacity = this._curve('opacity', o.opacity, where), color = this._curve('color', o.color, where);
    const dir = this.sys._dir.set(o.direction[0], o.direction[1], o.direction[2]).normalize();
    if (quat) dir.applyQuaternion(quat);
    // two perpendicular directions around axis dir, for random picks inside the cone
    const up = Math.abs(dir.y) < 0.99 ? this.sys._up.set(0, 1, 0) : this.sys._up.set(1, 0, 0);
    const t1 = this.sys._t1.crossVectors(dir, up).normalize(), t2 = this.sys._t2.crossVectors(dir, t1);
    const area = o.area, ax = Array.isArray(area) ? area[0] : area, ay = Array.isArray(area) ? area[1] : area, az = Array.isArray(area) ? area[2] : area;
    // Skip slots overwritten by this burst. Bound the loop by capacity even beyond safe integer precision.
    const total = Math.ceil(count), keep = Math.min(total, N), skipped = total - keep;
    if (skipped > 0) this.head = (this.head + total % N) % N;
    const w = o.windDir;
    if (w) this.fixedWind ??= new Float32Array(this.cap * 2);
    const strength = w ? o.wind / (Math.hypot(w[0], w[2]) || 1) : 0;
    const wx = w ? w[0] * strength : 0, wz = w ? w[2] * strength : 0;
    for (let n = 0; n < keep; n++) {
      const i = this.head; this.head = (this.head + 1) % N;
      if (this.life[i] === 0) this.alive++;
      const i3 = i * 3;
      const at = path ? this.sys._e.lerpVectors(path.from, origin, path.first + (skipped + n) * path.step) : origin;
      this.pos[i3] = at.x + (rnd() * 2 - 1) * ax; this.pos[i3 + 1] = at.y + (rnd() * 2 - 1) * ay; this.pos[i3 + 2] = at.z + (rnd() * 2 - 1) * az;
      // random direction in a cone: off-axis angle theta in [0, spread] (cos theta uniform = uniform on the sphere)
      const cosT = 1 - rnd() * (1 - Math.cos(Math.min(Math.PI, o.spread))), sinT = Math.sqrt(1 - cosT * cosT), ph = rnd() * Math.PI * 2;
      const a = Math.cos(ph) * sinT, b = Math.sin(ph) * sinT, v = spd[0] + rnd() * (spd[1] - spd[0]);
      this.vel[i3] = (dir.x * cosT + t1.x * a + t2.x * b) * v;
      this.vel[i3 + 1] = (dir.y * cosT + t1.y * a + t2.y * b) * v;
      this.vel[i3 + 2] = (dir.z * cosT + t1.z * a + t2.z * b) * v;
      this.age[i] = 0; this.life[i] = life[0] + rnd() * (life[1] - life[0]) || 0.01;
      this.spinV[i] = o.spin ? (rnd() * 2 - 1) * o.spin : 0;
      this.aAngle.array[i] = rnd() * Math.PI * 2;
      this.overLife.size[i] = size; this.overLife.opacity[i] = opacity; this.overLife.color[i] = color;
      this.extra[i3] = o.gravity; this.extra[i3 + 1] = o.drag; this.extra[i3 + 2] = w ? 0 : o.wind;
      if (this.fixedWind) { this.fixedWind[i * 2] = wx; this.fixedWind[i * 2 + 1] = wz; }
    }
    this.points.visible = true;
  }

  /** @param {number} dt */
  update(dt) {
    if (!this.alive) { this.points.visible = false; return; }
    const N = this.max, P = this.pos, V = this.vel, ap = this.aPos.array, as = this.aSize.array, aa = this.aAlpha.array, ag = this.aAngle.array, al = this.aLife.array, { size, opacity } = this.overLife;
    const u = this.sys.engine.gfx.uniforms, fixed = this.fixedWind, wind = u.uWind.value * dt;
    const x = u.uWindDir?.value.x ?? 1, z = u.uWindDir?.value.y ?? 0.3;
    const scale = wind / (Math.hypot(x, z) || 1), wx = x * scale, wz = z * scale;
    let alive = 0, hi = -1;
    for (let i = 0; i < N; i++) {
      const L = this.life[i];
      if (L === 0) continue;
      hi = i;
      const age = this.age[i] += dt;
      if (age >= L) { this.life[i] = 0; aa[i] = 0; continue; }
      alive++;
      const i3 = i * 3, k = age / L, g = this.extra[i3], dr = Math.exp(-this.extra[i3 + 1] * dt), wd = this.extra[i3 + 2];
      V[i3] = V[i3] * dr + (fixed && !wd ? fixed[i * 2] * wind : wx * wd);
      V[i3 + 1] = V[i3 + 1] * dr + g * dt;
      V[i3 + 2] = V[i3 + 2] * dr + (fixed && !wd ? fixed[i * 2 + 1] * wind : wz * wd);
      ap[i3] = P[i3] += V[i3] * dt; ap[i3 + 1] = P[i3 + 1] += V[i3 + 1] * dt; ap[i3 + 2] = P[i3 + 2] += V[i3 + 2] * dt;
      al[i] = k; as[i] = sample(size[i], k); aa[i] = sample(opacity[i], k);
      sample3(this.overLife.color[i], k, this.aColor.array, i3);
      if (this.spinV[i]) ag[i] += this.spinV[i] * dt;
    }
    this.alive = alive;
    this.points.visible = alive > 0;
    // upload only the used range (0 to the last live particle), not the whole buffer
    const n = hi + 1, up = Math.max(n, this._stale);
    this._stale = 0;
    if (this.points.isSprite) this.points.count = n;   // WebGPU sprites: instances up to the last live one (dead ones in between have size 0)
    for (const a of this._attrs) {
      a.clearUpdateRanges(); a.addUpdateRange(0, up * a.itemSize); a.needsUpdate = true;
    }
  }


  /**
   * @internal a default max following 'gfx.particles': only the slots in use change, inside buffers built for the larger count, so nothing the game holds
   * (points, material, the uniforms its own material shares, the WebGPU nodes reading the attributes) is replaced. Particles above the new count go
   */
  _resize(max) {
    const n = Math.min(this.cap, Math.max(1, Math.round(max)));
    if (n === this.max) return;
    for (let i = n; i < this.max; i++) if (this.life[i] !== 0) { this.life[i] = 0; this.aAlpha.array[i] = 0; this.alive--; }
    this.max = n; this.head %= n; this._stale = this.cap;   // the next upload clears the dropped slots on the GPU too
    this.o.max = n;   // fx.o is the effect's resolved options (public): it says the count in use, a fresh object per define (Particles.js), not the game's
  }

  dispose() { this._disposed = true; this._drop(); }

  /** The handle's undo: takes the effect out of the system with the emitters attached to it (a newer define of the same name is someone else's and stays) */
  remove() {
    const { effects, emitters } = this.sys;
    if (effects.get(this.name) !== this) return;
    effects.delete(this.name);
    for (const h of [...emitters]) if (h.fx === this) h.remove();   // the handle's own remove: active goes false and the playthrough scope lets go of it
    this.dispose();
  }
}
