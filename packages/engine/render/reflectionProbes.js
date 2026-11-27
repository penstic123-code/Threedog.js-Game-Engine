// Local reflection probes (mixed into Engine.prototype): prefiltered PMREM environment captures for bounded zones (rooms, caves, tunnels, courtyards).
// Unlike scene.environment (one global map for the whole world, making indoor metal reflect outdoor sky) and bakeProbes (diffuse SH only, no specular),
// each reflection probe captures the scene from `position` into a half-float PMREM texture and assigns it to reflective materials inside `bounds`
// (tightest volume wins when zones nest; dynamic objects tracked with probe.addTarget(obj) switch zones automatically as they move).
// Works on both WebGLRenderer and WebGPURenderer, reusing the WebGPU render target across rebakes so materials do not recompile.
import * as THREE from 'three';
import { engineOwned } from '../core/scene/things.js';
import { readParams } from '../core/base/params.js';
import { codedError } from '../core/base/errorHints.js';
import { fmt } from '../core/base/validate.js';
import { vec3 } from '../core/base/math.js';
import { isWebGPU, webgpuPart, freshFrame, onRendererSwap } from './backend.js';
import { mats } from './lit.js';

const SCHEMA = {
  bounds: { type: 'object', desc: 'THREE.Box3 or { min, max } world volume where this reflection probe applies' },
  position: { type: 'any', optional: true, desc: 'capture origin (default: center of bounds)' },
  resolution: { type: 'int', optional: true, min: 16, max: 512, desc: 'PMREM size in px (default 256, 128 on low tier)' },
  near: { type: 'number', default: 0.1, min: 0.01, desc: 'capture near plane in meters' },
  far: { type: 'number', default: 100, min: 0.2, desc: 'capture far plane in meters' },
  intensity: { type: 'number', default: 1, min: 0, desc: 'multiplier on bound materials envMapIntensity' },
  autoAssign: { type: 'bool', default: true, desc: 'bind static meshes currently inside bounds automatically' },
  include: { type: 'function', optional: true, desc: '(object) => bool: objects returning false are hidden while capturing' },
  owner: { type: 'string', default: 'game', desc: 'who created the probe (describe().render.reflectionProbes)' },
};

const BAD_BOUNDS = 'engine.addReflectionProbe({ bounds }): bounds must be a THREE.Box3 or { min: [x, y, z], max: [x, y, z] } with max >= min on every axis; got {got}';

const probeList = e => (e._reflectionProbes ??= new Set());
const matOrigins = new WeakMap();
const _center = new THREE.Vector3(), _size = new THREE.Vector3(), _objBox = new THREE.Box3(), _pos = new THREE.Vector3();

function readBox(bounds) {
  if (!bounds || typeof bounds !== 'object' || !bounds.min || !bounds.max) {
    throw codedError('probes-option', fmt(BAD_BOUNDS, { got: JSON.stringify(bounds) }));
  }
  const min = vec3(bounds.min), max = vec3(bounds.max);
  if (![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite) || max.x < min.x || max.y < min.y || max.z < min.z) {
    throw codedError('probes-option', fmt(BAD_BOUNDS, { got: JSON.stringify({ min, max }) }));
  }
  return new THREE.Box3(min.clone(), max.clone());
}

function volumeOf(box) {
  box.getSize(_size);
  return Math.max(1e-6, _size.x) * Math.max(1e-6, _size.y) * Math.max(1e-6, _size.z);
}

function takesEnv(m) {
  return !!(m && ('envMap' in m) && (m.isMeshStandardMaterial || m.isMeshPhysicalMaterial || m.isMeshLambertMaterial || m.isMeshPhongMaterial
    || m.isMeshStandardNodeMaterial || m.isMeshPhysicalNodeMaterial));
}

function rememberMat(m) {
  if (!matOrigins.has(m)) matOrigins.set(m, { envMap: m.envMap ?? null, intensity: m.envMapIntensity ?? 1, owner: null });
  return matOrigins.get(m);
}

/** Pick the smallest-volume live probe whose bounds contain worldPoint, or null */
function bestProbeAt(e, worldPoint) {
  const list = e._reflectionProbes;
  if (!list?.size) return null;
  let best = null, bestVol = Infinity;
  for (const p of list) {
    if (!p._dead && p.box.containsPoint(worldPoint)) {
      const v = p._vol;
      if (v < bestVol) { bestVol = v; best = p; }
    }
  }
  return best;
}

function assignMat(m, probe) {
  const orig = rememberMat(m);
  const nextMap = probe ? probe.texture : orig.envMap;
  const nextInt = probe ? orig.intensity * probe.intensity : orig.intensity;
  const changedMap = (m.envMap ?? null) !== nextMap;
  orig.owner = probe;
  m.envMap = nextMap;
  if ('envMapIntensity' in m) m.envMapIntensity = nextInt;
  if (changedMap) m.needsUpdate = true;
}

function reassignAllStatic(e) {
  for (const p of probeList(e)) if (!p._dead && p._auto) p._bindStatic();
}

function drawReflectionProbes(e, scene) {
  const list = [...probeList(e)].filter(p => !p._dead);
  if (!list.length) return () => {};
  const group = engineOwned('debug', new THREE.Group());
  group.name = 'debug:reflectionProbes';
  const sphereGeo = new THREE.SphereGeometry(0.35, 16, 12);
  const disposables = [sphereGeo];
  for (const p of list) {
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1, roughness: 0.05, envMap: p.texture, envMapIntensity: p.intensity });
    disposables.push(mat);
    const orb = new THREE.Mesh(sphereGeo, mat);
    orb.position.copy(p.position);
    const helper = new THREE.Box3Helper(p.box, 0xcccccc);
    disposables.push(helper.geometry, helper.material);
    group.add(orb, helper);
  }
  scene.add(group);
  return () => { group.removeFromParent(); for (const d of disposables) d.dispose(); };
}

class LocalReflectionProbe {
  constructor(e, o, box, pos) {
    this._e = e;
    this.box = box;
    this._vol = volumeOf(box);
    this.position = pos;
    this._resGiven = o.resolution ?? null;
    this.near = o.near;
    this.far = o.far;
    this.intensity = o.intensity;
    this._auto = o.autoAssign;
    this._include = o.include ?? null;
    this.owner = o.owner;
    this._pmrem = null;
    this._target = null;
    this._boundMats = new Set();
    this._dynamic = new Set();
    this._dynHook = null;
    this._dead = false;
    this.bakeMs = 0;
    this._swap = onRendererSwap(e, () => {
      this._pmrem?.dispose(); this._pmrem = null;
      this._target?.dispose(); this._target = null;
      if (!this._dead && e.ready) this.bake();
    });
    this._restored = e.events.on('page:contextrestored', () => { if (!this._dead) this.bake(); });
    probeList(e).add(this);
    this.bake();
  }

  get texture() { return this._target?.texture ?? null; }

  _size() { return this._resGiven ?? (this._e.tier === 'low' ? 128 : 256); }

  /** Re-capture the local scene from `position` into the prefiltered PMREM map */
  bake() {
    if (this._dead) return this;
    const e = this._e, r = e.renderer;
    const gpu = isWebGPU(r);
    if (gpu && typeof r.hasInitialized === 'function' && !r.hasInitialized()) return this;
    const t0 = performance.now();
    this._pmrem ??= new (gpu ? webgpuPart('classes', 'engine.addReflectionProbe').PMREMGenerator : THREE.PMREMGenerator)(r);
    const hide = [];
    e.scene.traverse(x => {
      if (!x.visible) return;
      if (x.name === 'debug:reflectionProbes' || (this._include && (x.isMesh || x.isPoints || x.isLine || x.isSprite) && !this._include(x))) hide.push(x);
    });
    const old = this._target;
    let next = null;
    for (const x of hide) x.visible = false;
    try {
      freshFrame(r);
      const opts = gpu ? { size: this._size(), position: this.position, renderTarget: old } : { size: this._size(), position: this.position };
      next = this._pmrem.fromScene(e.scene, 0, this.near, this.far, opts);
    } finally {
      for (const x of hide) x.visible = true;
    }
    if (old && old !== next) old.dispose();
    this._target = next;
    this.bakeMs = performance.now() - t0;
    if (this._auto) reassignAllStatic(e);
    for (const m of this._boundMats) if (matOrigins.get(m)?.owner === this) assignMat(m, this);
    this._updateDynamic();
    return this;
  }

  /** @internal */
  _bindStatic() {
    this._e.scene.updateMatrixWorld(true);
    this._e.scene.traverseVisible(o => {
      if (!o.isMesh || o.userData?.moving || o.isSkinnedMesh) return;
      if (!o.geometry?.boundingBox) o.geometry?.computeBoundingBox?.();
      if (o.geometry?.boundingBox) _objBox.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld).getCenter(_center);
      else o.getWorldPosition(_center);
      const winner = bestProbeAt(this._e, _center);
      if (winner !== this) return;
      for (const m of mats(o)) if (takesEnv(m)) {
        this._boundMats.add(m);
        assignMat(m, this);
      }
    });
  }

  /**
   * Bind an Object3D subtree or a Material to local reflection probes: static materials get this probe immediately, and an Object3D passed with
   * `{ follow: true }` (default true for Object3D) updates its zone automatically as it moves between indoor and outdoor bounds. Returns `{ remove() }`.
   * @param {any} target
   * @param {{ follow?: boolean }} [opts]
   * @returns {{ remove(): void }}
   */
  addTarget(target, { follow = true } = {}) {
    if (!target || typeof target !== 'object') throw codedError('probes-option', 'reflectionProbe.addTarget(target): target must be a three.js Object3D or Material');
    if (target.isMaterial) {
      if (takesEnv(target)) { this._boundMats.add(target); assignMat(target, this); }
      return { remove: () => { this._boundMats.delete(target); if (matOrigins.get(target)?.owner === this) assignMat(target, null); } };
    }
    if (!target.isObject3D) throw codedError('probes-option', 'reflectionProbe.addTarget(target): target must be an Object3D or Material');
    const touched = new Set();
    const applyZone = probe => {
      target.traverse(o => {
        if (!o.isMesh) return;
        for (const m of mats(o)) if (takesEnv(m)) { touched.add(m); assignMat(m, probe); }
      });
    };
    if (!follow) {
      applyZone(this);
      return { remove: () => { for (const m of touched) if (matOrigins.get(m)?.owner === this) assignMat(m, null); touched.clear(); } };
    }
    const rec = { target, last: undefined, applyZone, touched };
    this._dynamic.add(rec);
    this._ensureDynHook();
    this._stepRec(rec);
    return {
      remove: () => {
        if (!this._dynamic.delete(rec)) return;
        for (const m of touched) assignMat(m, null);
        touched.clear();
        if (!this._dynamic.size) { this._dynHook?.remove(); this._dynHook = null; }
      },
    };
  }

  /** @internal */
  _ensureDynHook() {
    if (this._dynHook) return;
    this._dynHook = this._e.onFrame(() => this._updateDynamic());
  }

  /** @internal */
  _stepRec(rec) {
    rec.target.getWorldPosition(_pos);
    const probe = bestProbeAt(this._e, _pos);
    if (probe !== rec.last) { rec.last = probe; rec.applyZone(probe); }
  }

  /** @internal */
  _updateDynamic() {
    for (const rec of this._dynamic) this._stepRec(rec);
  }

  /** describe().render.reflectionProbes row @internal */
  info() {
    const p = this.position, r = v => Math.round(v * 100) / 100;
    this.box.getSize(_size);
    return {
      owner: this.owner, position: [r(p.x), r(p.y), r(p.z)],
      size: [r(_size.x), r(_size.y), r(_size.z)], resolution: this._size(),
      materials: this._boundMats.size, tracked: this._dynamic.size, bakeMs: Math.round(this.bakeMs),
    };
  }

  /** Remove the probe, restore every material it owned (or hand it to an enclosing probe), and free GPU memory */
  remove() {
    if (this._dead) return;
    this._dead = true;
    probeList(this._e).delete(this);
    this._dynHook?.remove(); this._dynHook = null;
    for (const rec of this._dynamic) {
      const fallback = bestProbeAt(this._e, rec.target.getWorldPosition(_pos));
      rec.applyZone(fallback);
    }
    this._dynamic.clear();
    for (const m of this._boundMats) if (matOrigins.get(m)?.owner === this) assignMat(m, null);
    this._boundMats.clear();
    reassignAllStatic(this._e);
    for (const p of probeList(this._e)) if (!p._dead) p._updateDynamic();
    this._swap.remove();
    this._restored.remove();
    this._target?.dispose(); this._target = null;
    this._pmrem?.dispose(); this._pmrem = null;
  }
}

/** Mixed into Engine.prototype (core/engine/Engine.js) */
export const reflectionProbeMethods = {
  /**
   * Capture a local prefiltered PMREM reflection probe for `bounds` (rooms, caves, tunnels, courtyards) so metallic and glossy surfaces inside `bounds`
   * reflect their local surroundings instead of the outdoor sky. Nested bounds pick the smallest enclosing volume; moving objects added with
   * `probe.addTarget(player.root)` transition between zones automatically. Returns a handle `{ texture, box, position, bake(), addTarget(), remove() }`.
   * @example const roomProbe = engine.addReflectionProbe({ bounds: { min: [-8, 0, -8], max: [8, 4, 8] } });
   * @param {{ bounds: THREE.Box3 | { min: any, max: any }, position?: any, resolution?: number, near?: number, far?: number, intensity?: number, autoAssign?: boolean, include?: (o: THREE.Object3D) => boolean, owner?: string }} opts
   * @returns {import('../types/core').ReflectionProbe}
   * @experimental
   */
  addReflectionProbe(opts) {
    const o = readParams('engine.addReflectionProbe()', SCHEMA, opts);
    const box = readBox(o.bounds);
    const pos = o.position != null ? vec3(o.position).clone() : box.getCenter(new THREE.Vector3());
    this._reflectionProbeView ??= this.debug?.defineView('reflectionProbes', {
      what: 'each reflection probe as a mirror sphere at its capture point with its bounds box',
      apply: scene => drawReflectionProbes(this, scene),
    });
    return new LocalReflectionProbe(this, o, box, pos);
  },
};
