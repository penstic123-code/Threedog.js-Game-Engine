// Baked mesh pairs are the only implicit source of lower detail. In
// particular matching material, bounding sphere or name proves nothing.
// Clones and InstancedMeshes retaining the exact geometry inherit the pair.
import { InstancedMesh, Mesh, Object3D, MeshBasicMaterial, MeshStandardMaterial, Matrix4, Sphere } from 'three/webgpu';
import { hasDirectAttributes, individualDraw, perObjectDraw, sharedDraw, staticFlag } from '../../../engine/render/staticGeometry.js';
import { authoredLayerMask } from '../../../engine/render/occlusion.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { projectedDiameter, lensScale, levelAttributes, sameLevelAttributes, levelMatrix } from '../../../engine/core/assets/assetLod.js';

const levels = new WeakMap();
const sphere = new Sphere(), matrix = new Matrix4();
const size = g => g.index?.count ?? g.attributes.position?.count ?? 0;
const clean = g => g.drawRange.start === 0 && g.drawRange.count >= size(g) &&
  !g.isInstancedBufferGeometry && !g.indirect && !g.morphAttributes.position && !g.morphAttributes.normal;

// The file provider pairs mesh slots, not arbitrary runtime attachments.
// A low part cannot substitute a detached part, a hidden group or a
// per-object draw/ray policy. Keep the complete level in those cases.
function matchingParts(engine, o, parts, layout, index, hold) {
  const node = layout.nodes[index++];
  if (!node || node.children !== o.children.length || !o.matrixWorldAutoUpdate ||
      (o.matrixAutoUpdate && o.updateMatrix !== Object3D.prototype.updateMatrix) ||
      o.updateMatrixWorld !== Object3D.prototype.updateMatrixWorld ||
      !node.local.equals(levelMatrix(o)) || o.userData.static === false || o.isClippingGroup || o.isBundleGroup) return -1;
  if (o.isMesh) {
    if (parts[node.slot] !== o || o.constructor !== Mesh || authoredLayerMask(o) !== 1 ||
        individualDraw(engine, o) || node.geometry !== o.geometry?.id ||
        !unchanged(o.geometry, layout.attributes.get(o.geometry)) ||
        o.morphTargetInfluences || (Array.isArray(o.material) ? !o.material.every(sharedDraw) : !sharedDraw(o.material))) return -1;
  } else if (node.slot !== -1 || (!o.visible && index!==1) || o.isLOD || o.isLine || o.isPoints || o.isSprite || o.isLight) return -1;
  for (const child of o.children) {
    index = matchingParts(engine, child, parts, layout, index, hold);
    if (index < 0) return -1;
  }
  if (hold) hold(o);
  return index;
}

export function canDisplayLevel(engine, root, active, { full, low, source, reduced }, hold) {
  return source?.mesh === full.length && reduced?.mesh === low.length &&
    matchingParts(engine, active, low, reduced, 0, null) === reduced.nodes.length &&
    matchingParts(engine, root, full, source, 0, hold) === source.nodes.length;
}

// Only provider-owned pairs share state. A hand-authored THREE.LOD may
// intentionally use an entirely different material, topology and visibility.
export function admitBakedLevel(engine,lod,parts) {
  const root=lod.levels[0].object;
  for (let i=1;i<lod.levels.length;i++) {
    const active=lod.levels[i].object, match=lod._nativePairs.get(active);
    if (!match || !canDisplayLevel(engine,root,active,match,null)) return false;
  }
  for (let i=1;i<lod.levels.length;i++) {
    const {full,low}=lod._nativePairs.get(lod.levels[i].object);
    for (let j=0;j<low.length;j++) {
      const a=full[j],b=low[j];
      b.material=a.material;
      b.visible=a.visible;
      b.castShadow=a.castShadow;
      b.receiveShadow=a.receiveShadow;
      b.frustumCulled=a.frustumCulled;
      b.renderOrder=a.renderOrder;
    }
  }
  for (const entry of lod.levels) entry.object.traverse(o=>parts.add(o));
  return true;
}

function unchanged(g, refs) {
  return !!refs && hasDirectAttributes(g) && clean(g) && sameLevelAttributes(g, refs);
}

function invalidate() {
  this.valid = false;
  this.highAttrs = this.lowAttrs = null;
  this.high.deref()?.removeEventListener('dispose', this.release);
  this.low.deref()?.removeEventListener('dispose', this.release);
}

// Called once on the provider's own templates. The provider, not this
// lookup, owns the geometries. Do not keep the level alive after release.
export function pairDetail(full, reduced) {
  if (full.length !== reduced.length) return;
  for (let i = 0; i < full.length; i++) {
    const src = full[i], dst = reduced[i], a = src.geometry, b = dst.geometry;
    if (!a || !b || !a.attributes.position || !b.attributes.position || src.isSkinnedMesh || dst.isSkinnedMesh ||
        !src.matrix.equals(dst.matrix) || !clean(a) || !clean(b) || !size(b) || size(b) >= size(a)) continue;
    if (levels.has(a)) {
      // A shared source with ambiguous replacements has no safe proxy.
      const old = levels.get(a);
      if (old && old.low.deref() !== b) { old.release(); levels.set(a, null); }
      continue;
    }
    const names = Object.keys(a.attributes);
    if (!names.every(key => b.attributes[key]?.itemSize === a.attributes[key].itemSize)) continue;
    const highAttrs = levelAttributes(a), lowAttrs = levelAttributes(b);
    if (!highAttrs || !lowAttrs) continue;
    const record = { high: new WeakRef(a), low: new WeakRef(b), highAttrs, lowAttrs, valid: true };
    record.release = invalidate.bind(record);
    a.addEventListener('dispose', record.release);
    b.addEventListener('dispose', record.release);
    levels.set(a, record);
  }
}

export function hasDetailPair(g) {
  return levels.get(g)?.valid === true;
}

export function detailGeometry(g) {
  const pair = levels.get(g);
  if (!pair?.valid) return null;
  const low = pair.low.deref();
  return low && unchanged(g, pair.highAttrs) && unchanged(low, pair.lowAttrs) ? low : null;
}

// A sparse stand of trees can fill the whole viewport while each tree is
// small. Check the largest copy without splitting or rewriting the batch.
// Bound the perspective walk. Orthographic size only depends on scale.
function smallInView(o, camera, height) {
  const source = o.geometry.boundingSphere;
  const bounds = o.isInstancedMesh ? o.boundingSphere : source;
  const lens = lensScale(camera);
  if (bounds && projectedDiameter(camera, sphere.copy(bounds).applyMatrix4(o.matrixWorld), height, lens) < 384) return true;
  if (!source || !o.isInstancedMesh || !o.count || o.count > 256 || o.count > o.instanceMatrix.count) return false;
  const data = o.instanceMatrix.array;
  if (!(data instanceof Float32Array) || data.length < o.count * 16) return false;
  for (let i = 0; i < o.count; ++i) {
    matrix.fromArray(data, i * 16).premultiply(o.matrixWorld);
    sphere.copy(source).applyMatrix4(matrix);
    if (!(projectedDiameter(camera, sphere, height, lens) < 384)) return false;
  }
  return true;
}

// Borrow attributes but never dispatch an InstancedMesh.dispose() on them.
// The renderer must drop only its proxy RenderObjects at the frame boundary.
export class DetailDraws {
  constructor() {
    this.entries = new Map();
    this.retired = [];
  }

  retire(frame) {
    for (const mesh of this.retired) Object3D.prototype.dispose.call(mesh);
    this.retired.length = 0;
    for (const [o, entry] of this.entries) {
      if (entry.frame >= frame - 1) continue;
      Object3D.prototype.dispose.call(entry.mesh);
      this.entries.delete(o);
    }
  }

  select(r, schedule, o, camera, scene, group) {
    if (group || !hasDetailPair(o.geometry) || scene !== schedule.engine?.scene ||
        (o.constructor !== Mesh && o.constructor !== InstancedMesh) ||
        o.morphTargetInfluences || o.morphTexture || perObjectDraw(o) || staticFlag(o) === false ||
        r.backend._compileScope || r._currentRenderBundle || r._precompilationState ||
        !r.records.enabled || r.records.probe || r._nativeDrawing.verify || r.backend._stream.step) return o;
    const m = o.material;
    if ((m?.constructor !== MeshBasicMaterial && m?.constructor !== MeshStandardMaterial) ||
        !sharedDraw(m) || m.displacementMap || m.alphaHash || m.wireframe || listOf(m)?.length) return o;
    const low = detailGeometry(o.geometry);
    if (!low) return o;
    schedule.lastLOD = r.info.frame;
    if (schedule.level < 2 || !schedule.adaptive || r.getMRT()) return o;
    const height = r.getRenderTarget()?.height;
    if (!height || !smallInView(o, camera, height)) return o;
    let entry = this.entries.get(o);
    if (!entry || entry.mesh.geometry !== low || entry.mesh.material !== m ||
        (o.isInstancedMesh && (entry.mesh.instanceMatrix !== o.instanceMatrix || entry.mesh.instanceColor !== o.instanceColor))) {
      if (entry) this.retired.push(entry.mesh);
      const mesh = o.isInstancedMesh ? new InstancedMesh(low, m, 0) : new Mesh(low, m);
      if (o.isInstancedMesh) {
        mesh.instanceMatrix = o.instanceMatrix;
        mesh.instanceColor = o.instanceColor;
      }
      entry = { mesh, frame: -1 };
      this.entries.set(o, entry);
    }
    const mesh = entry.mesh;
    entry.frame = r.info.frame;
    mesh.count = o.count;
    mesh.receiveShadow = o.receiveShadow;
    mesh.castShadow = o.castShadow;
    mesh.frustumCulled = o.frustumCulled;
    mesh.layers.mask = o.layers.mask;
    mesh.matrixWorld.copy(o.matrixWorld);
    r.frame.views.detailDraws++;
    return mesh;
  }
}
