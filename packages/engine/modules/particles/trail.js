import { releaseTransient } from '../../core/engine/runtime.js';
// Ribbon / trail primitive (helper of Particles.js): zero-allocation ring-buffer triangle strip drawn as one THREE.Mesh.
// Supports camera-facing billboard ribbons (projectiles, magic streaks, wakes) and two-point blade ribbons (offsetA + offsetB for 3D sword slashes).
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { curve } from './effect.js';
import { readParams } from '../../core/base/params.js';
import { needMaterial } from '../../core/base/validate.js';
import { codedError } from '../../core/base/errorHints.js';
import { engineOwned } from '../../core/scene/things.js';
import { drawOnly } from '../../core/scene/drawOnly.js';
import { markEngineMade } from '../../render/patches.js';

export const DEFAULT_TRAIL_MAX = 32;

const TRAIL_PARAMS = {
  maxPoints: { type: 'int', optional: true, min: 2, max: 1024, desc: 'maximum trail sample points (default 32, halved on low quality when omitted)' },
  lifetime: { type: 'number', default: 0.4, min: 0.01, desc: 'seconds each trail sample lives' },
  minDistance: { type: 'number', default: 0.05, min: 0.001, desc: 'minimum travel distance in meters between sampled points' },
  width: 'any?',
  color: 'any?',
  opacity: 'any?',
  blending: { type: 'string', default: 'normal', values: ['normal', 'additive'], desc: 'normal or additive blending' },
  fog: { type: 'bool', default: true, desc: 'affected by scene fog' },
  offset: 'any?',
  offsetA: 'any?',
  offsetB: 'any?',
  texture: 'any?',
  material: 'any?',
};

const TRAIL_SET_PARAMS = {
  active: { type: 'bool', optional: true, desc: 'false pauses sampling new points while existing points fade out' },
  lifetime: { type: 'number', optional: true, min: 0.01, desc: 'seconds each trail sample lives' },
  minDistance: { type: 'number', optional: true, min: 0.001, desc: 'minimum travel distance in meters between sampled points' },
  width: 'any?',
  color: 'any?',
  opacity: 'any?',
};

// Module-level scratch vectors to keep per-frame trail updates allocation-free
const _camPos = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _camQ = new THREE.Quaternion();
const _curA = new THREE.Vector3();
const _curB = new THREE.Vector3();
const _pCur = new THREE.Vector3();
const _pPrev = new THREE.Vector3();
const _pNext = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _lastTan = new THREE.Vector3();
const _view = new THREE.Vector3();
const _side = new THREE.Vector3();

function readVec3Opt(where, key, value) {
  if (!(Array.isArray(value) && value.length === 3 && value.every(Number.isFinite))) {
    throw codedError('module-params', `${where}: ${key} must be [x, y, z] in meters, got ${JSON.stringify(value)}`);
  }
  return [value[0], value[1], value[2]];
}

function readWidthCurve(where, value) {
  const c = curve('size', value, where);
  for (let i = 0; i < c.v.length; i++) {
    if (c.v[i] < 0) throw codedError('module-params', `${where}: width must be >= 0, got ${JSON.stringify(value)}`);
  }
  return c;
}

function sample1(c, t) {
  return c.constant ? c.v[0] : c.terp.evaluate(t)[0];
}

function sample3(c, t, out, offset) {
  const r = c.constant ? c.v : c.terp.evaluate(t);
  out[offset] = r[0];
  out[offset + 1] = r[1];
  out[offset + 2] = r[2];
}

function makeWhiteTexture() {
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export class RibbonTrail {
  /**
   * @param {any} sys Particles instance
   * @param {THREE.Object3D} object3d
   * @param {any} [opts]
   */
  constructor(sys, object3d, opts = {}) {
    const where = 'particles.addTrail()';
    const o = readParams(where, TRAIL_PARAMS, opts);
    if (!object3d?.isObject3D) {
      throw codedError('module-params', `${where}: needs a THREE.Object3D to follow, got ${object3d === undefined ? 'undefined' : typeof object3d}`);
    }
    const hasA = o.offsetA !== undefined;
    const hasB = o.offsetB !== undefined;
    if (hasA !== hasB) {
      throw codedError('module-params', `${where}: offsetA and offsetB must both be provided for blade ribbon mode`);
    }
    if (o.texture != null && typeof o.texture !== 'string' && !o.texture.isTexture) {
      throw codedError('module-params', `${where}: texture must be an asset name, URL, THREE.Texture, or null`);
    }
    if (o.material != null) {
      needMaterial('module-params', `${where}: material`, o.material, " (null gives the engine's back)");
    }

    this.sys = sys;
    this.object = object3d;
    this._blade = hasA;
    this._offset = o.offset !== undefined ? readVec3Opt(where, 'offset', o.offset) : [0, 0, 0];
    this._offsetA = hasA ? readVec3Opt(where, 'offsetA', o.offsetA) : null;
    this._offsetB = hasB ? readVec3Opt(where, 'offsetB', o.offsetB) : null;

    this.lifetime = o.lifetime;
    this.minDistance = o.minDistance;
    this._widthCurve = readWidthCurve(where, o.width ?? 0.25);
    this._colorCurve = curve('color', o.color ?? [0xffffff, 0xffffff], where);
    this._opacityCurve = curve('opacity', o.opacity ?? [0.85, 0], where);

    const follows = o.maxPoints == null;
    this._maxFollows = follows;
    this.cap = follows ? DEFAULT_TRAIL_MAX : o.maxPoints;
    this.max = follows ? sys._trailLevelMax() : o.maxPoints;

    // Pre-allocated ring buffer (oldest at head, count live samples)
    this.head = 0;
    this.count = 0;
    this._age = new Float32Array(this.cap);
    this._pA = new Float32Array(this.cap * 3);
    this._pB = this._blade ? new Float32Array(this.cap * 3) : null;
    this._hasLastPos = false;
    this._lastA = new THREE.Vector3();
    this._lastB = this._blade ? new THREE.Vector3() : null;

    this._active = true;
    this._disposed = false;
    this._given = o.material ?? null;

    // Pre-allocated dynamic triangle-strip BufferGeometry
    const verts = this.cap * 2;
    const g = this.geometry = new THREE.BufferGeometry();
    const mkAttr = (name, size) => {
      const a = new THREE.BufferAttribute(new Float32Array(verts * size), size);
      a.setUsage(THREE.DynamicDrawUsage);
      g.setAttribute(name, a);
      return a;
    };
    this._aPos = mkAttr('position', 3);
    this._aUv = mkAttr('uv', 2);
    this._aColor = mkAttr('aColor', 3);
    this._aAlpha = mkAttr('aAlpha', 1);
    this._attrs = [this._aPos, this._aUv, this._aColor, this._aAlpha];

    const segs = this.cap - 1;
    const idx = new Uint16Array(segs * 6);
    for (let i = 0; i < segs; i++) {
      const v0 = i * 2;
      const v1 = v0 + 1;
      const v2 = v0 + 2;
      const v3 = v0 + 3;
      const o6 = i * 6;
      idx[o6] = v0; idx[o6 + 1] = v1; idx[o6 + 2] = v2;
      idx[o6 + 3] = v2; idx[o6 + 4] = v1; idx[o6 + 5] = v3;
    }
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);

    // Built-in node material supporting WebGPU and WebGL2 backends identically
    this._blankTex = makeWhiteTexture();
    this._uHasMap = TSL.uniform(0);
    this._mapNode = TSL.texture(this._blankTex);
    const mat = this._own = new THREE.NodeMaterial();
    mat.setValues({
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: o.fog !== false,
      blending: o.blending === 'additive' ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    mat.userData.purpose = 'particles:trail';
    markEngineMade(mat);
    const vColor = TSL.varying(TSL.attribute('aColor', 'vec3'));
    const vAlpha = TSL.varying(TSL.attribute('aAlpha', 'float'));
    const texSample = TSL.select(this._uHasMap.greaterThan(0.5), this._mapNode.sample(TSL.uv()), TSL.vec4(1, 1, 1, 1));
    mat.colorNode = TSL.vec4(vColor.mul(texSample.rgb), vAlpha.mul(texSample.a));

    if (o.texture) this._loadTexture(o.texture);

    const mesh = this.mesh = engineOwned('particles', new THREE.Mesh(g, this._given ?? this._own));
    mesh.name = 'particles:trail';
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.renderOrder = 10;
    mesh.visible = false;
    drawOnly(mesh);
    sys.engine.scene.add(mesh);

    const self = this;
    this.handle = {
      get mesh() { return self.mesh; },
      get count() { return self.count; },
      get active() { return self._active; },
      set active(v) {
        self._active = !!v;
        if (!self._active) self._hasLastPos = false;
      },
      get material() { return self._given ?? self._own; },
      set material(m) {
        if (m != null) needMaterial('module-params', 'particles.addTrail(): material', m, " (null gives the engine's back)");
        self._given = m || null;
        self.mesh.material = m ?? self._own;
      },
      set(patch = {}) {
        self.set(patch);
        return self.handle;
      },
      clear() { self.clear(); },
      remove() { self.dispose(); },
    };
  }

  _useTexture(tex) {
    if (this._disposed) return;
    this._mapNode.value = tex;
    this._uHasMap.value = 1;
    this._own.needsUpdate = true;
  }

  _loadTexture(t) {
    if (t.isTexture) this._useTexture(t);
    else this.sys.engine.assets.useTexture(t, tex => this._useTexture(tex), { where: 'particles.addTrail()', instead: 'a solid ribbon shows instead' });
  }

  set(patch = {}) {
    const where = 'trail.set()';
    const o = readParams(where, TRAIL_SET_PARAMS, patch);
    if (o.active !== undefined) {
      this._active = o.active;
      if (!this._active) this._hasLastPos = false;
    }
    if (o.lifetime !== undefined) this.lifetime = o.lifetime;
    if (o.minDistance !== undefined) this.minDistance = o.minDistance;
    if (o.width !== undefined) this._widthCurve = readWidthCurve(where, o.width);
    if (o.color !== undefined) this._colorCurve = curve('color', o.color, where);
    if (o.opacity !== undefined) this._opacityCurve = curve('opacity', o.opacity, where);
  }

  _push(ax, ay, az, bx, by, bz) {
    if (this.count >= this.max) {
      this.head = (this.head + 1) % this.cap;
      this.count = this.max - 1;
    }
    const slot = (this.head + this.count) % this.cap;
    const s3 = slot * 3;
    this._age[slot] = 0;
    this._pA[s3] = ax; this._pA[s3 + 1] = ay; this._pA[s3 + 2] = az;
    if (this._blade) {
      this._pB[s3] = bx; this._pB[s3 + 1] = by; this._pB[s3 + 2] = bz;
    }
    this.count++;
  }

  _resize(max) {
    const n = Math.min(this.cap, Math.max(2, Math.round(max)));
    if (n === this.max) return;
    if (this.count > n) {
      const drop = this.count - n;
      this.head = (this.head + drop) % this.cap;
      this.count = n;
    }
    this.max = n;
  }

  clear() {
    this.head = 0;
    this.count = 0;
    this._hasLastPos = false;
    this.geometry.setDrawRange(0, 0);
    this.mesh.visible = false;
  }

  update(dt, cam, enabled) {
    if (this._disposed) return;

    if (dt > 0) {
      for (let k = 0; k < this.count; k++) {
        this._age[(this.head + k) % this.cap] += dt;
      }
      while (this.count > 0 && this._age[this.head] >= this.lifetime) {
        this.head = (this.head + 1) % this.cap;
        this.count--;
      }

      if (this._active) {
        this.object.updateWorldMatrix(true, false);
        const mw = this.object.matrixWorld;
        if (this._blade) {
          _curA.set(this._offsetA[0], this._offsetA[1], this._offsetA[2]).applyMatrix4(mw);
          _curB.set(this._offsetB[0], this._offsetB[1], this._offsetB[2]).applyMatrix4(mw);
        } else {
          _curA.set(this._offset[0], this._offset[1], this._offset[2]).applyMatrix4(mw);
        }

        if (!this._hasLastPos) {
          this._push(_curA.x, _curA.y, _curA.z, _curB.x, _curB.y, _curB.z);
          this._lastA.copy(_curA);
          if (this._blade) this._lastB.copy(_curB);
          this._hasLastPos = true;
        } else {
          let distSq = _curA.distanceToSquared(this._lastA);
          if (this._blade) distSq = Math.max(distSq, _curB.distanceToSquared(this._lastB));
          if (distSq >= this.minDistance * this.minDistance) {
            if (this.count === 0) {
              const lb = this._lastB;
              this._push(this._lastA.x, this._lastA.y, this._lastA.z, lb ? lb.x : 0, lb ? lb.y : 0, lb ? lb.z : 0);
            }
            this._push(_curA.x, _curA.y, _curA.z, _curB.x, _curB.y, _curB.z);
            this._lastA.copy(_curA);
            if (this._blade) this._lastB.copy(_curB);
          }
        }
      } else {
        this._hasLastPos = false;
      }
    }

    const n = this.count;
    if (n < 2) {
      this.geometry.setDrawRange(0, 0);
      this.mesh.visible = false;
      return;
    }

    const posArr = this._aPos.array;
    const uvArr = this._aUv.array;
    const colArr = this._aColor.array;
    const alphaArr = this._aAlpha.array;
    const invCount = 1 / (n - 1);
    const invLife = 1 / this.lifetime;

    if (!this._blade) {
      cam.getWorldPosition(_camPos);
      _camUp.set(0, 1, 0).applyQuaternion(cam.getWorldQuaternion(_camQ));
      _lastTan.set(0, 0, 1);
    }

    for (let i = 0; i < n; i++) {
      // i = 0 is the newest head point, i = n - 1 is the oldest tail point
      const slot = (this.head + n - 1 - i) % this.cap;
      const s3 = slot * 3;
      const t = Math.min(1, Math.max(0, this._age[slot] * invLife));
      const u = i * invCount;
      const alpha = sample1(this._opacityCurve, t);

      const v0 = i * 2;
      const v1 = v0 + 1;
      const p0 = v0 * 3;
      const p1 = v1 * 3;
      const uv0 = v0 * 2;

      uvArr[uv0] = u; uvArr[uv0 + 1] = 0;
      uvArr[uv0 + 2] = u; uvArr[uv0 + 3] = 1;
      alphaArr[v0] = alpha;
      alphaArr[v1] = alpha;
      sample3(this._colorCurve, t, colArr, p0);
      colArr[p1] = colArr[p0]; colArr[p1 + 1] = colArr[p0 + 1]; colArr[p1 + 2] = colArr[p0 + 2];

      if (this._blade) {
        posArr[p0] = this._pA[s3]; posArr[p0 + 1] = this._pA[s3 + 1]; posArr[p0 + 2] = this._pA[s3 + 2];
        posArr[p1] = this._pB[s3]; posArr[p1 + 1] = this._pB[s3 + 1]; posArr[p1 + 2] = this._pB[s3 + 2];
      } else {
        _pCur.set(this._pA[s3], this._pA[s3 + 1], this._pA[s3 + 2]);
        if (i === 0) {
          const nextSlot = (this.head + n - 2) % this.cap;
          _pNext.set(this._pA[nextSlot * 3], this._pA[nextSlot * 3 + 1], this._pA[nextSlot * 3 + 2]);
          _tan.subVectors(_pCur, _pNext);
        } else if (i === n - 1) {
          const prevSlot = (this.head + 1) % this.cap;
          _pPrev.set(this._pA[prevSlot * 3], this._pA[prevSlot * 3 + 1], this._pA[prevSlot * 3 + 2]);
          _tan.subVectors(_pPrev, _pCur);
        } else {
          const prevSlot = (this.head + n - i) % this.cap;
          const nextSlot = (this.head + n - 2 - i) % this.cap;
          _pPrev.set(this._pA[prevSlot * 3], this._pA[prevSlot * 3 + 1], this._pA[prevSlot * 3 + 2]);
          _pNext.set(this._pA[nextSlot * 3], this._pA[nextSlot * 3 + 1], this._pA[nextSlot * 3 + 2]);
          _tan.subVectors(_pPrev, _pNext);
        }
        if (_tan.lengthSq() < 1e-12) _tan.copy(_lastTan);
        else _lastTan.copy(_tan);

        _view.subVectors(_camPos, _pCur);
        _side.crossVectors(_view, _tan);
        if (_side.lengthSq() < 1e-12) _side.crossVectors(_camUp, _tan);
        if (_side.lengthSq() < 1e-12) _side.set(1, 0, 0);
        _side.normalize();

        const hw = 0.5 * sample1(this._widthCurve, t);
        posArr[p0] = _pCur.x - _side.x * hw;
        posArr[p0 + 1] = _pCur.y - _side.y * hw;
        posArr[p0 + 2] = _pCur.z - _side.z * hw;
        posArr[p1] = _pCur.x + _side.x * hw;
        posArr[p1 + 1] = _pCur.y + _side.y * hw;
        posArr[p1 + 2] = _pCur.z + _side.z * hw;
      }
    }

    const usedVerts = n * 2;
    for (const a of this._attrs) {
      a.clearUpdateRanges();
      a.addUpdateRange(0, usedVerts * a.itemSize);
      a.needsUpdate = true;
    }
    this.geometry.setDrawRange(0, (n - 1) * 6);
    this.mesh.visible = !!enabled;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    this.sys.trails.delete(this);
    releaseTransient(this.sys.engine, this.handle);
    // Detach any custom game material before disposing engine-owned resources
    this.mesh.material = this._own;
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this._own.dispose();
    this._blankTex.dispose();
  }
}
