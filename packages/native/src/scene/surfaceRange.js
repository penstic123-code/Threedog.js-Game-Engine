// Dense rigid triangle lists only. Cache local bounds once per geometry,
// not per camera, material, instance, render target or world transform.
// Each returned section is [base instance, instances, offset, entries].
import { Mesh, InstancedMesh, MeshBasicMaterial, MeshStandardMaterial, StaticDrawUsage } from 'three/webgpu';
import { hasDirectAttributes, perObjectDraw, sharedDraw, staticFlag } from '../../../engine/render/staticGeometry.js';
import { native } from '../addon.js';

const entriesPerBlock = 256 * 3;
const cache = new WeakMap();
const result = { surface: true, first: 0, count: 0, spans: 0, ranges: new Uint32Array(16) };

function disposed() {
  cache.delete(this);
  this.removeEventListener('dispose', disposed);
}

// Geometry identity and its vertex/index versions are checked separately.
// Reuse an exact projection only, including after other cameras rendered.
function matches(saved, params, count, attr, generation) {
  if (saved.copies !== count || saved.attr !== attr || saved.matrices !== attr?.array ||
      saved.version !== attr?.version || saved.clip[20] !== params[20] || saved.generation !== generation) return false;
  for (let i = 0; i < 16; ++i) if (saved.clip[i] !== params[i]) return false;
  return true;
}

// The caller already checked for dynamic vertex nodes, displacement,
// custom frustum tests, draw bundles, unsupported cameras and morphs.
export function surfaceRange(ro, vertices, count, params) {
  const o = ro.object, g = ro.geometry, source = ro._sourceMaterial ?? o.material;
  if ((o.constructor !== Mesh && o.constructor !== InstancedMesh) || perObjectDraw(o) ||
      (source?.constructor !== MeshBasicMaterial && source?.constructor !== MeshStandardMaterial) ||
      !sharedDraw(source) || source.wireframe || ro.material.wireframe || source.displacementMap ||
      staticFlag(o) === false || ro.group != null || g.drawRange.start !== 0 || g.indirect || !hasDirectAttributes(g) ||
      g.drawRange.count < vertices || o.morphTargetInfluences || vertices % 3 !== 0) return null;
  const n = Math.ceil(vertices / entriesPerBlock);
  if (n * count > 8192 || (!o.isInstancedMesh && count !== 1)) return null;
  const a = g.attributes.position, ix = g.index;
  if (!a?.isBufferAttribute || a.normalized || a.itemSize !== 3 || a.isInstancedBufferAttribute ||
      a.usage !== StaticDrawUsage || !(a.array instanceof Float32Array) || a.array.length !== 3 * a.count ||
      vertices !== (ix ?? a).count) return null;
  if (ix && (ix.itemSize !== 1 || ix.usage !== StaticDrawUsage || ix.isStorageBufferAttribute ||
      !(ix.array instanceof Uint16Array || ix.array instanceof Uint32Array) || ix.array.length < vertices)) return null;
  let entry = cache.get(g);
  const r = ro.renderer, frame = r.info.frame;
  const changed = !entry || entry.a !== a || entry.positions !== a.array || entry.version !== a.version ||
    entry.ix !== ix || entry.indices !== ix?.array || entry.indexVersion !== ix?.version || entry.vertices !== vertices;
  // A procedural mesh can use StaticDrawUsage yet replace its vertices
  // every frame. Never rescan the entire stream on that path. After two
  // unchanged frames it can enter the static path again without a tag.
  if (changed && entry && entry.owner.deref() === ro.renderer && frame - entry.edited <= 2) {
    entry.a = a; entry.positions = a.array; entry.version = a.version;
    entry.ix = ix; entry.indices = ix?.array; entry.indexVersion = ix?.version;
    entry.vertices = vertices; entry.edited = frame; entry.wait = true; entry.boxes = entry.selections = null;
    return null;
  }
  if (!changed && entry.wait && entry.owner.deref() === ro.renderer && frame - entry.edited < 2) return null;
  if (!changed && !entry.wait && !entry.valid) return null;
  const attr = o.isInstancedMesh ? o.instanceMatrix : null;
  const matrices = attr ? attr.array : null;
  const key = ro.camera ?? r;
  const generation = r._attributes?.disposeVersion;
  let views, saved;
  if (changed || entry.wait) {
    // Only publish after initialization, so a rejected buffer cannot leave
    // an older geometry pointing at partially built bounds.
    const boxes = new Float64Array((n + 1) * 6);
    result.spans = native.surfaceRanges(boxes, params, matrices, count, vertices, result.ranges, a.array, ix?.array ?? null);
    entry = { boxes, a, positions: a.array, version: a.version, ix, indices: ix?.array, indexVersion: ix?.version,
      owner: new WeakRef(r), edited: frame, wait: false, selections: null,
      vertices, valid: result.spans !== 0 };
    if (!cache.has(g)) g.addEventListener('dispose', disposed);
    cache.set(g, entry);
    if (!entry.valid) return null;
  } else {
    if (entry.selections && entry.owner.deref() === r) {
      views = entry.selections.get(o);
      saved = views?.get(key);
      if (saved && matches(saved, params, count, attr, generation)) {
        saved.epoch = r._renderEpoch;
        r.frame.views.reusedSurfaceRanges++;
        return saved;
      }
    }
    result.spans = native.surfaceRanges(entry.boxes, params, matrices, count, vertices, result.ranges);
  }
  result.first = result.ranges[0];
  result.count = result.ranges[1];
  // Keep the first pose of a borrowed camera in each outer render. A
  // temporary change must not evict its selection before the main pass.
  if (r._renderDepth > 0 && saved?.epoch !== r._renderEpoch && entry.owner.deref() === r) {
    if (!saved) {
      entry.selections ??= new WeakMap();
      if (!views) entry.selections.set(o, views = new WeakMap());
      views.set(key, saved = { surface: true, clip: new Float64Array(21), ranges: new Uint32Array(16) });
    }
    saved.clip.set(params);
    saved.ranges.set(result.ranges);
    saved.epoch = r._renderEpoch;
    saved.generation = generation;
    saved.attr = attr; saved.matrices = attr?.array; saved.version = attr?.version; saved.copies = count;
    saved.first = result.first; saved.count = result.count; saved.spans = result.spans;
  }
  return result;
}
