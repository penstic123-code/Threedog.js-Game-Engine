// The units gi.js is built from: the Brick (one pool slot of 125 probes) and the game's Volume handle, plus the pure helpers they and the bake job
// (giBake.js) share: light signature, mean irradiance, the fitted box, the shared constants.
import * as THREE from 'three/webgpu';
import { BAKE_DARK } from './giPool.js';
import { BRICK_N } from './probeGridRead.tsl.js';
import { decodeW } from './giCover.js';
import { FREE_N } from './giClassify.js';
import { codedError } from '../core/base/errorHints.js';
import { sceneLights } from './backend.js';
import { staticFlag } from './staticGeometry.js';

export const SH = 27, N = BRICK_N, NP = N * N * N;   // SH floats per probe, probes per brick edge, probes per brick
export const CONVERGED = 0.02;    // a pass that changes a brick's mean light by less than this fraction stops; a light whose emitted light changes less than this does not rebake
export const MAX_PASSES = 32;     // most passes per round (only a safety net): each pass's change falls by the ratio albedo x enclosure, so a 0.5-albedo room needs about 6 passes to CONVERGED, a 0.9 white room twenty to thirty

/** Transmissive or transparent surfaces do not block a probe's view: probes see the sky through a window (the visibility pass and its warm-up) @param {any} m */
export const seeThrough = m => m.transparent || m.transmission > 0;

export const STRINGS = {
  kind: "engine.gfx.gi.add({ kind }): kind is 'volume' (a box of light probes for one room, over the automatic ones) or 'exclude' (a box where no probes go: plain sky light), got {got}",
  auto: 'engine.gfx.gi.set({ auto }): true (the engine lays probes wherever something overhead hides the sky) or false (only the volumes the game adds), got {got}',
  where: "engine.gfx.gi.add({ kind: 'volume' | 'exclude' }): give fit (the room's Object3D: the box is fitted to its inner walls) or box ({ min: [x, y, z], max: [x, y, z] } with min < max on every axis), got {got}",
  num: 'engine.gfx.gi.add({ {key} }): {want}, got {got}',
  fitEmpty: "engine.gfx.gi.add({ fit }): '{name}' has no visible mesh to fit a box to",
};
export const fmt = (s, o) => s.replace(/\{(\w+)\}/g, (_, k) => String(o[k]));

/**
 * A box fitted to the walls: from the centre of the object's bounding box, 9 parallel rays along each of +-x, +-y, +-z (3 x 3 points across the box's section); in each direction the farthest hit is the inner wall.
 * Why the farthest: looking out from inside a room the farthest surface is the wall (furniture is nearer); rays that hit nothing (windows, doorways) do not count; a direction with no hit at all uses the bounding box face.
 * @param {THREE.Object3D} obj @returns {THREE.Box3}
 * @internal
 */
export function fitBox(obj) {
  obj.updateWorldMatrix(true, true);
  const meshes = [];
  obj.traverseVisible(o => { if (/** @type {any} */ (o).isMesh) meshes.push(o); });
  if (!meshes.length) throw codedError('gi-option', fmt(STRINGS.fitEmpty, { name: obj.name || obj.type }));
  const outer = new THREE.Box3();
  for (const m of meshes) outer.expandByObject(m);
  const c = outer.getCenter(new THREE.Vector3()), size = outer.getSize(new THREE.Vector3()), box = outer.clone();
  const rc = new THREE.Raycaster(), o = new THREE.Vector3(), d = new THREE.Vector3();
  for (let a = 0; a < 3; a++) for (const s of [-1, 1]) {
    const u = (a + 1) % 3, v = (a + 2) % 3;
    let far = -1;
    for (const fu of [-0.25, 0, 0.25]) for (const fv of [-0.25, 0, 0.25]) {
      o.copy(c); o.setComponent(u, c.getComponent(u) + fu * size.getComponent(u)); o.setComponent(v, c.getComponent(v) + fv * size.getComponent(v));
      d.set(0, 0, 0).setComponent(a, s);
      rc.set(o, d); rc.far = size.getComponent(a);
      const hit = rc.intersectObjects(meshes, false)[0];
      if (hit) far = Math.max(far, hit.distance);
    }
    if (far > 0) (s < 0 ? box.min : box.max).setComponent(a, c.getComponent(a) + s * far);
  }
  return box;
}

/** @internal A brick's bounce in the bake index: 1 (physical bounce) once it has baked a pass, BAKE_DARK while cold (never baked or just refreshed, including the ones in the batch now baking their first pass).
 *  A cold brick is not written as 0: the reader multiplies the light by 0 for bounce 0 but still writes the fallback, so probes against a surface in the first pass would sample the light an occluded surface emits as L0 x sky share, which physically does not exist.
 *  @param {{ cold: boolean }} b */
export function bakeIndexBounce(b) { return b.cold ? BAKE_DARK : 1; }

/** @internal applied to one brick: redo visibility and probe positions, restart cold, reset this signature's pass count. The generation gen goes up: a batch running now (visibility or SH)
 *  sees the changed generation when it finishes and drops its result instead of writing needVis / cold / pending (otherwise a batch sampled before the door opened would overwrite the refresh; see startBatch, finishBatch) @param {any} b */
export function refreshBrick(b) { b.failed = null; b.needVis = true; b.cold = true; b.pending = MAX_PASSES; b.sigPasses = 0; b.refinedSig = false; b.gen++; }

/** A brick's mean irradiance (mean luminance of the probes' SH constant terms x 0.886227 = the constant term after cosine convolution, as the first term of three's getShIrradianceAt): per-pass diagnostics and convergence tests read it (a volume's passes use the mean over its bricks) */
export function meanIrradiance(sh) {
  const n = sh.length / SH; let sum = 0;
  for (let i = 0; i < n; i++) sum += 0.2126 * sh[i * SH] + 0.7152 * sh[i * SH + 1] + 0.0722 * sh[i * SH + 2];
  return n ? 0.886227 * sum / n : 0;
}

const SIG_P = new THREE.Vector3(), SIG_Q = new THREE.Vector3(), SIG_BOX = new THREE.Box3(), SIG_S = new THREE.Sphere();
const TURN = 0.02;   // a light direction that moved by this chord (about 1.15 degrees) is a new light direction; a spot narrower than twice it uses half its outer angle
const put = (a, v) => { a[0] = v.x; a[1] = v.y; a[2] = v.z; };
const record = () => ({ e: [0, 0, 0, 0, 0, 0], p: [0, 0, 0], d: [0, 0, 0], u: [0, 0, 0], range: 0, decay: 0, angle: 0, penumbra: 0, w: 0, h: 0, tex: 0, all: false, spot: false, seen: false });
/**
 * The lighting a capture sees, one record per light keyed by three's light id, plus 'env' for scene.environmentIntensity and the identity (three's texture id, 0 = none) of scene.environment, so a swapped map wakes every brick. A record holds what the light emits (e: colour x intensity,
 * a hemisphere light's sky then ground) and where: p world position, d world unit direction (a directional or hemisphere light: towards the light; a spot: along the beam; a rect
 * area light: its -z face normal, u its x axis), range (0 = unlimited, three's distance), decay, angle, penumbra, w, h. all = the light reaches every brick (directional, rect
 * area, hemisphere, environment: no finite cutoff), spot = the cone limits it. Only compared (lightWakes), never a physical quantity.
 * `out` is filled in place (records reused) and returned: a caller that compares every frame passes its own map, one that keeps the signature clones it (structuredClone)
 * @param {any} scene @param {Map<number | string, any>} [out] @param {any} [areas] @returns {Map<number | string, any>}
 */
export function lightSignature(scene, out = new Map(), areas = null) {
  for (const r of out.values()) r.seen = false;
  // the scene's tracked lights (render/backend.js sceneLights), read live; one whose own flag or any ancestor's is off does not shine (what traverseVisible skipped)
  for (const l of sceneLights(scene)) {
    // userData.static = false (on the light or a parent: a carried torch) keeps a light out of the bake, as for lightmaps: captureScene turns it off for each capture
    if (l.isLightProbe || l.isLightProbeGrid || l.isGIPool || staticFlag(l) === false) continue;
    let shown = true;
    for (let a = l; a; a = a.parent) if (!a.visible) { shown = false; break; }
    if (!shown) continue;
    let r = out.get(l.id);
    if (!r) out.set(l.id, r = record());
    r.seen = true;
    const I = l.userData.steadyIntensity ?? areas?.worldIntensity(l) ?? l.intensity, e = r.e;   // lightPool lights give the level without flicker
    e[0] = l.color.r * I; e[1] = l.color.g * I; e[2] = l.color.b * I;
    const g = l.isHemisphereLight ? l.groundColor : null;
    e[3] = g ? g.r * I : 0; e[4] = g ? g.g * I : 0; e[5] = g ? g.b * I : 0;
    // Ambient emission is position independent. Directional and hemisphere lights use direction only.
    if (!l.isAmbientLight) l.getWorldPosition(SIG_P);
    put(r.p, l.isAmbientLight || l.isDirectionalLight || l.isHemisphereLight ? SIG_Q.set(0, 0, 0) : SIG_P);
    r.spot = !!l.isSpotLight; r.all = !l.isPointLight && !l.isSpotLight;
    r.range = r.all ? 0 : l.distance; r.decay = r.all ? 0 : l.decay; r.angle = r.spot ? l.angle : 0; r.penumbra = r.spot ? l.penumbra : 0;
    r.w = l.isRectAreaLight ? l.width : 0; r.h = l.isRectAreaLight ? l.height : 0;
    if (l.isDirectionalLight || l.isSpotLight) {
      l.target.getWorldPosition(SIG_Q);
      put(r.d, l.isSpotLight ? SIG_Q.sub(SIG_P).normalize() : SIG_P.sub(SIG_Q).normalize());
    } else if (l.isRectAreaLight) {
      put(r.d, SIG_Q.set(0, 0, -1).transformDirection(l.matrixWorld)); put(r.u, SIG_Q.set(1, 0, 0).transformDirection(l.matrixWorld));
    } else if (l.isHemisphereLight) put(r.d, SIG_P.normalize());
    else put(r.d, SIG_Q.set(0, 0, 0));
  }
  let env = out.get('env');
  if (!env) out.set('env', env = Object.assign(record(), { all: true }));
  env.seen = true; env.e[0] = areas?.worldIntensity(scene) ?? scene.environmentIntensity ?? 1; env.tex = scene.environment?.id ?? -1;
  // Two axes also catch roll about the viewing direction. Reuse the record and the light turn threshold.
  if (scene.environment && scene.environmentRotation) {
    put(env.d, SIG_Q.set(0, 0, -1).applyEuler(scene.environmentRotation));
    put(env.u, SIG_Q.set(1, 0, 0).applyEuler(scene.environmentRotation));
  } else {
    env.d.fill(0); env.u.fill(0);
  }
  for (const [k, r] of out) if (!r.seen) out.delete(k);
  return out;
}

const energy = r => r ? r.e[0] + r.e[1] + r.e[2] + r.e[3] + r.e[4] + r.e[5] : 0;
const far = (a, b, d) => (a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2 >= d * d;
/** One light changed enough between two records (was, now; null = absent or hidden) to matter for probes of spacing s: emitted light by CONVERGED or more of what it was (from none, any;
 *  per light, so a bright sun does not hide a lamp), moved by half a spacing or more (half the sampling interval), turned by TURN, or its reach or beam changed by as much; dark in both, nothing */
function lightMoved(was, now, s) {
  if (was && now && was.tex !== now.tex) return true;
  const e0 = energy(was), e1 = energy(now);
  if (!e0 && !e1) return false;
  if (!was || !now) return true;
  let diff = 0;
  for (let i = 0; i < 6; i++) diff += Math.abs(now.e[i] - was.e[i]);
  if (e0 ? diff / e0 >= CONVERGED : diff > 0) return true;
  const half = 0.5 * s, turn = now.spot ? Math.min(TURN, now.angle / 2) : TURN;
  return far(was.p, now.p, half) || far(was.d, now.d, turn) || far(was.u, now.u, turn) || !was.range !== !now.range || Math.abs(now.range - was.range) >= half
    || Math.abs(now.w - was.w) >= half || Math.abs(now.h - was.h) >= half || Math.abs(now.angle - was.angle) >= turn
    || Math.abs(now.decay - was.decay) >= CONVERGED || Math.abs(now.penumbra - was.penumbra) >= CONVERGED;
}
/** A light's record reaches the brick bounds (box, enclosing sphere): within the range sphere (0 = unlimited) and, for a spot, the cone widened by the sphere's angular radius (conservative) */
function reaches(r, box, sphere) {
  if (!r) return false;
  if (r.all) return true;
  SIG_P.fromArray(r.p);
  if (r.range && box.distanceToPoint(SIG_P) > r.range) return false;
  if (!r.spot) return true;
  const v = SIG_Q.subVectors(sphere.center, SIG_P), len = v.length();
  if (len <= sphere.radius) return true;
  const cos = (v.x * r.d[0] + v.y * r.d[1] + v.z * r.d[2]) / len;
  return Math.acos(Math.min(1, Math.max(-1, cos))) <= r.angle + Math.asin(sphere.radius / len);
}
/**
 * Whether brick b must bake again: a light changed (lightMoved, at b's own spacing) since `was`, the records of b's last bounce pass, and its old or its new self reaches b's box.
 * Comparing with the brick's own last pass, not the last frame, lets small moves add up
 * @param {Map<number | string, any>} was @param {Map<number | string, any>} now @param {{ origin: number[], s: number }} b
 */
export function lightWakes(was, now, b) {
  let bounds = false;
  const near = (/** @type {any} */ r) => {
    if (!bounds) { brickBox(b, SIG_BOX).getBoundingSphere(SIG_S); bounds = true; }
    return reaches(r, SIG_BOX, SIG_S);
  };
  for (const [k, r] of now) { const w = was.get(k) ?? null; if (lightMoved(w, r, b.s) && (near(w) || near(r))) return true; }
  for (const [k, w] of was) if (!now.has(k) && lightMoved(w, null, b.s) && near(w)) return true;
  return false;
}

/** Two boxes overlap with positive volume (touching faces do not count) @param {THREE.Box3} a @param {THREE.Box3} b */
export const boxOverlap = (a, b) => [0, 1, 2].every(i => Math.min(a.max.getComponent(i), b.max.getComponent(i)) - Math.max(a.min.getComponent(i), b.min.getComponent(i)) > 1e-6);

/** Number of 1s in a mask (null = 0) @param {Uint8Array | null} m */
export const count = m => { let n = 0; if (m) for (const v of m) n += v; return n; };

/** A brick's world box (probe 0 to probe 4, closed), into `out` when given @param {{ origin: number[], s: number }} b @param {THREE.Box3} [out] */
export const brickBox = (b, out = new THREE.Box3()) => { out.min.fromArray(b.origin); out.max.copy(out.min).addScalar((N - 1) * b.s); return out; };

/** Bytes of a brick's CPU SH arrays (target, shown, ref0, m, mRef, acc while refining; 125 x 27 floats each): describe's pool.cpuMB adds it to the cover maps @param {Iterable<any>} bricks */
export function brickCpuBytes(bricks) {
  let n = 0;
  for (const b of bricks) for (const a of [b.target, b.shown, b.ref0, b.m, b.mRef, b.acc]) if (a) n += a.byteLength;
  return n;
}

/**
 * What is shown during a warm rebake's bounce passes: the old mean plus the k = 0 change, m + (y0 - mRef). When the light drops a lot (lights off, nightfall) some probes have mRef > m + y0 and L0 would go negative;
 * those probes fall back to this pass's y0 as a whole (y0 is a real capture, never negative); transient, refined again after convergence
 * @param {Float32Array} m @param {Float32Array} y0 @param {Float32Array} mRef @returns {Float32Array}
 */
export function warmShown(m, y0, mRef) {
  const out = new Float32Array(y0.length);
  for (let p = 0; p < y0.length; p += SH) {
    let neg = false;
    for (let i = p; i < p + SH; i++) { out[i] = m[i] + y0[i] - mRef[i]; if (i < p + 3 && out[i] < 0) neg = true; }
    if (neg) out.set(y0.subarray(p, p + SH), p);
  }
  return out;
}

/** A brick: one pool slot, 125 probes. Key = level + level cell coordinate; when volumes change, baked light stays as long as the key does */
export class Brick {
  /** @param {number} lvl @param {number[]} coord level cell coordinate @param {number} s probe spacing (m) @param {number} shift lattice origin (per axis, m; giPool.js GIPool.shift) */
  constructor(lvl, coord, s, shift) {
    this.lvl = lvl; this.coord = coord; this.s = s; this.origin = coord.map(c => c * s * (N - 1) + shift);
    this.slot = -1; this.offsets = new Float32Array(NP * 4); this.needVis = true; this.cold = true; this.pending = MAX_PASSES; this.bakes = 0;
    /** @type {Float32Array | null} */ this.target = null; /** @type {Float32Array | null} */ this.shown = null;
    /** probes per layer after layering (covered / open), reported by describe */ this.layers = { covered: 0, open: 0, eaveFlips: 0, overGuard: 0 };
    /** Free distance per probe from the visibility pass (FREE_N per probe, in offsets order) and its cap (m); the eave test reads it, and re-layering reads it again when the cover maps change */
    this.free = new Float32Array(NP * FREE_N); this.freeMax = 0;
    /** Probes snapped to a face (giSnap.js, in offsets order; null = never) and counts (snapped / ties): when layering, these probes take the layer of their neighbour at snap time and are not re-judged */
    this.snapped = null; this.snap = { count: 0, ties: 0 };
    this.faded = -1; this.fadeAt = 0; this.dirty = false; this.onGpu = false; this.failed = null; this.baked = null; this.gone = false; this.change = 1; this.mean = 0;
    /** Raw value of the latest k = 0 capture: the bounce pass's change compares against it (not target: after refining, target is a K-sample mean and differs from one sample by rotation noise) @type {Float32Array | null} */ this.ref0 = null;
    /** Refined mean and the ref0 it was made with (a warm rebake's display m + (y0 - mRef) and "did the light change" both use them) @type {Float32Array | null} */ this.m = null; /** @type {Float32Array | null} */ this.mRef = null;
    /** While refining: the next pass's index k (0 = not refining) and the running mean @type {number} */ this.refine = 0; /** @type {Float32Array | null} */ this.acc = null;
    /** Who asked for this brick: a game volume (Volume), or null = auto-laid; covered = covered probes on the lattice (the auto-laid ones are kept or dropped by it when the pool is full) */ this.owner = null; this.covered = 0;
    /** Probes to use (in offsets order, 1 = capture SH) and which were captured last time: unused ones are not captured and their pool offsets are marked inactive so readers skip them @type {Uint8Array | null} */ this.used = null;
    /** This brick's own need (giLayout.js _used); used adds the shared probes equal-level neighbours need (_reconcile) @type {Uint8Array | null} */ this.need = null;
    /** @type {Uint8Array | null} */ this.captured = null;
    /** Bounce passes already baked under this light signature (at most MAX_PASSES) and whether refining already ran under this signature (refining happens once per signature) */ this.sigPasses = 0; this.refinedSig = false;
    /** Generation of refresh and the generation when this batch started (refreshBrick): different = refresh happened while the batch ran, so its result is void */ this.gen = 0; this.jobGen = 0;
    /** The batch number (Gi._batches) that last took this brick, 0 = never: the fair batch serves the least recently served work first */ this.served = 0;
  }
}

/**
 * The handle gi.add returns. info(): describe().render.gi.volumes row (box, cover: the union of its bricks, spacing, level, bricks: how many it covers / baked / without a pool slot, probes, inactive, relocated,
 * state 'baking' | 'stale' | 'ready' | 'failed', bakes, passes: { mean, change, writeBack? } after each batch once all its bricks have a first pass (mean of all its bricks, the batch's largest change; writeBack: a refine mean m
 * was written back to the pools since the row before, so the mean may step either way by the rotation noise: the rise is monotone between write-backs only), lastBakeMs: wall time of its last batch, spread over frames by the per-frame budget;
 * lastVisMs: wall time of the last visibility bake of its bricks)
 * @typedef {{ name: string, readonly box: { min: number[], max: number[] }, whenReady: Promise<void>, set(patch: { bounce?: number, priority?: number }): void,
 *   refresh(): void, info(): Record<string, any>, remove(): void }} GiVolume
 */

export class Volume {
  /** @param {import('./gi.js').Gi} gi @param {any} spec the read options */
  constructor(gi, spec) {
    this.gi = gi; this.name = spec.name; this.spec = spec; this.box = spec.box; this.from = spec.from; this.order = gi.order++;
    /** @type {Set<Brick>} */ this.bricks = new Set(); this.dropped = 0; this.passes = []; /** set when a refine mean m was written back and the next passes row has not recorded it yet */ this.wroteBack = false; this.lastBakeMs = 0; this.lastVisMs = 0; this.gone = false; this.isReady = false;
    /** @type {Promise<void>} */ this.whenReady = new Promise(go => { this._ready = () => { this.isReady = true; go(); }; });
  }
  /** The level the box uses: spacing rounds to the nearest level (s or 2s, only these two); finer than the tier spacing is placed at the tier spacing, which info reports */
  get lvl() { const s0 = this.gi.pool?.spacing ?? 1; return this.spec.spacing !== undefined && this.spec.spacing >= 1.5 * s0 ? 1 : 0; }
  info() {
    let inactive = 0, relocated = 0, baked = 0, failed = this.gi.pool?.cover.failed, stale = false, bakes = Infinity, covered = 0, open = 0, eaveFlips = 0, overGuard = 0, snapped = 0, ties = 0, refined = Infinity, captured = 0;
    const K = this.gi.tierInfo.refine;
    for (const b of this.bricks) {
      refined = Math.min(refined, b.refine > 0 ? b.refine : b.m ? K : b.ref0 ? 1 : 0);   // how many captures went into this brick's mean (an early stop counts as done)
      snapped += b.snap.count; ties += b.snap.ties; captured += count(b.captured);
      covered += b.layers.covered; open += b.layers.open; eaveFlips += b.layers.eaveFlips; overGuard += b.layers.overGuard;
      for (let i = 0; i < NP; i++) { const o = b.offsets, k = i * 4; if (b.needVis) break; if (decodeW(o[k + 3]).inactive) inactive++; else if (Math.hypot(o[k], o[k + 1], o[k + 2]) > 0.01) relocated++; }
      if (b.onGpu) baked++;
      if (b.failed) failed = b.failed;
      if (b.pending > 0 || this.gi.job?.bricks.includes(b)) stale = true;
      bakes = Math.min(bakes, b.bakes);
    }
    const n = this.bricks.size, s0 = this.gi.pool?.spacing, r3 = v => [v.x, v.y, v.z].map(x => Math.round(x * 100) / 100);
    const spacing = s0 ? s0 * 2 ** this.lvl : null;
    // What it really covers: the union of its bricks' boxes (cell-aligned, larger than the game's box); inspect gi uses it to decide whether a pixel is in the volume
    const cover = new THREE.Box3(); for (const b of this.bricks) cover.union(brickBox(b));
    return { name: this.name, from: this.from, box: { min: r3(this.box.min), max: r3(this.box.max) }, ...(n ? { cover: { min: r3(cover.min), max: r3(cover.max) } } : {}), spacing, level: this.lvl,
      ...(this.spec.spacing !== undefined && s0 && this.spec.spacing < s0 - 1e-9 ? { spacingNote: `asked ${this.spec.spacing} m, finer than the tier spacing: placed at ${s0} m` } : {}),
      bricks: n, baked, ...(this.dropped ? { dropped: this.dropped, droppedWhy: 'pool full' } : {}), probes: n * NP, captured, inactive, relocated, layers: { covered, open, eaveFlips, overGuard }, snap: { snapped, ties },
      priority: this.spec.priority, bounce: this.spec.bounce, passes: this.passes.slice(), refine: `${n ? refined : 0}/${K}`,
      state: failed ? 'failed' : baked < n || !n && !this.isReady ? 'baking' : stale ? 'stale' : 'ready', bakes: n ? bakes : 0,
      lastBakeMs: Math.round(this.lastBakeMs), lastVisMs: Math.round(this.lastVisMs), ...(failed ? { failed: String(failed.message ?? failed) } : {}) };
  }
  set(patch) {
    const { bounce, priority } = patch ?? {};
    if (bounce !== undefined) this.gi.num('bounce', bounce);
    if (priority !== undefined) this.gi.num('priority', priority);
    if (bounce !== undefined) this.spec.bounce = bounce;
    if (priority !== undefined) this.spec.priority = priority;
    this.gi.dirty = true;
  }
  /** The door opened or furniture moved: visibility and probe positions are redone, so these bricks restart cold (the previous light no longer belongs to these probes) */
  refresh() { for (const b of this.bricks) refreshBrick(b); this.gi.pool?.cover.invalidate(this.box); }
  remove() {
    if (this.gone) return;
    this.gone = true; this.gi.list = this.gi.list.filter(v => v !== this); this.gi.dirty = true; this.gi._sync();
    this._ready();
  }
}
