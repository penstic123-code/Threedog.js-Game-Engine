// Conforming surface decals: bullet holes, footprints, bloodstains, scorch marks, wall graffiti and ground rings -> engine.decals.
// Clips against target meshes (DecalGeometry) or conforms to engine.surface(x, z) on procedural ground, with a ring-buffer cap and fade-out.
// Works identically on WebGLRenderer and WebGPURenderer; neutral gray until the game supplies a color, texture or material.
import * as THREE from 'three';
import { DecalGeometry } from 'three/addons/geometries/DecalGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { neutralMaterial } from '../../render/neutral.js';
import { placeholderTexture } from '../../render/effects.js';
import { cloneMaterial } from '../../render/patches.js';
import { engineOwned } from '../../core/scene/things.js';
import { vec3 } from '../../core/base/math.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';

/** @import { ModuleDef } from '../../types/core' */
/** @import { DecalsOptions, DecalKindOptions, DecalAddOptions, DecalHandle } from '../../types/gameplay' */

const KIND_KEYS = ['size', 'depth', 'map', 'normalMap', 'color', 'opacity', 'lifetime', 'fade', 'max', 'material', 'attach', 'segments', 'offset'];
const KIND_SCHEMA = keysSchema(KIND_KEYS, {}, {
  depth: { type: 'number', min: 0.01, optional: true, desc: 'projection box depth in meters' },
  opacity: { type: 'number', min: 0, max: 1, optional: true, desc: 'starting opacity 0..1' },
  lifetime: { type: 'number', min: 0, optional: true, desc: 'seconds before removal (Infinity = permanent)' },
  fade: { type: 'number', min: 0, optional: true, desc: 'seconds at the end of lifetime over which opacity fades to 0' },
  max: { type: 'int', min: 1, optional: true, desc: 'pool cap for this kind' },
  segments: { type: 'int', min: 1, max: 32, optional: true, desc: 'grid subdivisions when conforming to terrain height' },
  offset: { type: 'number', min: 0, optional: true, desc: 'surface lift in meters on ground grids' },
});
const ADD_SCHEMA = keysSchema([...KIND_KEYS, 'kind', 'target', 'normal', 'roll'], {}, {
  kind: { type: 'string', optional: true, desc: 'defined decal kind name' },
  roll: { type: 'number', optional: true, desc: 'rotation around the surface normal in radians' },
});
const MODULE_SCHEMA = {
  max: { type: 'int', min: 1, optional: true, desc: 'global live decal cap (default 128, 64 on low tier)' },
  effects: { type: 'object', optional: true, desc: 'named decal kinds defined at install' },
  default: { type: 'object', optional: true, desc: 'base options every decal inherits' },
};
const PATCH_SCHEMA = keysSchema(['color', 'opacity', 'lifetime', 'fade', 'visible']);

const DEFAULT_MAX = 128;
const UP = new THREE.Vector3(0, 1, 0);
const _pos = new THREE.Vector3(), _nrm = new THREE.Vector3(), _rayOrig = new THREE.Vector3(), _rayDir = new THREE.Vector3();
const _look = new THREE.Matrix4(), _inv = new THREE.Matrix4(), _euler = new THREE.Euler(), _size3 = new THREE.Vector3();
const _box = new THREE.Box3(), _meshBox = new THREE.Box3(), _q1 = new THREE.Quaternion(), _q2 = new THREE.Quaternion();

function sizeVec(size, depth) {
  if (Array.isArray(size)) return _size3.set(size[0] ?? 1, size[1] ?? size[0] ?? 1, size[2] ?? depth);
  if (size && typeof size === 'object') return _size3.set(size.x ?? 1, size.y ?? size.x ?? 1, size.z ?? depth);
  const s = typeof size === 'number' && size > 0 ? size : 1;
  return _size3.set(s, s, depth);
}

function orientFor(pos, normal, roll = 0) {
  _look.lookAt(pos, _rayOrig.copy(pos).add(normal), Math.abs(normal.y) > 0.99 ? _rayDir.set(0, 0, 1) : UP);
  _euler.setFromRotationMatrix(_look);
  if (roll) {
    _q1.setFromRotationMatrix(_look);
    _q2.setFromAxisAngle(normal, roll);
    _q1.premultiply(_q2);
    _euler.setFromQuaternion(_q1);
  }
  return _euler;
}

/** Collect visible meshes under root whose world bounding box intersects box */
function collectMeshes(root, box, out) {
  root.updateWorldMatrix(true, true);
  root.traverseVisible(o => {
    if (!o.isMesh || !o.geometry?.attributes?.position || o.isInstancedMesh || o.isSkinnedMesh) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    if (o.geometry.boundingBox) {
      _meshBox.copy(o.geometry.boundingBox).applyMatrix4(o.matrixWorld);
      if (!box.intersectsBox(_meshBox)) return;
    }
    out.push(o);
  });
}

/** Build a ground-conforming grid in world space around pos when projecting onto heightfield terrain */
function buildGroundGrid(engine, pos, sx, sy, roll, segs, lift) {
  const cols = segs, rows = segs, vx = cols + 1, vz = rows + 1;
  const positions = new Float32Array(vx * vz * 3);
  const normals = new Float32Array(vx * vz * 3);
  const uvs = new Float32Array(vx * vz * 2);
  const indices = [];
  const cos = Math.cos(roll), sin = Math.sin(roll), eps = Math.max(0.15, Math.min(sx, sy) / segs);
  for (let j = 0; j <= rows; j++) {
    const v = j / rows, lz = (v - 0.5) * sy;
    for (let i = 0; i <= cols; i++) {
      const u = i / cols, lx = (u - 0.5) * sx;
      const wx = pos.x + lx * cos - lz * sin, wz = pos.z + lx * sin + lz * cos;
      const wy = engine.surface(wx, wz, pos.y);
      const h = Number.isFinite(wy) ? wy : pos.y;
      const hx = engine.surface(wx + eps, wz, pos.y), hz = engine.surface(wx, wz + eps, pos.y);
      const dx = Number.isFinite(hx) ? (hx - h) / eps : 0, dz = Number.isFinite(hz) ? (hz - h) / eps : 0;
      const len = Math.hypot(dx, 1, dz) || 1, nx = -dx / len, ny = 1 / len, nz = -dz / len;
      const k = j * vx + i;
      positions[k * 3] = wx - pos.x + nx * lift;
      positions[k * 3 + 1] = h - pos.y + ny * lift;
      positions[k * 3 + 2] = wz - pos.z + nz * lift;
      normals[k * 3] = nx; normals[k * 3 + 1] = ny; normals[k * 3 + 2] = nz;
      uvs[k * 2] = u; uvs[k * 2 + 1] = 1 - v;
    }
  }
  for (let j = 0; j < rows; j++) for (let i = 0; i < cols; i++) {
    const a = j * vx + i, b = a + 1, c = a + vx, d = c + 1;
    indices.push(a, c, b, b, c, d);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  return geo;
}

/** engine.decals */
export class Decals {
  /** @internal */
  constructor(engine, opts = {}) {
    /** @internal */ this.engine = engine;
    /** @internal */ this._maxGiven = opts.max ?? null;
    /** @internal */ this._fallback = opts.default ?? {};
    /** @internal */ this._kinds = new Map();
    /** @internal */ this._live = [];
    /** @internal */ this._textures = new Map();
    /** @internal */ this._own = neutralMaterial('decal', { transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4 });
    /** @internal */ this._material = this._own;
    if (opts.default) readParams('decals({ default })', KIND_SCHEMA, opts.default);
    if (opts.effects) for (const [k, v] of Object.entries(opts.effects)) this.define(k, v);
  }

  /**
   * Default base material cloned for decals that pass no `material` of their own (a neutral MeshLambertMaterial with polygonOffset until swapped).
   * @type {import('../../types/common').Material}
   */
  get material() { return this._material; }
  set material(m) {
    if (!m || !m.isMaterial) throw codedError('decal-option', 'engine.decals.material must be a three.js Material');
    this._material = m;
  }

  /** @internal */
  _cap() { return this._maxGiven ?? (this.engine.tier === 'low' ? DEFAULT_MAX >> 1 : DEFAULT_MAX); }

  /** @internal */
  _loadTex(name, color) {
    const key = `${color ? 'c' : 'n'}:${name}`;
    let t = this._textures.get(key);
    if (t) return t;
    t = placeholderTexture(color ? 'white' : 'normal');
    if (color) t.colorSpace = THREE.SRGBColorSpace;
    this._textures.set(key, t);
    this.engine.assets.useTexture(name, a => {
      if (this._textures.get(key) !== t) return;
      t.source = a.source;
      if (color) t.colorSpace = THREE.SRGBColorSpace;
      t.needsUpdate = true;
    }, { where: 'decal texture', instead: 'the placeholder stays', opts: { color } });
    return t;
  }

  /** @internal */
  _makeMat(spec) {
    const src = spec.material ?? this._material;
    const mat = cloneMaterial(src);
    mat.transparent = true;
    if (spec.material == null) {
      mat.depthWrite = false;
      mat.polygonOffset = true; mat.polygonOffsetFactor = -4; mat.polygonOffsetUnits = -4;
    }
    if (spec.opacity != null) mat.opacity = spec.opacity;
    if (spec.color != null && mat.color) mat.color.set(spec.color);
    if (spec.map && 'map' in mat) mat.map = typeof spec.map === 'string' ? this._loadTex(spec.map, true) : spec.map;
    if (spec.normalMap && 'normalMap' in mat) mat.normalMap = typeof spec.normalMap === 'string' ? this._loadTex(spec.normalMap, false) : spec.normalMap;
    return { mat, owned: true };
  }

  /**
   * Define a named decal kind (bulletHole, footprint, ring...). Calling again with the same name updates future decals of that kind.
   * @example engine.decals.define('scorch', { size: 1.4, opacity: 0.85, lifetime: 12, fade: 3, max: 32 });
   * @param {string} name
   * @param {DecalKindOptions} [opts]
   * @returns {DecalKindOptions}
   */
  define(name, opts = {}) {
    if (typeof name !== 'string' || !name) throw codedError('decal-option', `engine.decals.define(name, opts): name must be a non-empty string, got ${JSON.stringify(name)}`);
    readParams(`decals.define('${name}')`, KIND_SCHEMA, opts);
    const merged = { ...this._fallback, ...opts };
    this._kinds.set(name, merged);
    return merged;
  }

  /**
   * Project a decal onto a mesh or the ground. `at` may be a raycast hit (`engine.pick` / `engine.raycast` result: `{ point, normal, face, object }`)
   * or any position (`[x, y, z]`, `Vector3`, `Object3D`). Returns a handle `{ object, kind, set(patch), remove() }`.
   * @example const hit = engine.pick(0, 0); if (hit) engine.decals.add(hit, { kind: 'scorch' });
   * @example const ring = engine.decals.add([10, 0, -4], { size: 4, color: 0xcccccc, lifetime: 1.5 });
   * @param {any} at
   * @param {DecalAddOptions} [opts]
   * @returns {DecalHandle}
   */
  add(at, opts = {}) {
    if (!at) throw codedError('decal-option', 'engine.decals.add(at, opts): at must be a position or raycast hit');
    readParams('decals.add()', ADD_SCHEMA, opts);
    const kindName = opts.kind ?? null;
    if (kindName && !this._kinds.has(kindName)) throw codedError('decal-option', `engine.decals.add(): unknown kind '${kindName}'; define it with engine.decals.define('${kindName}', ...) first`);
    const spec = { ...this._fallback, ...(kindName ? this._kinds.get(kindName) : null), ...opts };
    const isHit = at && typeof at === 'object' && at.point?.isVector3;
    let target = spec.target ?? (isHit ? at.object : null);
    if (isHit) {
      _pos.copy(at.point);
      const rawN = spec.normal ? vec3(spec.normal, _nrm) : (at.normal ?? at.face?.normal);
      if (rawN) {
        _nrm.copy(rawN);
        if (!spec.normal && at.face?.normal === rawN && at.object?.matrixWorld) _nrm.transformDirection(at.object.matrixWorld);
      } else _nrm.copy(UP);
    } else {
      vec3(at, _pos);
      if (spec.normal) vec3(spec.normal, _nrm); else _nrm.copy(UP);
    }
    if (_nrm.lengthSq() < 1e-8) _nrm.copy(UP); else _nrm.normalize();

    const depth = spec.depth ?? 0.6;
    const sv = sizeVec(spec.size, depth).clone();
    const roll = spec.roll ?? 0;

    // Auto-probe static meshes along -normal when no target was passed
    if (!target) {
      _rayOrig.copy(_pos).addScaledVector(_nrm, depth * 0.5);
      _rayDir.copy(_nrm).negate();
      const hit = this.engine.raycast(_rayOrig, _rayDir, { maxDistance: depth * 1.5 });
      if (hit?.object?.isMesh) {
        target = hit.object;
        _pos.copy(hit.point);
        if (!spec.normal && hit.face?.normal) _nrm.copy(hit.face.normal).transformDirection(target.matrixWorld).normalize();
      }
    }

    let geo = null, parent = this.engine.scene, placeAtPos = false;
    if (target) {
      const half = Math.max(sv.x, sv.y, sv.z) * 0.75;
      _box.min.set(_pos.x - half, _pos.y - half, _pos.z - half);
      _box.max.set(_pos.x + half, _pos.y + half, _pos.z + half);
      const meshes = [];
      collectMeshes(target, _box, meshes);
      if (meshes.length) {
        const orient = orientFor(_pos, _nrm, roll);
        const parts = [];
        for (const m of meshes) {
          const g = new DecalGeometry(m, _pos, orient, sv);
          if (g.attributes.position?.count > 0) parts.push(g); else g.dispose();
        }
        if (parts.length === 1) geo = parts[0];
        else if (parts.length > 1) { geo = mergeGeometries(parts, false); for (const p of parts) p.dispose(); }
        if (geo && !target.isScene && (spec.attach ?? !(target.isMesh && this.engine.rays?.statics?.has?.(target)))) {
          target.updateWorldMatrix(true, false);
          _inv.copy(target.matrixWorld).invert();
          geo.applyMatrix4(_inv);
          parent = target;
        }
      }
    }
    if (!geo) {
      if (spec.target) {
        const noop = { get object() { return null; }, get kind() { return kindName; }, set() { return noop; }, remove() {} };
        return noop;
      }
      const gy = this.engine.surface(_pos.x, _pos.z, _pos.y);
      if (Number.isFinite(gy) && !isHit) _pos.y = gy;
      const segs = spec.segments ?? Math.max(2, Math.min(12, Math.ceil(Math.max(sv.x, sv.y) / 1.5)));
      geo = buildGroundGrid(this.engine, _pos, sv.x, sv.y, roll, segs, spec.offset ?? 0.015);
      placeAtPos = true;
    }

    // Enforce per-kind and global pool caps before adding
    if (kindName && spec.max) {
      while (this.count(kindName) >= spec.max) { const old = this._live.find(e => e.kind === kindName); if (!old) break; old.remove(); }
    }
    const cap = this._cap();
    while (this._live.length >= cap) this._live[0].remove();

    const { mat, owned } = this._makeMat(spec);
    const mesh = engineOwned('decals', new THREE.Mesh(geo, mat));
    mesh.name = kindName ? `decal:${kindName}` : 'decal';
    mesh.renderOrder = 2;
    mesh.receiveShadow = true;
    if (placeAtPos) mesh.position.copy(_pos);
    parent.add(mesh);

    const entry = {
      kind: kindName, object: mesh, mat, owned, age: 0,
      baseOpacity: mat.opacity ?? 1,
      lifetime: spec.lifetime ?? Infinity,
      fade: spec.fade ?? 0.6,
      dead: false,
      set: (patch = {}) => {
        readParams('decal.set()', PATCH_SCHEMA, patch);
        if (patch.color !== undefined && mat.color) mat.color.set(patch.color);
        if (patch.opacity !== undefined) { entry.baseOpacity = patch.opacity; mat.opacity = patch.opacity; }
        if (patch.lifetime !== undefined) entry.lifetime = patch.lifetime;
        if (patch.fade !== undefined) entry.fade = patch.fade;
        if (patch.visible !== undefined) mesh.visible = !!patch.visible;
        return handle;
      },
      remove: () => {
        if (entry.dead) return;
        entry.dead = true;
        const idx = this._live.indexOf(entry);
        if (idx >= 0) this._live.splice(idx, 1);
        mesh.removeFromParent();
        geo.dispose();
        if (owned) mat.dispose();
      },
    };
    const handle = { get object() { return mesh; }, get kind() { return kindName; }, set: entry.set, remove: entry.remove };
    this._live.push(entry);
    return handle;
  }

  /**
   * Remove live decals of `kind`, or every live decal when `kind` is omitted. Definitions stay.
   * @param {string} [kind]
   * @returns {void}
   */
  remove(kind) {
    const copy = this._live.slice();
    for (const e of copy) if (kind == null || e.kind === kind) e.remove();
  }

  /**
   * Live decal count (for one kind, or all when omitted)
   * @param {string} [kind]
   * @returns {number}
   */
  count(kind) {
    if (kind == null) return this._live.length;
    let n = 0;
    for (let i = 0; i < this._live.length; i++) if (this._live[i].kind === kind) n++;
    return n;
  }

  /** @internal */
  _tierChanged() {
    const cap = this._cap();
    while (this._live.length > cap) this._live[0].remove();
  }

  /** @internal */
  update(dt) {
    if (this.engine.frozen || dt <= 0) return;
    const scale = this.engine.time?.scale?.('world');
    const step = scale !== undefined ? dt * scale : (this.engine.time?.dt?.('world') ?? dt);
    if (step <= 0) return;
    for (let i = this._live.length - 1; i >= 0; i--) {
      const e = this._live[i];
      if (!Number.isFinite(e.lifetime)) continue;
      e.age += step;
      if (e.age >= e.lifetime) { e.remove(); continue; }
      const rem = e.lifetime - e.age;
      if (e.fade > 0 && rem < e.fade) e.mat.opacity = e.baseOpacity * Math.max(0, rem / e.fade);
    }
  }

  /** @internal */
  dispose() {
    this.remove();
    this._own.dispose();
    for (const t of this._textures.values()) t.dispose();
    this._textures.clear();
    this._kinds.clear();
  }
}

/**
 * Surface decals (bullet holes, footprints, ground rings, stains) -> engine.decals
 * @param {DecalsOptions} [opts]
 * @returns {ModuleDef<Decals>}
 */
export function decals(opts = {}) {
  readParams('decals', MODULE_SCHEMA, opts);
  let d = null;
  return {
    name: 'decals', skipKind: 'none', type: 'picture', label: 'Decals', params: MODULE_SCHEMA, options: opts,
    install(e, ctx) {
      e.i18n.add({ 'zh-CN': { 'module.decals': '贴花' }, en: { 'module.decals': 'decals' } });
      d = new Decals(e, opts);
      ctx.track(e.events.on('tier:change', () => d._tierChanged()));
      ctx.track(e.events.on('state:replaced', () => d.remove()));
      return d;
    },
    frame(dt) { d.update(dt); },
    dispose() { d.dispose(); },
    counts: () => ({ active: d.count(), kinds: d._kinds.size }),
    describe() {
      const byKind = {};
      for (const e of d._live) { const k = e.kind ?? 'unnamed'; byKind[k] = (byKind[k] ?? 0) + 1; }
      return { active: d.count(), cap: d._cap(), kinds: [...d._kinds.keys()], byKind };
    },
  };
}

export const handRolled = 'none: a single plane or DecalGeometry of its own is plain three.js';
