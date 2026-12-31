// Geometry stream packing, compute skinning/morph deformation, and DXR BLAS lifecycle (split from raytracing.js).
import { BufferAttribute } from 'three/src/core/BufferAttribute.js';

import { AttributeType } from 'three/src/renderers/common/Constants.js';
import { geometryStart, geometryTriCount, raySource } from '../raySceneRules.js';
import { indexFormat } from '../indexBuffer.js';

const COMPACT_AFTER_FRAMES = 4;

/** The bindless heap index of a native handle, from native once per handle. */
export function heapOf(state, native, id) {
  let h = state.heap.get(id);
  if (h === undefined) state.heap.set(id, h = native.getHeapIndex(id));
  return h;
}

// Rays read tightly packed floats and uint4 skin indices. Share converted buffers within a
// renderer, never across devices. Each stream tracks the version it actually consumed.
function packedStream(state, src, skin, version) {
  const cache = skin ? (state.packedSkin ??= new WeakMap()) : (state.packed ??= new WeakMap());
  let copy = cache.get(src);
  if (!copy) {
    const size = skin ? 4 : src.itemSize, ArrayType = skin ? Uint32Array : Float32Array;
    copy = { attr: new BufferAttribute(new ArrayType(src.count * size), size), version: -1, refs: 0, cache };
    cache.set(src, copy);
  }
  if (copy.version !== version) {
    const { array, itemSize } = copy.attr, get = [src.getX, src.getY, src.getZ, src.getW];
    for (let i = 0; i < src.count; i++) for (let c = 0; c < itemSize; c++) array[i * itemSize + c] = get[c].call(src, i);
    copy.attr.needsUpdate = true;
    copy.version = version;
  }
  return copy;
}

const versionOf = src => src.data?.version ?? src.version;

function sameTargets(saved, targets) {
  if (!targets) return !saved;
  if (!saved || saved.length !== targets.length) return false;
  for (let i = 0; i < targets.length; i++) {
    const attr = targets[i];
    if (saved[i].attr !== attr || saved[i].version !== versionOf(attr)) return false;
  }
  return true;
}

const rememberTargets = targets => targets?.map(attr => ({ attr, version: versionOf(attr) }));
/** A geometry's morph targets in one float buffer for the deform pass: target after target, each vertex's position delta then its normal delta (only the kinds the
 *  geometry morphs: mp / mn may be undefined). Read with getX/Y/Z, so interleaved or quantized targets come out as plain floats. */
export function rtMorphDeltas(mp, mn, vCount) {
  const kinds = [mp, mn].filter(Boolean), stride = kinds.length * 3, count = kinds[0].length;
  const out = new Float32Array(count * vCount * stride);
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < kinds.length; k++) {
      const a = kinds[k][t];
      for (let j = 0, o = t * vCount * stride + k * 3; j < vCount; j++, o += stride) { out[o] = a.getX(j); out[o + 1] = a.getY(j); out[o + 2] = a.getZ(j); }
    }
  }
  return new BufferAttribute(out, 3);
}


/** Whether a mesh's vertices move with morph targets: it has influences and the geometry morphs positions or (with a normal attribute) normals; colour-only targets don't move it. */
export const morphsOf = (mesh, geom) => mesh.morphTargetInfluences?.length > 0
  && (geom.morphAttributes.position !== undefined || (geom.morphAttributes.normal !== undefined && geom.attributes.normal !== undefined));

function releaseStream(state, backend, s) {
  if (!s.attr) return;
  if (s.copy) {
    if (--s.copy.refs > 0) return;
    s.copy.cache.delete(s.src);
  }
  state.heap.delete(s.id);
  if (s.copy || s.owned) backend.renderer._attributes.delete(s.attr);
}

const streams = ['pos', 'norm', 'idx', 'uv', 'color', 'skinIdx', 'skinWgt', 'morph'];

export function disposeGeomRec(state, native, backend, rec) {
  const geom = rec.geometry.deref();
  if (geom) {
    raySource(geom).removeEventListener('dispose', rec.onDispose);
    state.geoms.delete(geom);
  }
  state.liveGeoms.delete(rec);
  releaseBlas(state, native, rec);
  while (rec.deforms?.size) releaseDeformRec(state, native, rec.deforms.values().next().value);
  for (const key of streams) releaseStream(state, backend, rec[key]);
}

// The deform pass: writes a skinned and / or morphing mesh's posed vertices (object space) into its own buffers, which its BLAS is built from and hit shading reads.
// Same order and formulas as three's vertex stage: morph targets first (Morph.js morphReference: base * morphBase + sum(influence * delta), normals too when the
// geometry morphs them), then skinning (Skinning.js) on the morphed vertex. boneCount 0 = not skinned, morphCount 0 = no morph targets.
export const DEFORM_HLSL = `#pragma pack_matrix(row_major)
cbuffer _Bindless : register(b0) { uint4 _args0; uint4 _args1; };
uint _bidx(uint s) { StructuredBuffer<uint> _ab = ResourceDescriptorHeap[_args0.x]; return _ab[_args0.y + s]; }
struct _BoneMat { float4x4 v; };
struct _DeformCB {
  uint vertexCount;
  uint hasNormal;
  uint boneCount;
  uint morphCount;
  float morphBase;
  uint morphPos;
  uint morphNorm;
  uint rowWidth;
  float4x4 bindMatrix;
  float4x4 bindMatrixInverse;
};
[numthreads(64, 1, 1)]
void main(uint3 tid : SV_DispatchThreadID) {
  ConstantBuffer<_DeformCB> cb = ResourceDescriptorHeap[_bidx(0u)];
  uint v = tid.x + tid.y * cb.rowWidth;
  if (v >= cb.vertexCount) return;
  ByteAddressBuffer srcPos = ResourceDescriptorHeap[_bidx(1u)];
  RWByteAddressBuffer outPos = ResourceDescriptorHeap[_bidx(6u)];
#ifdef FRAME_VERTEX
  uint vertexOffset = v * 48u;
  float3 p = asfloat(srcPos.Load3(vertexOffset));
  float3 n0 = asfloat(srcPos.Load3(vertexOffset+12u));
#else
  float3 p = asfloat(srcPos.Load3(v * 12u));
  float3 n0 = float3(0.0, 0.0, 0.0);
  if (cb.hasNormal != 0u) {
    ByteAddressBuffer srcNorm = ResourceDescriptorHeap[_bidx(2u)];
    n0 = asfloat(srcNorm.Load3(v * 12u));
  }
  #endif
  float3 n = n0;

  if (cb.morphCount > 0u) {
    // deltas: target-major, per vertex its position delta then its normal delta (each only when the geometry morphs it)
    StructuredBuffer<float> influences = ResourceDescriptorHeap[_bidx(8u)];
    ByteAddressBuffer deltas = ResourceDescriptorHeap[_bidx(9u)];
    uint stride = (cb.morphPos + cb.morphNorm) * 12u, normAt = cb.morphPos * 12u;
    if (cb.morphPos != 0u) p *= cb.morphBase;
    if (cb.morphNorm != 0u) n *= cb.morphBase;
    for (uint t = 0u; t < cb.morphCount; t++) {
      float w = influences[t];
      if (w != 0.0) {
        uint o = (t * cb.vertexCount + v) * stride;
        if (cb.morphPos != 0u) p += asfloat(deltas.Load3(o)) * w;
        if (cb.morphNorm != 0u) n += asfloat(deltas.Load3(o + normAt)) * w;
      }
    }
  }

  if (cb.boneCount > 0u) {
    ByteAddressBuffer skinIdx = ResourceDescriptorHeap[_bidx(3u)];
    ByteAddressBuffer skinWgt = ResourceDescriptorHeap[_bidx(4u)];
    StructuredBuffer<_BoneMat> bones = ResourceDescriptorHeap[_bidx(5u)];
    uint4 si = skinIdx.Load4(v * 16u);
    float4 sw = asfloat(skinWgt.Load4(v * 16u));
    float4 baseP = mul(float4(p, 1.0), cb.bindMatrix);
    float4 baseN = mul(float4(n, 0.0), cb.bindMatrix);
    float4 skinnedP = float4(0.0, 0.0, 0.0, 0.0), skinnedN = float4(0.0, 0.0, 0.0, 0.0);
    [unroll] for (int k = 0; k < 4; k++) {
      float w = sw[k];
      if (w != 0.0) {
        float4x4 m = bones[min(si[k], cb.boneCount - 1u)].v;
        skinnedP += mul(baseP, m) * w;
        skinnedN += mul(baseN, m) * w;
      }
    }
    p = mul(skinnedP, cb.bindMatrixInverse).xyz;
    n = mul(skinnedN, cb.bindMatrixInverse).xyz;
  }
#ifdef FRAME_VERTEX
#if FRAME_PREVIOUS
  RWByteAddressBuffer lastPos = ResourceDescriptorHeap[_bidx(7u)];
  lastPos.Store3(v*12u,outPos.Load3(vertexOffset));
#endif
  outPos.Store3(vertexOffset,asuint(p));
  outPos.Store3(vertexOffset+12u,asuint(length(n)>1e-8 ? normalize(n) : n0));
  outPos.Store2(vertexOffset+24u,srcPos.Load2(vertexOffset+24u));
  outPos.Store4(vertexOffset+32u,srcPos.Load4(vertexOffset+32u));
#else
  outPos.Store3(v * 12u, asuint(p));

  if (cb.hasNormal != 0u) {
    RWByteAddressBuffer outNorm = ResourceDescriptorHeap[_bidx(7u)];
    float lenN = length(n);
    outNorm.Store3(v * 12u, asuint(lenN > 1e-8 ? n / lenN : n0));
  }
#endif
}`;

// Compiles the shared deform compute pipeline lazily on the first skinned or morphing mesh.
function ensureDeformPipeline(state, native) {
  if (state.deformPsoId) return;
  const shaderId = native.createShader(DEFORM_HLSL, 'main', 'compute');
  try { state.deformPsoId = native.createComputePipeline(shaderId); } finally { native.release(shaderId); }
}

// Native hit shaders and BLAS both number their first triangle zero. A prefix borrows
// the original index. A nonzero start needs a rebased view (no extra CPU array).
// A non-indexed draw needs an explicit sequential index for the native driver.
function rtIndex(rec, geom, start, count) {
  const src = geom.index;
  if (src && start === 0) return src;
  if (rec.idx.owned && rec.first === start && rec.indexCount === count && rec.indexSource === src) {
    if (src && rec.indexVersion !== src.version) {
      rec.idx.attr.array = src.array.subarray(start, start + count);
      rec.idx.attr.needsUpdate = true;
    }
    return rec.idx.attr;
  }
  if (src) return new BufferAttribute(src.array.subarray(start, start + count), 1);
  const array = start + count <= 65536 ? new Uint16Array(count) : new Uint32Array(count);
  for (let i = 0; i < count; i++) array[i] = start + i;
  return new BufferAttribute(array, 1);
}

// For borrowed attributes use the renderer's version ledger. Ray setup can precede drawing:
// a second upload would clear partial edits or overwrite GPU-written data with the CPU copy.
function refreshStream(state, backend, native, s, src, owned = false) {
  if (!src) {
    if (!s.attr) return false;
    releaseStream(state, backend, s);
    s.src = s.attr = s.copy = null;
    s.id = s.heap = 0;
    return true;
  }
  const version = versionOf(src);
  if (s.src === src && s.version === version) {
    const current = backend.get(s.attr);
    if (current.id === s.id) {
      if (state.resources) current.raySnapshot = state.resources;
      return false;
    }
  }
  const pack = !s.index && !owned && (src.isInterleavedBufferAttribute ||
    (s.skin ? !(src.array instanceof Uint32Array && src.itemSize === 4) : !(src.array instanceof Float32Array)));
  const copy = pack ? packedStream(state, src, s.skin, version) : null;
  const attr = copy ? copy.attr : src;
  const attributes = backend.renderer._attributes;
  if (!attributes.has(attr) || attributes.get(attr).version !== attr.version)
    attributes.update(attr, s.index ? AttributeType.INDEX : AttributeType.VERTEX);
  const data = backend.get(attr), id = data.id;
  if (state.resources) data.raySnapshot = state.resources;
  const heap = heapOf(state, native, id);
  if (attr !== s.attr) {
    if (copy) copy.refs++;
    releaseStream(state, backend, s);
  } else if (id !== s.id) state.heap.delete(s.id);
  s.src = src; s.version = version; s.copy = copy; s.owned = owned;
  s.attr = attr; s.id = id; s.heap = heap;
  return true;
}

export function refreshGeometry(state, backend, native, rec, geom) {
  const attrs = geom.attributes, count = attrs.position.count;
  if (refreshStream(state, backend, native, rec.pos, attrs.position)) {
    rec.poseVersion++;
    releaseBlas(state, native, rec);
  }
  if (refreshStream(state, backend, native, rec.norm, attrs.normal)) rec.poseVersion++;
  const first = geometryStart(geom), indexCount = geometryTriCount(geom) * 3;
  const idx = rtIndex(rec, geom, first, indexCount);
  if (refreshStream(state, backend, native, rec.idx, idx, idx !== geom.index) || rec.indexCount !== indexCount) {
    rec.first = first; rec.indexCount = indexCount;
    rec.indexSource = geom.index; rec.indexVersion = geom.index?.version;
    releaseBlas(state, native, rec);
    // Refitting is legal only for the same topology.
    if (rec.deforms) for (const def of rec.deforms) releaseBlas(state, native, def);
  }
  if (rec.colorWanted) {
    const c = attrs.color;
    refreshStream(state, backend, native, rec.color, c && (c.itemSize === 3 || c.itemSize === 4) && c.count === count ? c : null);
  }
  if (rec.uvWanted) refreshStream(state, backend, native, rec.uv, attrs.uv);
  if (rec.skinWanted) {
    if (refreshStream(state, backend, native, rec.skinIdx, attrs.skinIndex)) rec.poseVersion++;
    if (refreshStream(state, backend, native, rec.skinWgt, attrs.skinWeight)) rec.poseVersion++;
  }
  if (rec.morphWanted) {
    const mp = geom.morphAttributes.position, mn = attrs.normal ? geom.morphAttributes.normal : undefined;
    if (rec.morphVertices !== count || !sameTargets(rec.morphPosSrc, mp) || !sameTargets(rec.morphNormSrc, mn)) {
      const n = (mp || mn)?.length ?? 0;
      refreshStream(state, backend, native, rec.morph, n ? rtMorphDeltas(mp, mn, count) : null, true);
      rec.morphPosSrc = rememberTargets(mp); rec.morphNormSrc = rememberTargets(mn);
      rec.morphCount = n; rec.morphVertices = count; rec.poseVersion++;
    }
  }
  rec.flags = (rec.norm.attr?.itemSize === 3 ? 4 : 0) | 1 | (indexFormat(idx.array) === 'uint16' ? 2 : 0);
}

function releaseBlas(state, native, rec) {
  if (rec.blas) { native.release(rec.blas); rec.blas = 0; state.blasCount--; }
  if (rec.blasAlpha) { native.release(rec.blasAlpha); rec.blasAlpha = 0; state.blasCount--; }
}

// Builds and caches a static BLAS for non-skinned geometry (compacted after COMPACT_AFTER_FRAMES).
export function ensureStaticBlas(state, native, rec, alphaTest) {
  let blasId = alphaTest ? rec.blasAlpha : rec.blas;
  if (blasId) return blasId;
  const pos = rec.pos.attr, idx = rec.idx.attr;
  blasId = native.createBLAS({
    vertexBuffer: rec.pos.id,
    vertexCount: pos.count,
    vertexStride: pos.itemSize * pos.array.BYTES_PER_ELEMENT,
    indexBuffer: rec.idx.id,
    indexCount: rec.indexCount,
    indexFormat: indexFormat(idx.array),
    nonOpaque: alphaTest,
  });
  if (alphaTest) rec.blasAlpha = blasId; else rec.blas = blasId;
  state.blasCount++;
  // A new acceleration structure can reuse the old numeric handle. Its bounds
  // still have to reach the TLAS before the next trace, even with an identical transform.
  state.tlasForce = Math.max(state.tlasForce || 0, 1);
  state.compactIn = COMPACT_AFTER_FRAMES;
  return blasId;
}

// Frees per-geometry deform outputs and dynamic BLAS handles without dropping the mesh's bone and influence buffers.
function releaseDeformGpu(state, native, srec) {
  releaseBlas(state, native, srec);
  if (srec.posSrvId) { state.heap.delete(srec.posSrvId); native.release(srec.posSrvId); srec.posSrvId = 0; }
  if (srec.posUavId) { native.release(srec.posUavId); srec.posUavId = 0; }
  if (srec.posBufId) { native.release(srec.posBufId); srec.posBufId = 0; }
  if (srec.normSrvId) { state.heap.delete(srec.normSrvId); native.release(srec.normSrvId); srec.normSrvId = 0; }
  if (srec.normUavId) { native.release(srec.normUavId); srec.normUavId = 0; }
  if (srec.normBufId) { native.release(srec.normBufId); srec.normBufId = 0; }
  if (srec.uniBufId) { native.release(srec.uniBufId); srec.uniBufId = 0; }
  srec.posSrvHeap = 0; srec.normSrvHeap = 0;
  srec.uniInit = false; srec.deformVer = 0; srec.blasVer = 0; srec.blasAlphaVer = 0;
  srec.geom = null;
  if (srec.rec?.deforms) { srec.rec.deforms.delete(srec); srec.rec = null; }
}

// Frees all native resources owned by a deform record (skinned and / or morphing mesh) and removes it from state.deforms.
export function releaseDeformRec(state, native, srec) {
  releaseDeformGpu(state, native, srec);
  if (srec.boneBufId) {
    native.release(srec.boneBufId);
    srec.boneBufId = 0; srec.boneCap = 0; srec.boneWords = null; srec.boneUpload = null; srec.boneUploadLen = 0; srec.boneInit = false;
  }
  if (srec.inflBufId) { native.release(srec.inflBufId); srec.inflBufId = 0; srec.inflCap = 0; srec.inflWords = null; srec.inflInit = false; }
  raySource(srec.mesh).removeEventListener('dispose', srec.onDispose);
  state.deforms.delete(srec.mesh);
  const idx = state.liveDeforms.indexOf(srec);
  if (idx !== -1) {
    const last = state.liveDeforms.pop();
    if (idx < state.liveDeforms.length) state.liveDeforms[idx] = last;
  }
}

const DEFORM_UNI_BYTES = 160;   // _DeformCB: 8 header words, bindMatrix, bindMatrixInverse
const DEFORM_UNI_WORDS = DEFORM_UNI_BYTES / 4;
const DEFORM_SLOTS = 10;        // the bind slots DEFORM_HLSL reads (_bidx 0..9)

// Allocates a deform record for a skinned and / or morphing mesh and hooks its dispose listener outside syncDeformMesh to avoid V8 context allocation.
function addDeformRec(state, native, mesh) {
  const uniBuf = new ArrayBuffer(DEFORM_UNI_BYTES);
  const bindGroup = new Uint32Array(DEFORM_SLOTS);
  const srec = {
    mesh, geom: null, rec: null, vCount: 0, hasNorm: false, poseVersion: -1,
    posBufId: 0, posSrvId: 0, posSrvHeap: 0, posUavId: 0,
    normBufId: 0, normSrvId: 0, normSrvHeap: 0, normUavId: 0,
    boneCap: 0, boneBufId: 0, boneWords: null, boneUpload: null, boneUploadLen: 0, boneInit: false,
    inflCap: 0, inflBufId: 0, inflWords: null, inflInit: false,
    uniBufId: 0, uniU32: new Uint32Array(uniBuf), uniF32: new Float32Array(uniBuf), uniPrev: new Uint32Array(DEFORM_UNI_WORDS), uniInit: false,
    bindGroup, groups: [bindGroup],
    blas: 0, blasAlpha: 0, seenStamp: -1, deformVer: 0, blasVer: 0, blasAlphaVer: 0,
    blasOpts: {
      blas: 0, vertexBuffer: 0, vertexCount: 0, vertexStride: 12,
      indexBuffer: null, indexCount: 0, indexFormat: 'uint32', nonOpaque: false,
    },
    out: { blasId: 0, posHeap: 0, normHeap: 0, updated: false },
  };
  state.deforms.set(mesh, srec);
  state.liveDeforms.push(srec);
  srec.onDispose = () => releaseDeformRec(state, native, srec);
  raySource(mesh).addEventListener('dispose', srec.onDispose);
  return srec;
}

/** The skeleton's bone matrices for this frame, updated once per skeleton per frame however many meshes share it: the words the bone buffers take. */
function skeletonWords(state, skeleton, stamp) {
  let sk = state.skeletons.get(skeleton);
  if (!sk) state.skeletons.set(skeleton, sk = { stamp: -1, bm: null, srcU32: null, curU32: null, curLen: 0, savedPrev: null });
  const words = skeleton.bones.length * 16;
  if (sk.stamp !== stamp) {
    sk.stamp = stamp;
    // Restore previous boneMatrices when velocity tracking is active so Skinning.js copies true prior-frame poses.
    const hasPrev = skeleton.previousBoneMatrices !== null;
    if (hasPrev) {
      const bm0 = skeleton.boneMatrices;
      if (!sk.savedPrev || sk.savedPrev.length !== bm0.length) sk.savedPrev = new Float32Array(bm0.length);
      sk.savedPrev.set(bm0);
    }
    skeleton.update();
    const bm = skeleton.boneMatrices;
    if (sk.bm !== bm || sk.curLen !== words) {
      sk.bm = bm;
      sk.curLen = words;
      sk.srcU32 = new Uint32Array(bm.buffer, bm.byteOffset, words);
      sk.curU32 = hasPrev ? new Uint32Array(words) : sk.srcU32;
    }
    if (hasPrev) {
      if (sk.curU32 === sk.srcU32) sk.curU32 = new Uint32Array(words);
      const src = sk.srcU32, dst = sk.curU32;
      for (let k = 0; k < words; k++) dst[k] = src[k];
      bm.set(sk.savedPrev);
    } else if (sk.curU32 !== sk.srcU32) {
      sk.curU32 = sk.srcU32;
    }
  }
  return sk.curU32;
}

// Runs the deform pass (morph targets, then skinning) and builds / refits the dynamic BLAS only when bones, influences, bind matrices or geometry change.
export function syncDeformMesh(state, backend, native, draw, rec, geom, alphaTest, stamp, skinned, morphed) {
  const mesh = raySource(draw);
  let srec = state.deforms.get(draw);
  if (!srec) srec = addDeformRec(state, native, draw);
  srec.seenStamp = stamp;

  const vCount = rec.pos.attr.count;
  const hasNorm = !!(rec.norm.attr && rec.norm.attr.itemSize === 3);
  if (srec.geom !== geom || srec.vCount !== vCount || srec.hasNorm !== hasNorm || !srec.uniBufId) {
    releaseDeformGpu(state, native, srec);
    srec.geom = geom; srec.rec = rec; srec.vCount = vCount; srec.hasNorm = hasNorm;
    srec.poseVersion = -1;
    (rec.deforms ||= new Set()).add(srec);
    srec.posBufId = native.createStorageBuffer(vCount * 12, false);
    srec.posSrvId = native.createStorageView(srec.posBufId, false, 0);
    srec.posSrvHeap = heapOf(state, native, srec.posSrvId);
    srec.posUavId = native.createStorageView(srec.posBufId, true, 0);
    srec.normBufId = native.createStorageBuffer(hasNorm ? vCount * 12 : 16, false);
    srec.normSrvId = hasNorm ? native.createStorageView(srec.normBufId, false, 0) : 0;
    srec.normSrvHeap = hasNorm ? heapOf(state, native, srec.normSrvId) : 0;
    srec.normUavId = native.createStorageView(srec.normBufId, true, 0);
    srec.uniBufId = native.createBuffer(DEFORM_UNI_BYTES, 'uniform');
  }

  const u32 = srec.uniU32, f32 = srec.uniF32, prev = srec.uniPrev;
  let bonesDirty = false, inflDirty = false;
  const boneCount = skinned ? mesh.skeleton.bones.length : 0;
  if (skinned) {
    const words = boneCount * 16, bmU32 = skeletonWords(state, mesh.skeleton, stamp);
    if (!srec.boneBufId || boneCount > srec.boneCap) {
      if (srec.boneBufId) { native.release(srec.boneBufId); srec.boneBufId = 0; }
      srec.boneCap = boneCount;
      srec.boneBufId = native.createBuffer(boneCount * 64, 'structured', 64);
      srec.boneWords = new Uint32Array(boneCount * 16);
      srec.boneUpload = null;
      srec.boneUploadLen = 0;
      srec.boneInit = false;
    }
    // Cache exact bone slice because computeBoneTexture() pads skeleton.boneMatrices beyond boneCount * 16.
    if (!srec.boneUpload || srec.boneUploadLen !== words) {
      srec.boneUploadLen = words;
      srec.boneUpload = srec.boneWords.length === words ? srec.boneWords : srec.boneWords.subarray(0, words);
    }
    const bw = srec.boneWords;
    bonesDirty = !srec.boneInit;
    if (!bonesDirty) {
      for (let k = 0; k < words; k++) { if (bw[k] !== bmU32[k]) { bonesDirty = true; break; } }
    }
    if (bonesDirty) {
      srec.boneInit = false; srec.poseVersion = -1;
      for (let k = 0; k < words; k++) bw[k] = bmU32[k];
      native.writeBuffer(srec.boneBufId, 0, srec.boneUpload);
      srec.boneInit = true;
    }
    const bmEl = mesh.bindMatrix.elements, bmiEl = mesh.bindMatrixInverse.elements;
    for (let k = 0; k < 16; k++) { f32[8 + k] = bmEl[k]; f32[24 + k] = bmiEl[k]; }
  }

  // morph influences as three's uniform array holds them; morphBase as Morph.js computes it (1 for relative targets, else 1 - the influences' sum)
  const morphCount = morphed ? rec.morphCount : 0;
  let morphBase = 1;
  if (morphed) {
    if (!srec.inflBufId || morphCount > srec.inflCap) {
      if (srec.inflBufId) { native.release(srec.inflBufId); srec.inflBufId = 0; }
      srec.inflCap = morphCount;
      srec.inflBufId = native.createBuffer(morphCount * 4, 'structured', 4);
      srec.inflWords = new Float32Array(morphCount);
      srec.inflInit = false;
    }
    const inf = mesh.morphTargetInfluences, iw = srec.inflWords;
    let sum = 0;
    inflDirty = !srec.inflInit;
    for (let k = 0; k < morphCount; k++) {
      const w = inf[k];
      sum += w;
      if (iw[k] !== Math.fround(w)) { iw[k] = w; inflDirty = true; }
    }
    if (inflDirty) { srec.inflInit = false; srec.poseVersion = -1; native.writeBuffer(srec.inflBufId, 0, iw); srec.inflInit = true; }
    if (!geom.morphTargetsRelative) morphBase = 1 - sum;
  }

  const groupsX = Math.min(Math.ceil(vCount / 64), backend.device.limits.maxComputeWorkgroupsPerDimension);
  u32[0] = vCount; u32[1] = hasNorm ? 1 : 0; u32[2] = boneCount; u32[3] = morphCount;
  f32[4] = morphBase; u32[5] = morphed && rec.morphPosSrc ? 1 : 0; u32[6] = morphed && rec.morphNormSrc ? 1 : 0; u32[7] = groupsX * 64;
  let uniDirty = !srec.uniInit;
  if (!uniDirty) {
    for (let k = 0; k < DEFORM_UNI_WORDS; k++) { if (prev[k] !== u32[k]) { uniDirty = true; break; } }
  }
  if (uniDirty) {
    srec.uniInit = false; srec.poseVersion = -1;
    for (let k = 0; k < DEFORM_UNI_WORDS; k++) prev[k] = u32[k];
    native.writeBuffer(srec.uniBufId, 0, u32);
    srec.uniInit = true;
  }

  let blasId = alphaTest ? srec.blasAlpha : srec.blas;
  const needBuild = !blasId;
  const needDeform = srec.poseVersion !== rec.poseVersion;
  const curBlasVer = alphaTest ? srec.blasAlphaVer : srec.blasVer;
  const needUpdate = !needBuild && curBlasVer !== srec.deformVer;
  let updated = false;

  if (needDeform || needBuild || needUpdate) {
    if (needDeform) {
      ensureDeformPipeline(state, native);
      // slots the pass does not read for this mesh (no normal, no skin, no morph) still need a live handle: the position stream stands in
      const g = srec.bindGroup, pos = rec.pos.id;
      g[0] = srec.uniBufId;
      g[1] = pos;
      g[2] = hasNorm ? rec.norm.id : pos;
      g[3] = skinned ? rec.skinIdx.id : pos;
      g[4] = skinned ? rec.skinWgt.id : pos;
      g[5] = skinned ? srec.boneBufId : pos;
      g[6] = srec.posUavId;
      g[7] = srec.normUavId;
      g[8] = morphed ? srec.inflBufId : pos;
      g[9] = morphed ? rec.morph.id : pos;
      backend._sync();
      native.beginNode('rt.deform', 'compute');
      try {
        backend._stream.dispatch(state.deformPsoId, groupsX, Math.ceil(vCount / (groupsX * 64)), 1, 0, srec.groups, DEFORM_SLOTS);
        backend._sync();
      } finally { native.endNode(); }
      srec.poseVersion = rec.poseVersion;
      srec.deformVer++;
    }
    const idx = rec.idx.attr;
    if (needBuild) {
      blasId = native.createBLAS({
        vertexBuffer: srec.posBufId,
        vertexCount: vCount,
        vertexStride: 12,
        indexBuffer: rec.idx.id,
        indexCount: rec.indexCount,
        indexFormat: indexFormat(idx.array),
        nonOpaque: alphaTest,
        dynamic: true,
      });
      if (alphaTest) { srec.blasAlpha = blasId; srec.blasAlphaVer = srec.deformVer; }
      else { srec.blas = blasId; srec.blasVer = srec.deformVer; }
      state.blasCount++;
      updated = true;
    } else if ((alphaTest ? srec.blasAlphaVer : srec.blasVer) !== srec.deformVer) {
      const bo = srec.blasOpts;
      bo.blas = blasId;
      bo.vertexBuffer = srec.posBufId;
      bo.vertexCount = vCount;
      bo.indexBuffer = rec.idx.id;
      bo.indexCount = rec.indexCount;
      bo.indexFormat = indexFormat(idx.array);
      bo.nonOpaque = alphaTest;
      native.updateBLAS(bo);
      if (alphaTest) srec.blasAlphaVer = srec.deformVer; else srec.blasVer = srec.deformVer;
      updated = true;
    }
  }

  srec.out.blasId = blasId;
  srec.out.posHeap = srec.posSrvHeap;
  srec.out.normHeap = hasNorm ? srec.normSrvHeap : 0;
  srec.out.updated = updated;
  return srec.out;
}

// Hook once per live record. Renderer shutdown must also detach listeners from surviving assets.
export function addGeomRec(state, backend, native, geom) {
  const rec = newGeomRec();
  rec.geometry = new WeakRef(geom);
  rec.onDispose = () => disposeGeomRec(state, native, backend, rec);
  const geometries = backend.renderer._geometries;
  const source = raySource(geom);
  if (!geometries.has(source)) geometries.initGeometry(source);
  state.geoms.set(geom, rec);
  state.liveGeoms.add(rec);
  raySource(geom).addEventListener('dispose', rec.onDispose);
  return rec;
}

function newGeomRec() {
  const stream = (index = false, skin = false) => ({ index, skin, src: null, version: -1, attr: null, owned: false, copy: null, id: 0, heap: 0 });
  return {
    first: 0, indexCount: 0, indexSource: null, indexVersion: -1,
    stamp: -1, flags: 0, blas: 0, blasAlpha: 0, deforms: null, poseVersion: 0,
    colorWanted: false, uvWanted: false, skinWanted: false, morphWanted: false,
    morphPosSrc: undefined, morphNormSrc: undefined, morphCount: 0, morphVertices: 0,
    pos: stream(), norm: stream(), idx: stream(true), uv: stream(), color: stream(), skinIdx: stream(false, true), skinWgt: stream(), morph: stream(),
  };
}
/** A texture's heap index (0 = none); initTexture uploads a texture whose needsUpdate is set before its handle is read. */
