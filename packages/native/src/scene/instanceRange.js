import { Matrix4, Mesh, StaticDrawUsage, Vector4, WebGLCoordinateSystem, WebGPUCoordinateSystem } from 'three/webgpu';
import { native } from '../addon.js';
import { framePassOf } from '../../../engine/render/passCompile.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { surfaceRange } from './surfaceRange.js';
import { clipRoundoff, containsPositions, magnitude, meshBounds } from './opaqueInputs.js';
import { hasDirectAttributes, hasDrawNodes } from '../../../engine/render/staticGeometry.js';

const clip = new Matrix4(), span = { first: 0, count: 0 };
const split = { first: 0, count: 0, spans: 0, ranges: new Uint32Array(8) };
const blocks = new WeakMap();
const meshTest = Mesh.prototype.intersectsFrustum;
// Mesh clip matrix, local sphere and the clip-space near-plane convention.
const params = new Float64Array(21);
const absView = new Matrix4(), absProjection = new Matrix4(), absVP = new Matrix4(), round = new Vector4();

// meshBounds shares the cached raw vertex and instance bounds with retained
// shadows. Avoid rebuilding large buffers that change every frame. Small
// edits can still be selected immediately, including within a single frame.
const streams = new WeakMap();
function stable(owner, a, count, frame) {
  if (!a || count * a.itemSize <= 32768 || frame == null) return true;
  const s = streams.get(owner);
  if (!s) {
    // Keep only numbers: the owner may replace a large attribute with a small one.
    streams.set(owner, { attribute: a.id, version: a.version, count, frame, busy: false });
    return true;
  }
  if (s.attribute !== a.id || s.version !== a.version || s.count !== count) {
    s.busy = frame >= s.frame && frame - s.frame < 2;
    s.attribute = a.id; s.version = a.version; s.count = count; s.frame = frame;
  }
  return !s.busy || frame < s.frame || frame - s.frame >= 2;
}

function conservativeClip(o, c, frame) {
  const position = o.geometry.attributes.position;
  if (!stable(o.geometry, position, position?.count, frame) ||
      (o.isInstancedMesh && !stable(o, o.instanceMatrix, o.count, frame)) ||
      !magnitude(absProjection, c.projectionMatrix) || !magnitude(absView, c.matrixWorldInverse)) return false;
  const box = meshBounds(o, o.isInstancedMesh ? o.geometry.boundingSphere : null);
  absVP.multiplyMatrices(absProjection, absView);
  if (!box || !clipRoundoff(round, o.matrixWorld, absVP, box)) return false;
  clip.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse).multiply(o.matrixWorld).toArray(params);
  // Only the selector sees this expanded volume. For -w <= z <= w the
  // six planes need dw + max(dx,dy,dz). For 0 <= z <= w, including
  // reversed depth, push z by dz and allow a second dz on w-z.
  const symmetric = c.coordinateSystem === WebGLCoordinateSystem && !c.reversedDepth;
  params[20] = symmetric ? 1 : 0;
  if (!symmetric) params[14] += round.z;
  params[15] += round.w + Math.max(round.x, round.y, symmetric ? round.z : 2 * round.z);
  return true;
}

// Scratch result consumed immediately by the direct draw or its replay.
// Share the mesh-local blocks across the camera, shadows and mirrors.
// A new or partially rewritten instance stream invalidates their bounds.
function visibleRanges(a, count, gap, s) {
  if (count <= 512) return native.instanceRanges(a.array, params, count, gap, split.ranges);
  let entry = blocks.get(a);
  const n = Math.ceil(count / 32) * 6;
  if (!entry || entry.boxes.length < n) {
    entry = { boxes: new Float64Array(n), version: -1 };
    blocks.set(a, entry);
  }
  const center = s.center;
  const changed = entry.version !== a.version || entry.array !== a.array || entry.count !== count ||
    entry.x !== center.x || entry.y !== center.y || entry.z !== center.z || entry.radius !== s.radius;
  const size = native.instanceRanges(a.array, params, count, gap, split.ranges, entry.boxes, changed);
  if (changed) {
    entry.version = a.version; entry.array = a.array; entry.count = count;
    entry.x = center.x; entry.y = center.y; entry.z = center.z; entry.radius = s.radius;
  }
  return size;
}

export function denseSurface(vertices, count) {
  return vertices >= 98304 && count > 0 && count <= 32;
}

// A published full draw must not suppress a future camera-dependent window.
export function rangeCandidate(o, vertices, count) {
  return vertices >= 384 && vertices * count >= 8 * 384 &&
    (denseSurface(vertices, count) || (o.isInstancedMesh && count >= 2));
}

// Supply both products once per view. The absolute product preserves
// conservativeClip's padding under cancelling camera translations.
export function rangeProjection(c, out) {
  if ((c.coordinateSystem !== WebGLCoordinateSystem && c.coordinateSystem !== WebGPUCoordinateSystem) ||
      !magnitude(absProjection, c.projectionMatrix) || !magnitude(absView, c.matrixWorldInverse)) return undefined;
  clip.multiplyMatrices(c.projectionMatrix, c.matrixWorldInverse).toArray(out);
  absVP.multiplyMatrices(absProjection, absView).toArray(out, 16);
  out[32] = c.coordinateSystem === WebGLCoordinateSystem && !c.reversedDepth ? 1 : 0;
  return out;
}

const identity = new Matrix4();
export function instanceRange(ro, vertices, count, publish = false) {
  const o = ro.object, m = ro.material, c = ro.camera;
  const a = o.isInstancedMesh ? o.instanceMatrix : null, g = ro.geometry;
  const dense = denseSurface(vertices, count);
  if ((o.isInstancedMesh && !a) || !rangeCandidate(o, vertices, count)) return null;
  if (ro.renderer._nativeDrawing?.policy?.ranges === false) return null;
  // Keep the minimum workload, but charge for vertex work. A few trees
  // with detailed foliage can be much more expensive than a large crowd.
  const evidence = publish ? null : ro.renderer._nativeDrawing?.evidence;
  // Runs contain individually projected meshes. Rechecking their whole
  // spheres cannot help, but a dense surface may still be mostly outside.
  const run = a && ro.renderer._meshRuns?.projected?.get(o);
  if (publish && (run || dense || !a)) return null;
  if (run && !dense) return null;
  if (evidence) evidence.candidates++;
  if (run?.block) return evidence?.skip(run.block, run) ?? null;
  if (!run && !o.frustumCulled) return evidence?.skip('ranges.cullingDisabled', o) ?? null;
  if (o.intersectsFrustum !== meshTest || o.occlusionTest || c.isArrayCamera || ro.renderer._currentRenderBundle !== null)
    return evidence?.skip('ranges.customBounds', o) ?? null;
  if ((a && (a.usage !== StaticDrawUsage || a.isStorageInstancedBufferAttribute || a.isStorageBufferAttribute ||
      a.meshPerAttribute !== 1 || !(a.array instanceof Float32Array) ||
      a.itemSize !== 16 || a.count < count || a.array.length < count * 16)) || g.isInstancedBufferGeometry || !g.boundingSphere)
    return evidence?.skip('ranges.mutableBuffer', o) ?? null;
  if (!hasDirectAttributes(g) || g.attributes.position?.isStorageBufferAttribute || o.morphTexture || g.morphAttributes.position || m.displacementMap || ro._sourceMaterial?.displacementMap ||
      ro._sourceMaterial?.isNodeMaterial || listOf(ro._sourceMaterial ?? m)?.length ||
      (ro._sourceMaterial && ro._sourceMaterial !== m && hasDrawNodes(ro._sourceMaterial)) ||
      (m.isNodeMaterial ? (!m.isShadowPassMaterial && m !== framePassOf(ro.renderer)?._matrixGuide?.overrideMaterial) ||
        m.positionNode || m.vertexNode : hasDrawNodes(m)))
    return evidence?.skip('ranges.vertexChanges', o) ?? null;
  if (!Number.isSafeInteger(count) ||
      (c.coordinateSystem !== WebGLCoordinateSystem && c.coordinateSystem !== WebGPUCoordinateSystem)) return null;
  if (o.geometry !== g || (a && count > o.count) || !conservativeClip(o, c, ro.renderer.info?.frame))
    return evidence?.skip('ranges.mutableBuffer', o) ?? null;
  const s = g.boundingSphere;
  params[16] = s.center.x; params[17] = s.center.y; params[18] = s.center.z;
  params[19] = s.radius;
  // Cap the scan. Pay for another draw only to skip at least 64K
  // triangles. Step and probe must keep their single reference command.
  const r = ro.renderer;
  const canSplit = native.surfaceRanges && r.records?.enabled && !r.records.probe && !r.backend._stream.step &&
    !r._currentRenderBundle && !r._precompilationState && !r.backend._compileScope && !r._nativeDrawing?.verify;
  if (dense && canSplit) {
    const surface = surfaceRange(ro, vertices, count, params);
    if (surface) {
      if (evidence) evidence.rangeTests++;
      if (surface.spans > 1 || (surface.count && surface.ranges[3] !== vertices)) return surface;
      span.first = surface.first; span.count = surface.count;
      return span;
    }
  }
  if (!a || count < 2 || run) return evidence?.skip(canSplit ? 'ranges.denseLayout' : 'ranges.reference', run ? null : o) ?? null;
  if (!containsPositions(g.attributes.position, s)) return evidence?.skip('ranges.mutableBuffer', o) ?? null;
  if (evidence) evidence.rangeTests++;
  const inspect = count >= 3 && count <= 32768 && (vertices >= 12288 || count > 512 && vertices >= 3072) &&
    (count - 2) * vertices >= 196608 && s.radius >= 0 && Number.isFinite(s.radius) && canSplit;
  if (publish) {
    if (inspect || !clipRoundoff(round, o.matrixWorld, identity, meshBounds(o, s))) return null;
    // Factor clipRoundoff into static model support and the camera product.
    // Keep all four components, including the homogeneous error constant.
    const support = new Float64Array(8);
    support.set(params.subarray(16, 20));
    round.toArray(support, 4);
    return { support, matrices: new Uint32Array(a.array.buffer, a.array.byteOffset, count * 16) };
  }
  if (inspect && native.instanceRanges) {
    split.spans = visibleRanges(a, count, Math.ceil(196608 / vertices), s);
    const result = split.spans > 1 ? split : span;
    result.first = split.ranges[0];
    result.count = split.ranges[1];
    return result;
  }
  const edges = native.instanceEdges(a.array, params, count);
  span.first = edges & 0xffff;
  span.count = count - span.first - (edges >>> 16);
  return span;
}

// The selector above lends its scratch until the next call. A learned
// draw sequence can keep only numeric windows, and only while the *live*
// selector produces the exact same words. Invalidate membership before
// changing any window. A plain single draw needs no additional storage.
export function selectRecordRange(rec) {
  const live = instanceRange(rec.ro, rec.vertexCount, rec.instanceCount);
  const first = live?.first ?? 0, count = live?.count ?? rec.instanceCount;
  const spans = live?.spans ?? 0, surface = !!live?.surface;
  if (!spans && !first && count === 1 && rec.instanceCount === 1) {
    if (rec.window) { rec.span = null; rec.window = null; }
    return false;
  }
  const size = spans * (surface ? 4 : 2);
  let w = rec.window;
  if (w && w.first === first && w.count === count && w.spans === spans && w.surface === surface) {
    let i = 0;
    while (i < size && w.ranges[i] === live.ranges[i]) ++i;
    if (i === size) return true;
  }
  rec.span = null;
  if (!w) rec.window = w = { first, count, spans, surface, ranges: null };
  w.first = first; w.count = count; w.spans = spans; w.surface = surface;
  if (size) {
    w.ranges ??= new Uint32Array(16);
    for (let i = 0; i < size; ++i) w.ranges[i] = live.ranges[i];
  }
  return true;
}

// C++ expands the complete set of ranges from one submission. Only Three
// statistics remain here. Snapshot before entering any project callbacks.
export function finishRange(range, r, info, object, vertices, total) {
  const first = range.count, stats = r.frame;
  if (!range.spans) {
    if (object.isInstancedMesh) stats.trimmedInstances += total - first;
    else if (!first) stats.views.trimmedTriangles += vertices / 3;
    if (first) info.update(object, vertices, first);
    return;
  }
  const n = range.spans, data = range.ranges, width = range.surface ? 4 : 2;
  const a = n > 1 ? data[width+1] : 0, b = n > 2 ? data[2*width+1] : 0, c = n > 3 ? data[3*width+1] : 0;
  const v0 = range.surface ? data[3] : vertices, v1 = range.surface ? data[7] : vertices;
  const v2 = range.surface ? data[11] : vertices, v3 = range.surface ? data[15] : vertices;
  let copies = first + a + b + c;
  if (range.surface) {
    // Two disjoint windows of a single instance still represent one copy.
    for (let i = 4; i < n*4; i += 4) if (data[i] === data[i-4]) copies--;
    stats.views.trimmedTriangles += (copies*vertices - first*v0 - a*v1 - b*v2 - c*v3) / 3;
  }
  if (object.isInstancedMesh) stats.trimmedInstances += total - copies;
  stats.views.extraSpans += n - 1;
  if (first) info.update(object, v0, first);
  if (a) info.update(object, v1, a);
  if (b) info.update(object, v2, b);
  if (c) info.update(object, v3, c);
}
