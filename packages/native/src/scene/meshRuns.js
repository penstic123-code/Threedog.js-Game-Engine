import { InstancedMesh, Mesh, MeshBasicMaterial, MeshStandardMaterial } from 'three/webgpu';
import { output } from 'three/tsl';
import { perObjectDraw, sharedDraw } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';

// Native only, after projection and sorting. The scene, layers, culling,
// callbacks and ray queries always refer to the author's original meshes.
const MIN = 16;

function eligible(o) {
  if (o.constructor !== Mesh || perObjectDraw(o, false) || o.count !== 1 ||
      o.layers.mask !== 1 || o.renderOrder !== 0 || o.morphTargetInfluences) return false;
  for (let p = o; p; p = p.parent) {
    if (p.userData?.batch === false || p.userData?.static === false || p.isBundleGroup) return false;
  }
  // Three's instance normal transform assumes orthogonal columns. A mirrored
  // transform needs a different winding state, a shear needs the normal matrix.
  const e = o.matrixWorld.elements;
  return e[3] === 0 && e[7] === 0 && e[11] === 0 && e[15] === 1 && o.matrixWorld.determinantAffine() > 0 &&
    e[0] * e[4] + e[1] * e[5] + e[2] * e[6] === 0 &&
    e[0] * e[8] + e[1] * e[9] + e[2] * e[10] === 0 &&
    e[4] * e[8] + e[5] * e[9] + e[6] * e[10] === 0;
}

function shareable(g, m) {
  if ((m.constructor !== MeshBasicMaterial && m.constructor !== MeshStandardMaterial) ||
      !sharedDraw(m) || listOf(m)?.length || m.lightMap || m.alphaHash || m.displacementMap || m.wireframe ||
      g.isInstancedBufferGeometry || g.indirect || !g.attributes.position) return false;
  for (const name in g.attributes) {
    const a = g.attributes[name];
    if (a.isInstancedBufferAttribute || a.data?.isInstancedInterleavedBuffer) return false;
  }
  return true;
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
  if (mesh.instanceColor) mesh.material.dispose();
  mesh.dispose();
}

export class MeshRuns {
  constructor() {
    this.pools = new Map();
  }

  // Each run in an outer render gets a separate buffer. Later top-level views
  // may reuse it: Three updates attributes per render and the Native backend
  // orders uploads after earlier draws. Release idle buffers and RenderObjects.
  reset() {
    for (const [key, pool] of this.pools) {
      while (pool.meshes.length > pool.used) release(pool.meshes.pop());
      if (!pool.used) this.pools.delete(key);
      pool.used = 0;
    }
  }

  dispose() {
    for (const pool of this.pools.values()) for (const mesh of pool.meshes) release(mesh);
    this.pools.clear();
  }

  take(r, list, i, scan) {
    if (i < scan.skipTo) return null;
    const item = list[i], last = list[i + MIN - 1];
    if (!last || item.geometry !== last.geometry || item.group !== null) return null;
    const { geometry, material, object, clippingContext } = item;
    if (!shareable(geometry, material)) return null;
    let end = i, palette = null;
    while (end < list.length) {
      const entry = list[end], o = entry.object;
      const m = entry.material;
      if (entry.geometry !== geometry || entry.clippingContext !== clippingContext ||
          entry.group !== null || o.receiveShadow !== object.receiveShadow || o.geometry !== geometry ||
          o.material !== m || !eligible(o)) break;
      if (m !== material) {
        if (i < scan.singleTo || m.constructor !== material.constructor || m.roughness !== material.roughness ||
            m.metalness !== material.metalness || m.opacity !== material.opacity || m.map || material.map) break;
        (palette ??= new Set([material])).add(m);
      }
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
    const key = geometry.id + '/' + (palette ? material.type : material.id);
    let pool = this.pools.get(key);
    if (!pool) this.pools.set(key, pool = { meshes: [], used: 0, epoch: -1, next: 0 });
    if (pool.epoch !== r._renderEpoch) { pool.epoch = r._renderEpoch; pool.next = 0; }
    const k = pool.next++;
    pool.used = Math.max(pool.used, pool.next);
    let mesh = pool.meshes[k];
    if (!mesh || mesh.instanceMatrix.count < n) {
      if (mesh) release(mesh);
      const surface = palette ? new material.constructor() : material;
      mesh = pool.meshes[k] = new InstancedMesh(geometry, surface, 2 ** Math.ceil(Math.log2(n)));
      mesh.frustumCulled = false;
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
    for (let j = i; j < end; j++) {
      const o = list[j].object;
      if (!dirty) {
        const a = buffer.array, e = o.matrixWorld.elements, b = (j - i) * 16;
        for (let t = 0; t < 16; t++) if (!Object.is(a[b + t], Math.fround(e[t]))) { dirty = true; break; }
      }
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
    return mesh;
  }
}

export function canUseRuns(r, list, scene, camera) {
  if (list.length < MIN || r.drawingPipeline !== r._nativeDrawing || r._currentRenderBundle ||
      r._currentRenderObjectFunction !== r.renderObject || r._handleObjectFunction !== r._renderObjectDirect ||
      r.raytracing || camera.isArrayCamera || scene.overrideMaterial || !r.records.enabled || r.records.probe) return false;
  // Never reassign temporal history (velocity) or custom per-object outputs.
  const mrt = r.getMRT();
  return !mrt || (mrt.outputNodes?.output === output && Object.keys(mrt.outputNodes).length === 1);
}
