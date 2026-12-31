// Native Quality's opaque list only. Coarse reversed-Z coverage is rebuilt
// from this projection. A tile is covered by one complete convex face or
// remains unknown. Never fill gaps from adjacent bounds or previous frames.
import { Box3, BufferAttribute, FrontSide, InstancedMesh, LessEqualDepth, Matrix4, Mesh, MeshBasicMaterial,
  MeshStandardMaterial, Skeleton, SkinnedMesh, StaticDrawUsage, Vector3, Vector4, WebGPUCoordinateSystem } from 'three/webgpu';
import { advanceVelocity, ordinaryOutputs } from './motion.js';
import { hasDirectAttributes, hasInstanceInputs, individualDraw, perObjectDraw, sharedDraw } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';

import { clipRoundoff, magnitude, positionBounds, textureCallback } from './opaqueInputs.js';

const N = 16, grid = new Float64Array(N * N);
const vp = new Matrix4(), clip = new Matrix4(), bounds = new Box3();
const absView = new Matrix4(), absProjection = new Matrix4(), absVP = new Matrix4();
const corners = Array.from({ length: 4 }, () => new Vector3());
const faces = new WeakMap(), diagonal = new Vector3(), other = new Vector3(), endpoint = new Vector3();
const tile = x => Math.min(N - 1, Math.max(0, Math.floor((x + 1) * N / 2)));

function stock(a) {
  return a?.isBufferAttribute && !a.isInterleavedBufferAttribute && !a.isStorageBufferAttribute &&
    !a.isGLBufferAttribute && !a.normalized && a.usage === StaticDrawUsage && a.version === 0 &&
    a.getX === BufferAttribute.prototype.getX && a.getY === BufferAttribute.prototype.getY && a.getZ === BufferAttribute.prototype.getZ &&
    !a.updateRanges.length && a.onUploadCallback === BufferAttribute.prototype.onUploadCallback;
}

function uploadHook(g, o) {
  const base = BufferAttribute.prototype.onUploadCallback;
  if (g.index && g.index.onUploadCallback !== base) return true;
  for (const key in g.attributes) if (g.attributes[key].onUploadCallback !== base) return true;
  if (o.isInstancedMesh && (o.instanceMatrix.onUploadCallback !== base ||
      (o.instanceColor && o.instanceColor.onUploadCallback !== base) ||
      (o.previousInstanceMatrix && o.previousInstanceMatrix.onUploadCallback !== base) ||
      o.morphTexture?.onUpdate || o.previousMorphTexture?.onUpdate)) return true;
  if (o.isSkinnedMesh && (o.skeleton?.update !== Skeleton.prototype.update ||
      o.skeleton.computeBoneTexture !== Skeleton.prototype.computeBoneTexture ||
      o.skeleton.boneTexture?.onUpdate || o.skeleton.previousBoneTexture?.onUpdate)) return true;
  if (o.morphTargetInfluences)
    for (const key in g.morphAttributes) for (const a of g.morphAttributes[key])
      if (a.onUploadCallback !== base) return true;
  return false;
}

// Require all four corners of a tile inside every edge, including a
// two-pixel inset for raster precision. The minimum of an affine edge
// function on a rectangle occurs at its support corner (as in Frustum).
function covers(x, y, halfX, halfY) {
  for (let i = 0; i < 4; ++i) {
    const a = corners[i], b = corners[(i + 1) & 3];
    const dx = b.x - a.x, dy = b.y - a.y;
    if (!(dx * (y - a.y) - dy * (x - a.x) > Math.abs(dx) * halfY + Math.abs(dy) * halfX)) return false;
  }
  return true;
}

// Inspect adjacent triangle pairs once. A merged mesh may contain a large
// wall and thousands of small trim faces. Keep a bounded set by local area.
// Duplicated vertices at UV seams are shared only at identical positions.
export function wallFaces(g) {
  const pos = g.attributes.position.array, idx = g.index?.array;
  const cached = faces.get(g);
  if (cached && cached.pos === pos && cached.idx === idx && cached.pv===g.attributes.position.version && cached.iv===g.index?.version) return cached.best;
  const at = i => idx ? idx[i] : i;
  const same = (i, j) => i === j || (pos[3*i] === pos[3*j] && pos[3*i+1] === pos[3*j+1] && pos[3*i+2] === pos[3*j+2]);
  const best = [];
  const end = Math.min(idx?.length ?? pos.length / 3, 8192);
  for (let j = 0; j + 5 < end; j += 3) {
    let first = -1, last = -1;
    for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) {
      if (same(at(j + a), at(j + 3 + (b + 1) % 3)) && same(at(j + (a + 1) % 3), at(j + 3 + b))) {
        first = a; last = b;
      }
    }
    if (first < 0) continue;
    const a = at(j + (first + 1) % 3), b = at(j + (first + 2) % 3), c = at(j + first), d = at(j + 3 + (last + 2) % 3);
    diagonal.fromArray(pos, 3*a).sub(other.fromArray(pos, 3*c));
    other.fromArray(pos, 3*b).sub(endpoint.fromArray(pos, 3*d));
    const area = diagonal.cross(other).lengthSq();
    if (!(area > 0) || (best.length === 12 && area <= best[11].area)) continue;
    let i = best.length;
    while (i && best[i - 1].area < area) i--;
    best.splice(i, 0, { area, vertices: [a, b, c, d] });
    if (best.length > 12) best.pop();
  }
  faces.set(g, { pos, idx, best, pv:g.attributes.position.version, iv:g.index?.version });
  return best;
}

function stamp(g, halfX, halfY) {
  const pos = g.attributes.position;
  let written = false;
  for (const face of wallFaces(g)) {
    let left = 1, bottom = 1, right = -1, top = -1, depth = 1;
    for (let i = 0; i < 4; ++i) {
      const p = corners[i].fromBufferAttribute(pos, face.vertices[i]).applyMatrix4(clip);
      left = Math.min(left, p.x); bottom = Math.min(bottom, p.y);
      right = Math.max(right, p.x); top = Math.max(top, p.y);
      depth = Math.min(depth, p.z);
    }
    if (!(right - left > 2 / N && top - bottom > 2 / N)) continue;
    // Both triangles must face the camera and form a convex projection.
    let convex = true;
    for (let i = 0; i < 4; i++) {
      const p = corners[i], q = corners[(i+1)&3], s = corners[(i+2)&3];
      if (!((q.x-p.x)*(s.y-p.y) > (q.y-p.y)*(s.x-p.x))) { convex = false; break; }
    }
    if (!convex) continue;
    for (let y = tile(bottom); y <= tile(top); y++) for (let x = tile(left); x <= tile(right); x++) {
      const k = y * N + x;
      if (depth > grid[k] && covers((2 * x + 1) / N - 1, (2 * y + 1) / N - 1, halfX, halfY)) {
        grid[k] = depth; written = true;
      }
    }
  }
  return written;
}

function hidden() {
  const { min, max } = bounds;
  // Include a full D16 step, both transforms and raster rounding.
  const depth = max.z + 4e-5;
  for (let y = tile(min.y); y <= tile(max.y); y++) for (let x = tile(min.x); x <= tile(max.x); x++)
    if (!(grid[y * N + x] > depth)) return false;
  return true;
}

const round = new Vector4();
function precise(matrix, box, w, target) {
  if (!clipRoundoff(round, matrix, absVP, box)) return false;
  const dw = round.w, lower = w - dw;
  if (!(lower > 1e-6)) return false;
  const { min, max } = bounds;
  // |(X+dX)/(W+dW) - X/W| <= (|dX| + |X/W| |dW|) / (W-|dW|).
  // Each participant can consume half a pixel of the two-pixel inset.
  const dz = round.z + max.z * dw;
  return dz < lower * Math.min(4e-6, min.z, 1 - max.z) &&
    round.x + Math.max(-min.x, max.x) * dw < lower / target.width &&
    round.y + Math.max(-min.y, max.y) * dw < lower / target.height;
}

function project(o, box, target) {
  clip.multiplyMatrices(vp, o.matrixWorld);
  const m = clip.elements, lo = box.min, hi = box.max;
  const w = m[15] + Math.min(m[3] * lo.x, m[3] * hi.x) + Math.min(m[7] * lo.y, m[7] * hi.y) +
    Math.min(m[11] * lo.z, m[11] * hi.z);
  if (!(w > 0)) return false;
  bounds.copy(box).applyMatrix4(clip);
  const { min, max } = bounds;
  return min.z > 0 && max.z < 1 && min.x > -16 && max.x < 16 && min.y > -16 && max.y < 16 &&
    max.x >= -1 && min.x <= 1 && max.y >= -1 && min.y <= 1 && precise(o.matrixWorld, box, w, target);
}

function wallReady(r, item, camera, lights, passId) {
  const { object: o, geometry: g, material: m } = item;
  const count = (g.index ?? g.attributes.position).count;
  if (!m.depthWrite || !m.colorWrite || m.side !== FrontSide || m.alphaTest || m.alphaHash ||
      m.alphaToCoverage || m.alphaMap || (g.index && (!stock(g.index) || g.index.itemSize !== 1 ||
      !(g.index.array instanceof Uint16Array || g.index.array instanceof Uint32Array) ||
      count !== g.index.array.length)) || g.drawRange.start || g.drawRange.count < count ||
      o.matrixWorld.determinantAffine() <= 0) return false;
  const rec = r.records._find(o, m, r._currentRenderContext, lights, null, passId);
  // setAttribute can replace the position buffer without changing the
  // geometry, index, draw count or material. Wait for its first real draw.
  return rec?.cls.ok && !rec.dead && rec.pso != null && rec.ro.camera === camera &&
    rec.ro.version === m.version && rec.ro.geometry === g && rec.index === g.index &&
    rec.ro.attributes && rec.ro.attributes === rec.attributes && rec.ro.attributesId?.position === g.attributes.position.id &&
    rec.vertexCount === count && rec.instanceCount === 1 && rec.group === null &&
    rec.clipping === item.clippingContext && r.backend.get(rec.ro.pipeline).pipeline === rec.pso;
}

function coverageEngine(r, camera, scene, passId, list) {
  const pipe = r._nativeDrawing, e = pipe.secondary.engine, occ = e?.gfx?.occlusion;
  if ((list && list.length < 16) || r._nativeView !== 1 || passId != null || !pipe.policy.ranges ||
      !r.records.enabled || r.records.probe || r.backend._stream.step ||
      pipe.verify || !occ || occ._manual || occ.enabled || e.draw || e.scene !== scene || e.quality?.camera !== camera ||
      scene.overrideMaterial || !r.opaque || (list && list[0].material.transparent) || !r.reversedDepthBuffer ||
      !camera.reversedDepth || camera.coordinateSystem !== WebGPUCoordinateSystem ||
      r.logarithmicDepthBuffer || r.clippingPlanes?.length || r._precompilationState || r.backend._compileScope ||
      (list && r.backend._pendingPipelines.size)) return null;
  if (!pipe.policy.resident || pipe.policy.replay === false) {
    if (list) pipe.evidence?.skip('ranges.coverageReplay');
    return null;
  }
  return e;
}

function outputTarget(r, e, outputs, report) {
  const ctx = r._currentRenderContext, target = r.getRenderTarget();
  if (!ctx?.depth || ctx.viewport || ctx.scissor || !target?.depthBuffer || target !== e.quality.scenePass?.renderTarget ||
      !ordinaryOutputs(r, outputs) ||
      r.raytracing?.shadows || r.raytracing?.reflections || r.engineGI?.perPixel) {
    if (report) r._nativeDrawing.evidence?.skip('ranges.coverageOutputs');
    return null;
  }
  return target;
}

// No list is built for a resident view. Size thresholds and matrix
// precision checks belong to the owner of the current projection.
export function coverageTarget(r, camera, scene, passId) {
  const e = coverageEngine(r, camera, scene, passId, null);
  return e && outputTarget(r, e, r.getMRT()?.outputNodes, false);
}

// A stock draw may execute between retained packets. A callback may
// invalidate everything that follows, including existing coverage.
export function ordinaryCoverageInput(o, g, m) {
  return (o.constructor === InstancedMesh || o.constructor === Mesh || o.constructor === SkinnedMesh) &&
    (m.constructor === MeshBasicMaterial || m.constructor === MeshStandardMaterial) &&
    sharedDraw(m) && !listOf(m)?.length && !perObjectDraw(o) && hasDirectAttributes(g) &&
    !uploadHook(g, o) && !textureCallback(m) && (!m.depthWrite || (m.depthTest && m.depthFunc === LessEqualDepth));
}

function candidate(e, item) {
  const { object: o, geometry: g, material: m } = item;
  if (!ordinaryCoverageInput(o, g, m)) return null;
  if (o.isSkinnedMesh || o.morphTargetInfluences) return false;
  const instanced = o.constructor === InstancedMesh;
  const p = g.attributes.position;
  if (!instanced && !individualDraw(e, o) && item.group === null && o.geometry === g && o.material === m && o.layers.mask === 1 &&
      !hasInstanceInputs(g) && stock(p) && p.itemSize === 3 && p.array instanceof Float32Array &&
      m.depthTest && m.depthFunc === LessEqualDepth && !m.polygonOffset && !m.stencilWrite && !m.wireframe &&
      !m.displacementMap && p.count <= 8192) return positionBounds(p) || false;
  return false;
}

function staticBranch(o) {
  for (let a = o; a; a = a.parent)
    if (a.userData.static === false || a.userData.batch === false || a.isClippingGroup || a.isBundleGroup) return false;
  return true;
}

// Registration only. Store local geometry by stable slot. C++ will
// project in this view's sorted order, even after a camera change.
export function coverageWords(r, items, camera, lights, passId, slotOf) {
  const e = r._nativeDrawing.secondary.engine;
  if (!e) return null;
  let words = new Float64Array(items.length * 8), used = 0;
  for (let i = 0; i < items.length; ++i) {
    const item = items[i], box = candidate(e, item);
    if (box === null) return null;
    if (!box || !staticBranch(item.object)) continue;
    const slot = slotOf(item.object);
    if (!Number.isInteger(slot) || slot < 0 || slot > 0xffffffff) return null;
    const wall = wallReady(r, item, camera, lights, passId) ? wallFaces(item.geometry) : null;
    const need = used + 8 + (wall ? wall.length * 12 : 0);
    if (need > words.length) {
      const grown = new Float64Array(Math.max(need, words.length * 2));
      grown.set(words);
      words = grown;
    }
    words[used++] = slot;
    // Even an empty wall consumes one of the eight stamping attempts.
    words[used++] = wall ? wall.length || -1 : 0;
    box.min.toArray(words, used);
    box.max.toArray(words, used + 3);
    used += 6;
    if (!wall) continue;
    const pos = item.geometry.attributes.position.array;
    for (const face of wall) for (const index of face.vertices) {
      const k = index * 3;
      words[used++] = pos[k];
      words[used++] = pos[k + 1];
      words[used++] = pos[k + 2];
    }
  }
  return used === words.length ? words : words.subarray(0, used);
}

export function visibleOpaque(r, list, camera, scene, passId, lights) {
  const e = coverageEngine(r, camera, scene, passId, list);
  if (!e) return list;
  const pipe = r._nativeDrawing, outputs = r.getMRT()?.outputNodes;
  const target = outputTarget(r, e, outputs, true);
  if (!target) return list;
  const halfX = 1 / N + 4 / target.width, halfY = 1 / N + 4 / target.height;
  if (!magnitude(absProjection, camera.projectionMatrix) || !magnitude(absView, camera.matrixWorldInverse)) return list;
  absVP.multiplyMatrices(absProjection, absView);
  vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const stats = pipe.resident.stats;
  stats.coveragePasses++;
  grid.fill(0);
  let visible = null, covered = false, walls = 0;
  for (let i = 0; i < list.length; ++i) {
    const item = list[i], o = item.object;
    // An earlier custom draw can alter later inputs. Do not speculate
    // beyond that boundary, even if the callback removes itself.
    if (!i && !scene.backgroundNode && o === r._background?.get(scene)?.backgroundMesh && !perObjectDraw(o)) continue;
    const box = candidate(e, item);
    if (box === null) {
      pipe.evidence?.skip('ranges.coverageCallback', o);
      if (visible) for (; i < list.length; i++) visible.push(list[i]);
      break;
    }
    if (box && project(o, box, target) && staticBranch(o)) {
      if (covered) stats.coverageTests++;
      if (covered && hidden()) {
        // A mesh can move behind a wall before becoming visible again.
        // Keep Three's motion history even when no fragments could pass.
        if (outputs.velocity) advanceVelocity(r, camera, list, i, i + 1);
        visible ??= list.slice(0, i);
        stats.occluded++;
        continue;
      }
      if (walls < 8 && bounds.max.x - bounds.min.x > .25 && bounds.max.y - bounds.min.y > .25 &&
          wallReady(r, item, camera, lights, passId)) {
        walls++;
        if (stamp(item.geometry, halfX, halfY)) { covered = true; stats.coverageSources++; }
      }
    }
    if (visible) visible.push(item);
    if ((!covered && i >= 15) || (!visible && i >= 63)) return list;
  }
  return visible ?? list;
}
