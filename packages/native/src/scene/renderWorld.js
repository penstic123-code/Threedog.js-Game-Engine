import { sceneVisitor } from '../../../engine/core/scene/sceneDelta.js';
import { StepPoses } from '../../../engine/core/scene/stepPoses.js';
import { drawRoots, perObjectDraw } from '../../../engine/render/staticGeometry.js';
import { isHeldFar, rebaseFar, authoredLayerMask } from '../../../engine/render/occlusion.js';

// These owners can change masks, proxies or temporary poses without a
// structure event. Read their existing activity flags, never the contents
// of the tables. Merely enabling batching or occlusion is harmless.
function activeOwner(scene, engine) {
  if (engine?.host?.nativeFrames) return null;
  const gfx = engine?.gfx, b = gfx?.batching, q = gfx?.occlusion;
  if (!Number.isSafeInteger(b?.projectionRevision) && (drawRoots.has(scene) || b?.live?.size || b?.frozenLive?.size ||
      b?.skips?.size || (b?.root?.parent === scene && b.root.children.length))) return 'batchProxy';
  if (q?.enabled && q._items?.size) return 'queryOcclusion';
  if (gfx?.hlod?.cells?.length || gfx?.hlod?.stand?.cells?.size) return 'hlod';
  const stand = engine?.world?._v?.stand;
  if (stand?.full?.size || stand?.map?.size) return 'standIns';
  if (engine?._poses?.map?.size && !(engine._poses instanceof StepPoses)) return 'interpolatedPose';
  if (perObjectDraw(scene)) return 'sceneHook';
  return null;
}

// Journal only. SceneWorld and SceneGather keep the original and raster
// indices. A consumer missing a published batch revalidates its own mirror.
export class RenderWorld {
  constructor(scene) {
    if (!scene?.isScene || scene.parent) throw new TypeError('RenderWorld requires a root Scene');
    this.scene = scene;
    this.revision = this.rebuild = this.raster = this.content = this.edits = 0;
    this.stats = { frames: 0, edits: 0, transforms: 0, rebuilds: 0, worldReads: 0, rasterReads: 0,
      worldVisits: null, rasterVisits: null,
      rayVisits: 0, levelReads: 0, casterChecks: 0, casterReuses: 0, reason: null, fallback: null };
    this.fallback = null;
    this.owner = null;
    this.poses = new Set();
    this.next = new Set();
    this.meshEdits = new Set();
    this.nextMeshes = new Set();
    this.affected = new Set();
    this.nextAffected = new Set();
    this.handles = new WeakMap();
    this.invalidate('initial');
    const changed = o => {
      this.nextAffected.add(o);
      if (!this.reset) this.invalidate('sceneDelta', true);
    };
    this.visitor = sceneVisitor(scene, { enter: changed, leave: changed, detach: o => this.handles.delete(o) });
  }

  invalidate(reason = 'explicit', local = false) {
    if (!this.scene) throw new Error('RenderWorld disposed');
    if (!local) this.discard = true;
    this.pending = this.reset = true;
    this.reason = reason;
  }

  beginFrame() {
    if (!this.scene) throw new Error('RenderWorld disposed');
    this.visitor.sync();
    const owner = activeOwner(this.scene, this.engine);
    if (owner !== this.owner) {
      this.owner = owner;
      this.invalidate(owner || 'ownerReleased');
    }
    const s = this.stats;
    s.frames++;
    s.casterChecks = s.casterReuses = 0;
    s.worldReads = s.rasterReads = s.rayVisits = s.levelReads = 0;
    if (s.worldVisits !== null) s.worldVisits = 0;
    if (s.rasterVisits !== null) s.rasterVisits = 0;
    s.edits = s.transforms = 0;
    if (!this.pending) {
      this.fromContent = -1;
      this.affected.clear();
      return;
    }
    this.publish();
  }

  publish() {
    if (!this.pending) return;
    const s = this.stats;
    s.edits += this.edits;
    s.transforms += this.next.size;
    this.edits = 0;
    this.fromContent = -1;
    this.affected.clear();
    // Only the immediately preceding publication has a complete delta.
    // Untracked writes, owner changes and an interrupted fallback need a reset.
    if (!this.discard && !this.fallback) {
      this.fromContent = this.content;
      const spare = this.affected;
      this.affected = this.nextAffected;
      this.nextAffected = spare;
    } else this.nextAffected.clear();
    this.discard = false;
    ++this.revision;
    // A rigid pose changes world-space answers (shadows, bounds and rays)
    // but leaves the material layout and vertex streams intact.
    if (this.reset || this.contentDirty) this.content = this.revision;
    this.instanceOnly = this.contentDirty && !this.reset && !this.otherContent;
    this.otherContent = false;
    this.contentDirty = false;
    const old = this.poses;
    this.poses = this.next;
    this.next = old;
    old.clear();
    this.meshEdits.clear();
    const previous = this.meshEdits;
    this.meshEdits = this.nextMeshes;
    this.nextMeshes = previous;
    if (this.reset) {
      this.poses.clear();
      this.meshEdits.clear();
      s.rebuilds++;
      s.reason = this.reason;
      this.fallback = s.fallback = null;
      this.rebuild = this.revision;
      if (this.owner) this.block(this.owner);
    }
    if (this.reset || this.descriptors) this.raster = this.revision;
    this.pending = this.reset = this.descriptors = false;
  }

  // StepPoses writes interpolated matrices after beginFrame. Join the
  // unconsumed batch, or open one more pose-only batch for late writes.
  publishPose(object, consumedRevision) {
    if (consumedRevision === this.revision) {
      this.revision++;
      this.poses.clear();
      this.meshEdits.clear();
    }
    this.poses.add(object);
    this.stats.transforms = this.poses.size;
  }

  block(reason) {
    this.fallback ??= reason;
    this.stats.fallback = this.fallback;
  }

  // The driver can run pre-draw hooks between opening a frame and the
  // first scene pass. Never use an already-published view after a late
  // scene addition or a new writer. Retry registration at the next frame.
  checkSources() {
    this.visitor.sync();
    if (this.owner !== activeOwner(this.scene, this.engine)) this.invalidate('lateOwner');
  }

  // Quality selects managed levels and Batching installs drawRoots after
  // beginFrame. Publish their selection before the first native projection.
  // A consumer missing two versions re-registers, including earlier poses.
  projectChange(reason, reset = false, consumed = this.revision - 1) {
    // SceneWorld selects levels before reading any pose. Fold that result
    // into the batch it is about to consume, including pending mesh edits.
    if (consumed === this.revision || reset || (reason !== 'levelSelection' && this.content === this.revision)) {
      ++this.revision;
      this.poses.clear();
      this.meshEdits.clear();
    }
    this.raster = this.revision;
    // Selecting a held LOD changes projected membership. Its children
    // already have stable tree slots. Proxy replacement or recovery can
    // change the identity of the object at a slot and must retire packets.
    if (reset || reason !== 'levelSelection') {
      this.content = this.revision;
      this.fromContent = -1;
    }
    this.stats.reason = reason;
    if (reset) {
      this.stats.rebuilds++;
      this.rebuild = this.revision;
      this.fallback = this.stats.fallback = null;
    }
  }

  edit(o) {
    this.check(o);
    let h = this.handles.get(o);
    if (!h) this.handles.set(o, h = new Edit(this, o));
    return h;
  }

  check(o) {
    if (!this.scene) throw new Error('RenderWorld disposed');
    if (!o?.isObject3D) throw new TypeError('Expected Object3D');
    let root = o;
    while (root.parent && root.parent !== this.scene) root = root.parent;
    if (root !== this.scene && root.parent !== this.scene) throw new Error('Object outside RenderWorld');
    return root;
  }

  dispose() {
    if (!this.scene) return;
    this.visitor.remove();
    this.visitor = this.scene = this.engine = this.handles = null;
    this.poses.clear();
    this.next.clear();
    this.nextMeshes.clear();
    this.nextAffected.clear();
    this.affected.clear();
    this.meshEdits.clear();
    this.pending = true;
    this.block('disposed');
  }
}

function checkAttachment(parent, child) {
  if (!child?.isObject3D || child.isScene) throw new TypeError('Expected a non-scene Object3D');
  for (let p = parent; p; p = p.parent) if (p === child) throw new Error('RenderWorld hierarchy cycle');
}

class Edit {
  constructor(world, object) {
    this.world = world;
    this.object = object;
  }

  change(kind, same = false) {
    const w = this.world, o = this.object;
    const root = w.check(o);
    if (w.handles.get(o) !== this) throw new Error('Stale RenderWorld edit');
    if (same) return null;
    w.pending = true;
    w.edits++;
    // Native slot notifications already publish visibility and layer masks.
    // Advancing content here would re-install every surface and reset GI.
    if (kind !== 'pose' && !((kind==='raster' || kind==='resource') && w.engine?.host?.nativeFrames)) {
      w.contentDirty = true;
      if (kind !== 'instances') w.otherContent = true;
      if (kind === 'resource') w.nextAffected.add(o.material);
      else if (kind !== 'add') w.nextAffected.add(o);
    }
    if (kind === 'pose') w.next.add(o);
    else if (kind === 'mesh' || kind === 'instances') w.nextMeshes.add(o);
    else if (kind === 'raster') w.descriptors = true;
    else if (kind !== 'resource') w.invalidate(kind, kind === 'material' || kind === 'add' || kind === 'remove');
    // Nested placements normally wait for a bounded verification sweep.
    // Explicit edits cannot wait for that sweep. Return the authored
    // layers before applying the edit and re-use Batching's incoming set.
    const b = w.engine?.gfx?.batching;
    if (kind !== 'resource' && b?.roots?.has(root)) b.refresh(o);
    return o;
  }

  setTransform({ position, quaternion, scale }) {
    if (!this.object.matrixWorldAutoUpdate) throw new Error('Manual matrixWorld requires touch()');
    for (const v of [position, scale, quaternion]) {
      if (v !== undefined && (!Number.isFinite(v?.x) || !Number.isFinite(v.y) || !Number.isFinite(v.z)))
        throw new TypeError('Expected finite transform components');
    }
    if (quaternion !== undefined && !Number.isFinite(quaternion.w)) throw new TypeError('Expected Quaternion');
    const t = this.object;
    const o = this.change('pose', t.matrixAutoUpdate && (!position || t.position.equals(position)) &&
      (!scale || t.scale.equals(scale)) && (!quaternion || (t.quaternion.x === quaternion.x && t.quaternion.y === quaternion.y &&
        t.quaternion.z === quaternion.z && t.quaternion.w === quaternion.w)));
    if (!o) return this;
    if (position) o.position.copy(position);
    if (quaternion) o.quaternion.set(quaternion.x, quaternion.y, quaternion.z, quaternion.w);
    if (scale) o.scale.copy(scale);
    if (!o.matrixAutoUpdate) o.updateMatrix();
    return this;
  }

  setVisible(value) {
    if (typeof value !== 'boolean') throw new TypeError('Expected boolean');
    const o = this.change('raster', this.object.visible === value);
    if (o) o.visible = value;
    return this;
  }

  setLayers(mask) {
    if (!Number.isInteger(mask) || mask < -2147483648 || mask > 4294967295) throw new RangeError('Invalid layers mask');
    const o = this.change(this.object.isMesh && !this.world.engine?.host?.nativeFrames ? 'mesh' : 'raster',
      !this.object.userData.batched && (authoredLayerMask(this.object) | 0) === (mask | 0));
    if (!o) return this;
    if (isHeldFar(o)) rebaseFar(o, mask >>> 0);
    else o.layers.mask = mask >>> 0;
    return this;
  }

  setMaterial(value) {
    if (!(Array.isArray(value) ? value.every(m => m?.isMaterial) : value?.isMaterial)) throw new TypeError('Expected material');
    const o = this.change('material', this.object.material === value && !Array.isArray(value));
    if (o) o.material = value;
    return this;
  }

  setTexture(key, texture) {
    const m = this.object.material;
    if (!m?.isMaterial || typeof key !== 'string' || !(key in m) || !/^(map|[a-zA-Z]+Map)$/.test(key) ||
        !(m[key] === null || m[key]?.isTexture) || !(texture === null || texture?.isTexture))
      throw new TypeError('Expected a single material texture slot and Texture or null');
    if (!this.change('resource', m[key] === texture)) return this;
    m[key] = texture;
    m.needsUpdate = true;
    return this;
  }

  setGeometry(value) {
    if (!value?.isBufferGeometry) throw new TypeError('Expected BufferGeometry');
    const o = this.change(this.object.isMesh ? 'mesh' : 'geometry', this.object.geometry === value);
    if (!o) return this;
    o.geometry = value;
    if (o.isInstancedMesh) o.boundingBox = o.boundingSphere = null;
    return this;
  }

  setInstances(first, data) {
    const o = this.object, a = o.instanceMatrix;
    if (!o.isInstancedMesh || !(data instanceof Float32Array) || !data.length || data.length % 16 ||
        !Number.isSafeInteger(first) || first < 0 || first + data.length / 16 > a.count || !data.every(Number.isFinite))
      throw new RangeError('Expected an in-bounds range of finite Float32 matrices');
    this.change('instances');
    let start = first * 16, end = start + data.length;
    a.array.set(data, start);
    // Hidden instances may not upload for many frames. Keep repeated
    // writes to the same range bounded and preserve disjoint ranges.
    const ranges = a.updateRanges;
    let merged;
    for (let i = ranges.length - 1; i >= 0; --i) {
      const r = ranges[i];
      if (r.start > end || r.start + r.count < start) continue;
      start = Math.min(start, r.start);
      end = Math.max(end, r.start + r.count);
      if (merged) ranges.splice(i, 1);
      else merged = r;
    }
    if (merged) {
      merged.start = start;
      merged.count = end - start;
    } else a.addUpdateRange(start, data.length);
    a.needsUpdate = true;
    o.boundingBox = o.boundingSphere = null;
    return this;
  }

  touch() { this.change('touch'); return this; }
  add(child) {
    checkAttachment(this.object, child);
    if (child.parent) this.world.check(child);
    const parent = this.change('add', child.parent === this.object);
    if (parent) parent.add(child);
    return this;
  }
  setParent(parent) {
    this.world.check(parent);
    checkAttachment(parent, this.object);
    const child = this.change('parent', this.object.parent === parent);
    if (!child) return this;
    parent.add(child);
    return this.world.edit(child);
  }
  remove() {
    if (this.object === this.world.scene) throw new Error('Cannot remove RenderWorld root');
    const o = this.change('remove');
    this.world.handles.delete(o);
    o.removeFromParent();
    return this;
  }
}
