import { isProxy } from 'node:util/types';
import { InstancedMesh, Mesh, MeshBasicMaterial, MeshStandardMaterial, Matrix4 } from 'three/webgpu';
import { velocity } from 'three/tsl';
import { advanceVelocity, ordinaryOutputs } from './motion.js';
import { hasDirectAttributes, hasInstanceInputs, perObjectDraw, sharedDraw } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { minimumRun as MIN } from './optimizationPolicy.js';

// Native only, after projection and sorting. The scene, layers, culling,
// callbacks and ray queries always refer to the author's original meshes.
const meshTest = Mesh.prototype.intersectsFrustum;
const determinant = Matrix4.prototype.determinantAffine;

// The run builder and the ordered-packet lookahead must agree. With
// identical geometry, alternating incompatible materials can otherwise
// veto both optimizations at once.
function compatible(a, b, tints) {
  if (b.geometry !== a.geometry || b.clippingContext !== a.clippingContext ||
      b.group !== null || b.object.receiveShadow !== a.object.receiveShadow) return false;
  const m = a.material, other = b.material;
  return m === other || (tints && m.constructor === other.constructor && m.roughness === other.roughness &&
    m.metalness === other.metalness && m.opacity === other.opacity && !m.map && !other.map);
}

function single(o) {
  return o.constructor === Mesh && o.count === 1 && o.renderOrder === 0;
}

// A failed take hints at a live field to check, never at a range
// of future decisions. Read only data properties: a later hook can clear
// the veto, replace the parent or install an accessor before the next run.
const own = (o, key) => o && !isProxy(o) ? Object.getOwnPropertyDescriptor(o, key)?.value : undefined;
function vetoed(item, scan) {
  if (scan.materialField && own(item.material, scan.materialField)) return true;
  if (!scan.flag) return false;
  const owner = scan.onParent ? own(item.object, 'parent') : item.object;
  return own(own(owner, 'userData'), scan.flag) === false;
}

// A cached sequence can start only after take() had its chance. Stop the
// sequence before a later item which could start a compatible instance run.
export function runCandidate(list, i, scan) {
  if (!scan || i < scan.skipTo) return false;
  const item = list[i], last = list[i + MIN - 1];
  const tints = i >= scan.singleTo;
  return !!last && item.group === null && single(item.object) &&
    compatible(item, last, tints) && compatible(item, list[i + 1], tints) &&
    single(last.object) && single(list[i + 1].object) && !vetoed(item, scan);
}

export function runMemberEligible(o, evidence, scan) {
  if (!single(o) || perObjectDraw(o, false) || o.layers.mask !== 1 || o.morphTargetInfluences) return false;
  for (let p = o; p; p = p.parent) {
    const batch = p.userData?.batch === false;
    if (batch || p.userData?.static === false) {
      if (scan && (p === o || p === o.parent)) {
        scan.flag = batch ? 'batch' : 'static';
        scan.onParent = p !== o;
      }
      evidence?.skip(batch ? 'runs.batchDisabled' : 'runs.dynamic', p);
      return false;
    }
    if (p.isBundleGroup) return false;
  }
  // Three's instance normal transform assumes orthogonal columns. A mirrored
  // transform needs a different winding state, a shear needs the normal matrix.
  const e = o.matrixWorld.elements;
  return e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1 &&
    o.matrixWorld.determinantAffine === determinant && determinant.call(o.matrixWorld) > 0 &&
    e[0] * e[4] + e[1] * e[5] + e[2] * e[6] === 0 &&
    e[0] * e[8] + e[1] * e[9] + e[2] * e[10] === 0 &&
    e[4] * e[8] + e[5] * e[9] + e[6] * e[10] === 0;
}

const materialVetoes = ['lightMap', 'alphaHash', 'displacementMap', 'wireframe'];
function shareable(g, m, scan) {
  if ((m.constructor !== MeshBasicMaterial && m.constructor !== MeshStandardMaterial) ||
      !sharedDraw(m) || listOf(m)?.length) return false;
  for (const field of materialVetoes) {
    if (!m[field]) continue;
    scan.materialField = field;
    return false;
  }
  return hasDirectAttributes(g) && !hasInstanceInputs(g) && !!g.attributes.position;
}

// Three multiplies the instance color into the surface color. A stock white
// material can therefore carry different tints without sorting by material.
// Compare against r188's own defaults. Extra maps, vertex colors, patches,
// modified depth/blend state etc. keep their original individual draws.
const defaults = new Map();
function stockTint(m) {
  if (!sharedDraw(m) || listOf(m)?.length || !m.color?.isColor || !m.userData || Object.keys(m.userData).length ||
      m.customProgramCacheKey !== MeshBasicMaterial.prototype.customProgramCacheKey) return false;
  if (m.isMeshStandardMaterial && (m.defines?.STANDARD !== '' || Object.keys(m.defines).length !== 1)) return false;
  let stock = defaults.get(m.constructor);
  if (!stock) {
    const ref = new m.constructor();
    const keys = Object.keys(ref).filter(k => !['uuid', 'name', 'version', 'color', 'roughness', 'metalness', 'userData', 'defines'].includes(k));
    defaults.set(m.constructor, stock = { ref, keys });
  }
  for (const k of stock.keys) {
    const x = stock.ref[k], y = m[k];
    if (x === y || ((x?.isColor || x?.isVector2 || x?.isEuler) && y && x.equals(y))) continue;
    return false;
  }
  return true;
}

function release(mesh) {
  if (!mesh) return;
  if (mesh.instanceColor) mesh.material.dispose();
  mesh.dispose();
}

function matrixAt(buffer, offset, e) {
  for (let t = 0; t < 16; t++) if (!Object.is(buffer[offset + t], Math.fround(e[t]))) return false;
  return true;
}

// Keep the private proxy's CPU copy authoritative for sameProxy() and
// avoid an upload if only the source's double precision value changed.
export function writeRunMatrix(mesh, index, source) {
  if (matrixAt(mesh.instanceMatrix.array, index * 16, source.matrixWorld.elements)) return false;
  mesh.setMatrixAt(index, source.matrixWorld);
  return true;
}

export class MeshRuns {
  constructor() {
    this.pools = new Map();
    // The proxy itself is never projected. Carry the source's culling
    // decision to the range selector without retaining a source object.
    this.projected = new WeakMap();
    this.retired = [];
    this.retained = new Set();
  }

  // Transfer a just-submitted proxy to one resident view. Slots never
  // move: another run in this render may still refer to a later index.
  // A replaced or retired mesh is no longer the owner of its slot.
  retain(mesh) {
    const entry = this.projected.get(mesh);
    if (!entry) return null;
    const pool = this.pools.get(entry.key);
    if (!pool || entry.index >= pool.used || pool.meshes[entry.index] !== mesh) return null;
    pool.meshes[entry.index] = null;
    const retained = this.retained;
    const drop = () => {
      if (!retained.delete(drop)) return;
      const proxy = mesh;
      mesh = null;
      release(proxy);
    };
    retained.add(drop);
    return drop;
  }

  // Each run in an outer render gets a separate buffer. Later top-level views
  // may reuse it: Three updates attributes per render and the Native backend
  // orders uploads after earlier draws. Release idle buffers and RenderObjects.
  reset(deferredView = false) {
    for (const mesh of this.retired) release(mesh);
    this.retired.length = 0;
    for (const [key, pool] of this.pools) {
      // A deliberately held reflection returns next frame. Do not evict
      // and re-create its buffers and pipelines every second frame. Never
      // extend this grace period twice if several views alternate.
      if (deferredView && !pool.grace) pool.grace = true;
      else {
        pool.grace = false;
        while (pool.meshes.length > pool.used) release(pool.meshes.pop());
        if (!pool.used) this.pools.delete(key);
      }
      pool.used = 0;
    }
  }

  dispose() {
    for (const drop of this.retained) drop();
    for (const mesh of this.retired) release(mesh);
    this.retired.length = 0;
    for (const pool of this.pools.values()) for (const mesh of pool.meshes) release(mesh);
    this.pools.clear();
  }

  take(r, list, i, scan, camera) {
    if (!runCandidate(list, i, scan)) return null;
    const item = list[i];
    const { geometry, material, object } = item;
    if (!shareable(geometry, material, scan)) {
      r._nativeDrawing?.evidence?.skip('runs.material', object);
      return null;
    }
    let end = i, palette = null;
    while (end < list.length) {
      const entry = list[end], o = entry.object;
      const m = entry.material;
      if (!compatible(item, entry, i >= scan.singleTo) || o.geometry !== geometry ||
          o.material !== m || !runMemberEligible(o, r._nativeDrawing?.evidence, scan)) break;
      if (m !== material) (palette ??= new Set([material])).add(m);
      end++;
    }
    // Inspect surface properties only for a long enough run, once per
    // distinct material. On failure keep identical-material subruns and
    // never retry mixed tints or short suffixes in this span.
    if (palette && end - i >= MIN) {
      for (const m of palette) {
        if (stockTint(m)) continue;
        scan.singleTo = end;
        palette = null;
        end = i + 1;
        while (end < scan.singleTo && list[end].material === material) end++;
        break;
      }
    }
    const n = end - i;
    if (n < MIN) { scan.skipTo = end; return null; }
    // A hook can replace the whole MRT or add a guide in place.
    const outputs = runOutputs(r, object);
    if (outputs === false) {
      scan.skipTo = end;
      return null;
    }
    const temporal = outputs?.velocity === velocity;
    if (temporal && !advanceVelocity(r, camera, list, i, end)) {
      r._nativeDrawing?.evidence?.skip('runs.temporal', object);
      scan.skipTo = end;
      return null;
    }
    const key = geometry.id + '/' + (palette ? material.type : material.id) + (temporal ? '/v' + camera.id : '');
    let pool = this.pools.get(key);
    if (!pool) this.pools.set(key, pool = { meshes: [], used: 0, epoch: -1, next: 0 });
    if (pool.epoch !== r._renderEpoch) { pool.epoch = r._renderEpoch; pool.next = 0; }
    const k = pool.next++;
    pool.used = Math.max(pool.used, pool.next);
    let mesh = pool.meshes[k];
    // The previous-instance attribute is private to Three. Reusing a slot
    // after sorting/visibility changed would create motion on a static
    // object. Keep only identical transforms. Fall back for this frame
    // and retire after submission; a fresh run seeds its own history.
    if (temporal && mesh) {
      const data = mesh.instanceMatrix.array;
      for (let j = i; j < end; j++) {
        if (matrixAt(data, (j - i) * 16, list[j].object.matrixWorld.elements)) continue;
        r._nativeDrawing?.evidence?.skip('runs.temporal', object);
        this.retired.push(mesh);
        pool.meshes[k] = null;
        scan.skipTo = end;
        return null;
      }
    }
    const frozen = temporal && mesh != null;
    if (!mesh || mesh.instanceMatrix.count < n) {
      if (mesh) this.retired.push(mesh);
      const surface = palette ? new material.constructor() : material;
      mesh = pool.meshes[k] = new InstancedMesh(geometry, surface, 2 ** Math.ceil(Math.log2(n)));
      mesh.frustumCulled = false;
      this.projected.set(mesh, { block: null, id: 0, name: '', key, index: k });
    }
    if (palette && material.isMeshStandardMaterial) {
      mesh.material.roughness = material.roughness;
      mesh.material.metalness = material.metalness;
    }
    mesh.count = n;
    mesh.receiveShadow = object.receiveShadow;
    const buffer = mesh.instanceMatrix;
    let dirty = false, tintDirty = false;
    const colors = mesh.instanceColor?.array;
    const projection = this.projected.get(mesh);
    projection.block = null;
    for (let j = i; j < end; j++) {
      const o = list[j].object;
      if (!projection.block && (!o.frustumCulled || o.intersectsFrustum !== meshTest)) {
        projection.block = o.frustumCulled ? 'ranges.customBounds' : 'ranges.cullingDisabled';
        projection.id = o.id;
        projection.name = o.name || o.type;
      }
      if (!dirty && !frozen) dirty = !matrixAt(buffer.array, (j - i) * 16, o.matrixWorld.elements);
      if (dirty) mesh.setMatrixAt(j - i, o.matrixWorld);
      if (palette) {
        const c = list[j].material.color, base = (j - i) * 3;
        if (!colors || colors[base] !== Math.fround(c.r) || colors[base + 1] !== Math.fround(c.g) ||
            colors[base + 2] !== Math.fround(c.b)) {
          mesh.setColorAt(j - i, c);
          tintDirty = true;
        }
      }
      r.drawnAt.set(o, r.info.frame);
    }
    if (dirty) buffer.needsUpdate = true;
    if (tintDirty) mesh.instanceColor.needsUpdate = true;
    r.frame.mergedDraws += n - 1;
    if (temporal) r.frame.views.velocityMerged += n - 1;
    return mesh;
  }
}

function runOutputs(r, object) {
  // Probe rays collect the original scene before rasterization. A short-lived
  // raster instance buffer never changes that TLAS. Keep the per-pixel paths
  // separate, as their shaders can depend on the original draw identity.
  const rays = r.raytracing;
  const evidence = r._nativeDrawing?.evidence;
  if (rays?.shadows || rays?.reflections || r.engineGI?.perPixel) {
    evidence?.skip('runs.rayIdentity', object);
    return false;
  }
  const mrt = r.getMRT();
  const outputs = mrt?.outputNodes;
  if (mrt && !ordinaryOutputs(r, outputs)) {
    evidence?.skip('runs.outputs', object);
    return false;
  }
  return outputs;
}

export function canUseRuns(r, list, scene) {
  if (list.length < MIN || scene.overrideMaterial || runOutputs(r) === false) return false;
  const evidence = r._nativeDrawing?.evidence;
  if (evidence) evidence.runLists++;
  return true;
}
