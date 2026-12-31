// hlod's second job: far versions of the member table (engine.stream.standIns) drawn as one merged proxy per cell. The first job (index.js) swaps level geometry
// a game loaded; this one draws what the engine itself placed (world props, stream entries written with standIn) and so never had a node to swap.
// What it does, once per hlod pass (SWITCH_PERIOD, index.js):
//   merge    a table cell inside the view range ('view') whose members changed since its last merge gets an engine.jobs merge: each non-absent member's far parts
//            (assets.farParts at the member's near: the level the one level table picks there) × its matrix, grouped by material and merged with mergeCommon.
//            The new proxies replace the old ones only when done, so a cell is never empty while it re-merges. Parts mergeCommon cannot take as they are (an array of
//            materials, vertices a material moves, a mirrored matrix) stay their own mesh at their own matrix, sharing the level's geometry.
//   release  a cell past 1.25 R of every full source ('out'), or one the table lost, frees its geometry in a release job.
//   show     a cell is far when it looks at least `near` away from the render camera (a resting camera needs NEAR_HYSTERESIS to flip it back), or when a member of
//            it is still pending (should stand there, is not built: a lens zoomed in, a fresh teleport); the cell then draws its proxy and holds the built members
//            away (holdFar on every mesh of the built object: batching reads that hold, render/occlusion.js isHeldFar). Not before the cell has a proxy.
// A member the game hid (show false, another zone) is absent: it is left out of the merge, so the proxy does not draw what the player cannot have (the old
// "a hidden building keeps its cell near" rule, which fought the merge, is this one rule). Proxies are never ray targets: world's ray provider answers for records.
import * as THREE from 'three/webgpu';
import { fixedParts, sharedDraw } from '../../render/staticGeometry.js';
import { mergeCommon, cloneTransformedGeometry } from '../../render/mergeCommon.js';
import { listOf, movesVertices } from '../../render/materialClone.js';
import { holdFar, releaseFar, noRaycast } from '../../render/occlusion.js';
import { viewDistance } from '../../core/assets/assetLod.js';
import { NEAR_HYSTERESIS } from '../../core/stream/standInTable.js';
import { reportError } from '../../core/base/errors.js';

/** Parts merged between two yields of a merge job: a step is a few hundred parts' worth of matrix work, well under the slice engine.jobs gives a frame */
const PARTS_PER_STEP = 200;
const _m = new THREE.Matrix4(), _s = new THREE.Vector3();
const bytesOf = g => Object.values(g.attributes).reduce((n, a) => n + a.array.byteLength, 0) + (g.index?.array.byteLength ?? 0);
const trianglesOf = g => (g.index?.count ?? g.attributes.position.count) / 3;

// A world-space bake loses the source transform and per-object material hooks.
/** @internal */
export function bakeableMaterial(mat) {
  if (Array.isArray(mat) || !sharedDraw(mat) || mat.displacementMap || movesVertices(mat)) return false;
  // A patch can move vertices even if it never requested a depth twin.
  const patches = listOf(mat);
  if (patches) for (const p of patches) if (p.tsl?.position || p.tsl?.shadowPosition || p.tsl?.clipPosition) return false;
  return true;
}

/** @internal */
export class StandInCells {
  /** @param {any} e the engine */
  constructor(e) {
    this.e = e;
    this.cells = new Map();   // table cell key → { key, version, job, proxy: Mesh[], owned: Set<Mesh> (merged: geometry ours to dispose), covered, center, near, far, watch, held: Set<Object3D>, bytes, triangles }
    this.leases = new Map();  // 'name|scale|near' → { result, failed }: farParts of each model asked once, given back with the module
    this.group = null;
    this.claim = e.stream.standIns.claim('hlod');
    this.released = 0;        // cells freed so far (describe)
    this.mergeCalls = 0;      // mergeCommon calls so far: a far version someone else merged and cached costs none (describe)
  }

  /** One pass: merge what changed, free what left, decide near / far. scale: the render camera's lens factor, once per pass for every cell */
  pass(scale) {
    const T = this.e.stream.standIns;
    for (const [key, c] of T.cells) {
      if (c.state === 'out') continue;
      let s = this.cells.get(key);
      if (!s) this.cells.set(key, s = { key, version: -1, job: false, proxy: [], owned: new Set(), covered: [], get count() { return this.covered.length; }, center: new THREE.Vector3(), near: T.near, far: false, watch: null, held: new Set(), fixed: new Map(), bytes: 0, triangles: 0, freeing: false });
      if (s.version !== c.version && !s.job) this.merge(s, c);
    }
    for (const [key, s] of this.cells) {
      const c = T.cells.get(key);
      if (!c || c.state === 'out') { if (!s.freeing) this.free(s); continue; }
      this.show(s, c, scale);
    }
  }

  /** Far or near, and what that does to the proxy and the built members of one cell (see the header) */
  show(s, c, scale) {
    if (!s.proxy.length) return;
    let pending = false;
    for (const m of s.covered) if (m.cell === c && m.resident() === 'pending') { pending = true; break; }
    const far = pending || viewDistance(this.e.camera, s.center, scale) >= (s.far ? s.near * (1 - NEAR_HYSTERESIS) : s.near);
    if (far !== s.far) {
      s.far = far;
      s.watch?.remove();   // occlusion watches what is on screen: the old watch goes first, so what it hid shows
      for (const p of s.proxy) p.visible = far;
      s.watch = far ? this.e.gfx.occlusion.watch(s.proxy) : null;
    }
    this.hold(s, far ? c : null);
  }
  /** Hold only built members represented by the installed proxy (null: let all go). Every pass: an object built meanwhile is held too, one that went is let go */
  hold(s, c) {
    // A generated static tree cannot gain or lose a part without invalidating fixedParts.
    // Hold each such tree once, not a fresh Set of thousands of meshes on every pass.
    const seen = new Set(), fixed = new Map();
    if (c) for (const m of s.covered) {
      if (m.cell !== c || m.resident() !== 'built') continue;
      const root = m.object?.(), parts = root && fixedParts(root);
      if (parts) {
        fixed.set(root, parts);
        continue;
      }
      root?.traverse(o => { seen.add(o); if (!s.held.has(o)) { s.held.add(o); holdFar(o, s.held); } });
    }
    for (const [root, parts] of s.fixed) if (fixed.get(root) !== parts) for (const part of parts) releaseFar(part, s);
    for (const [root, parts] of fixed) if (s.fixed.get(root) !== parts) for (const part of parts) holdFar(part, s);
    s.fixed = fixed;
    for (const o of s.held) if (!seen.has(o)) { s.held.delete(o); releaseFar(o, s.held); }
  }

  /** The far parts of a model at `near`, once per (model, scale, near); null while the answer is on its way (the cell is asked again at the next pass) */
  lease(name, scale, near) {
    const key = `${name}|${scale.toFixed(3)}|${near}`;
    let l = this.leases.get(key);
    if (!l) {
      this.leases.set(key, l = { result: null, failed: false });
      this.e.assets.farParts(name, near, scale).then(r => { if (this.leases) l.result = r; else r.release(); }, err => { l.failed = true; reportError(this.e, err, `far version of model '${name}' (hlod)`, { soft: true }); });
    }
    return l;
  }

  /** Queue the merge of one cell; its far parts must all have arrived, else the pass that finds them does it */
  merge(s, c) {
    const T = this.e.stream.standIns, version = c.version, members = [...c.members].filter(m => m.resident() !== 'absent'), jobs = [];
    for (const m of members) {
      if (typeof m.model !== 'string') continue;   // a member that brings its own geometry + material is not a model: left to its owner (a `made` member is taken as it is, below)
      _m.copy(T.placeOf(m)); _s.setFromMatrixScale(_m);
      const l = this.lease(m.model, Math.max(Math.abs(_s.x), Math.abs(_s.y), Math.abs(_s.z)), T.nearOf(m));
      if (!l.failed && !l.result) return;   // not yet: the next pass asks again
      if (l.result?.parts.length) jobs.push({ m, far: l.result });
    }
    s.job = true;
    const self = this;
    this.e.jobs.add(function* mergeFarVersions() {
      const byMat = new Map(), loose = [], center = new THREE.Vector3(), made = [];
      const covered = [];
      let n = 0, near = Infinity;
      for (const m of members) {   // stand-ins an owner merged already (gen's): their meshes come as they are, so a start that finds them in the cache merges nothing here
        if (typeof m.made !== 'function') continue;
        const meshes = m.made();
        if (!meshes.length) continue;
        center.add(_s.setFromMatrixPosition(T.placeOf(m))); near = Math.min(near, T.nearOf(m)); covered.push(m);
        for (const p of meshes) made.push({ p, owned: true });
        yield;
      }
      for (const { m, far } of jobs) {
        const at = T.placeOf(m);
        center.add(_s.setFromMatrixPosition(at)); near = Math.min(near, T.nearOf(m)); covered.push(m);
        for (const part of far.parts) {
          const world = new THREE.Matrix4().multiplyMatrices(at, part.matrix), mat = part.material;
          if (!bakeableMaterial(mat) || world.determinant() < 0) loose.push({ geometry: part.geometry, material: mat, matrix: world });
          else (byMat.get(mat) ?? byMat.set(mat, []).get(mat)).push(cloneTransformedGeometry(part.geometry, world));
          if (++n % PARTS_PER_STEP === 0) yield;
        }
      }
      for (const [mat, geos] of byMat) { const p = new THREE.Mesh(mergeCommon(geos), mat); self.mergeCalls++; made.push({ p, owned: true }); }
      for (const l of loose) { const p = new THREE.Mesh(l.geometry, l.material); p.matrixAutoUpdate = false; p.matrix.copy(l.matrix); made.push({ p, owned: false }); }
      self.swap(s, version, made, covered, covered.length ? center.divideScalar(covered.length) : null, near);
    }).catch(err => { s.job = false; reportError(self.e, err, 'hlod far version merge', { soft: true }); });
  }

  /** The merge is done: the new proxies replace the old ones in one go (unless the cell was freed meanwhile) */
  swap(s, version, made, covered, center, near) {
    s.job = false;
    const drop = () => { for (const { p, owned } of made) if (owned) p.geometry.dispose(); };
    if (s.freeing || this.cells.get(s.key) !== s) return drop();
    if (!this.group) {
      this.group = new THREE.Group(); this.group.name = 'hlod-standins'; this.group.userData.budgetTag = 'hlod'; this.group.matrixAutoUpdate = false;
      this.e.add(this.group, { owner: 'engine:hlod' });
    }
    s.watch?.remove(); s.watch = null;
    this.dispose1(s);
    for (const { p, owned } of made) {
      p.name = 'hlod_stand_' + s.key; p.castShadow = false; p.receiveShadow = true; p.visible = s.far; p.raycast = noRaycast;
      p.userData.batch = false;   // a proxy is drawn as it is: batching has nothing to count in it
      if (owned) s.owned.add(p);
      this.group.add(p); s.proxy.push(p);
    }
    s.version = version; s.covered = covered; if (center) s.center.copy(center); if (near < Infinity) s.near = near;
    s.bytes = 0; s.triangles = 0;
    for (const p of s.proxy) { s.bytes += bytesOf(p.geometry); s.triangles += trianglesOf(p.geometry); }
    if (s.far) {
      s.far = s.proxy.length > 0;
      if (s.far) s.watch = this.e.gfx.occlusion.watch(s.proxy);
      this.hold(s, s.far ? this.e.stream.standIns.cells.get(s.key) : null);
    }
  }
  /** Take the proxies of a cell out of the scene; the geometry the merge made goes, the level geometry others share stays */
  dispose1(s) {
    for (const p of s.proxy) { p.removeFromParent(); if (s.owned.has(p)) p.geometry.dispose(); }
    s.proxy.length = 0; s.owned.clear();
  }
  /** A cell left the view range (or the table): its geometry is freed in a release job, unless it came back by then */
  free(s) {
    s.freeing = true;
    this.e.jobs.add(() => {
      const c = this.e.stream.standIns.cells.get(s.key);
      if (c && c.state !== 'out') { s.freeing = false; return; }
      s.watch?.remove(); s.watch = null;
      this.hold(s, null);
      this.dispose1(s);
      this.cells.delete(s.key); this.released++;
    }, { release: true }).catch(err => { s.freeing = false; reportError(this.e, err, 'hlod far version release', { soft: true }); });
  }

  /** Counts for describe() */
  stats() {
    let merged = 0, merging = 0, far = 0, bytes = 0, triangles = 0;
    for (const s of this.cells.values()) { if (s.proxy.length) merged++; if (s.job) merging++; if (s.far) far++; bytes += s.bytes; triangles += s.triangles; }
    return { cells: this.cells.size, merged, merging, far, released: this.released, mergeCalls: this.mergeCalls, bytes, triangles };
  }

  /** The module goes: every proxy, hold and lease, and the claim */
  dispose() {
    for (const s of this.cells.values()) { s.watch?.remove(); this.hold(s, null); this.dispose1(s); }
    this.cells.clear();
    for (const l of this.leases.values()) l.result?.release();
    this.leases = null;
    this.group?.removeFromParent(); this.group = null;
    this.claim.release();
  }
}
