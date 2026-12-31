// Three owns Object3D and its writable Matrix4s. Only the renderer's
// default update is redirected, never Object3D.prototype or a game method.
import { Object3D, Camera, SkinnedMesh, Skeleton, AttachedBindMode, DetachedBindMode, Matrix4, Vector3, Quaternion, Material } from 'three/webgpu';
import { notePatch, patchOn } from '../../../engine/core/scene/threePatches.js';
import { isLevelHeld } from '../../../engine/core/assets/assetLod.js';
import { activeGuideHandler } from '../../../engine/render/backend.js';
import { readyWorldUpdate, perObjectDraw, drawRoots, hasDrawNodes } from '../../../engine/render/staticGeometry.js';
import { native } from '../addon.js';
import { SceneTree } from './gather.js';
import { matchesMatrix } from './resident.js';
import { StepInputs } from './stepInputs.js';

const { updateMatrixWorld, updateMatrix, onBeforeRender, onAfterRender, traverseVisible } = Object3D.prototype;
const { compose, multiplyMatrices, copy, fromArray, toArray } = Matrix4.prototype;
const cameraWorld = Camera.prototype.updateMatrixWorld, skinWorld = SkinnedMesh.prototype.updateMatrixWorld;
const AUTO = 1, WORLD = 2, DIRTY = 4, PIVOT = 8, CAMERA = 16, SKIN = 32;
const HELD = 64; // JS ancestry only. ResidentWorld consumes the low six bits.
const position = new Vector3(), scale = new Vector3(), rotation = new Quaternion();

function customMaterial(m) {
  return !m || m.onBeforeRender !== Material.prototype.onBeforeRender ||
    m.onBeforeCompile !== Material.prototype.onBeforeCompile || m.isNodeMaterial || hasDrawNodes(m);
}

// Inspect only at registration. Mutable engine-generated proxies and
// callbacks still need the writable Three synchronization path.
function blockingReason(o, batching) {
  if (drawRoots.has(o) && !Number.isSafeInteger(batching?.projectionRevision)) return 'batchProxy';
  if (o.isBatchedMesh || o.animations?.length || (o.isSkinnedMesh &&
      (o.constructor !== SkinnedMesh || o.skeleton?.update !== Skeleton.prototype.update ||
       o.computeBoundingSphere !== SkinnedMesh.prototype.computeBoundingSphere))) return 'dynamicHierarchy';
  if (o.isCamera && o.children.length) return 'cameraChildren';
  if (o.isLight && o.children.length) return 'lightChildren';
  if (perObjectDraw(o) || o.traverseVisible !== traverseVisible) return 'objectHook';
  const m = o.material;
  if (m && (Array.isArray(m) ? m.some(customMaterial) : customMaterial(m))) return 'materialHook';
  return null;
}

function samePose(poses, k, p, q, s, v) {
  return Object.is(p.x, poses[k]) && Object.is(p.y, poses[k+1]) && Object.is(p.z, poses[k+2]) &&
    Object.is(q._x, poses[k+3]) && Object.is(q._y, poses[k+4]) && Object.is(q._z, poses[k+5]) && Object.is(q._w, poses[k+6]) &&
    Object.is(s.x, poses[k+7]) && Object.is(s.y, poses[k+8]) && Object.is(s.z, poses[k+9]) &&
    (v === null || (Object.is(v.x, poses[k+10]) && Object.is(v.y, poses[k+11]) && Object.is(v.z, poses[k+12])));
}

// The two stock overrides only derive additional matrices after the ordinary
// world update. Camera.js excludes scale, including a scaled glTF parent.
function updateInverse(o, flags) {
  if (flags & CAMERA) {
    const m = o.matrixWorld, view = o.matrixWorldInverse;
    m.decompose(position, rotation, scale);
    if (scale.x === 1 && scale.y === 1 && scale.z === 1) view.copy(m).invert();
    else view.compose(position, rotation, scale.set(1, 1, 1)).invert();
  } else {
    o.bindMatrixInverse.copy(o.bindMode === AttachedBindMode ? o.matrixWorld : o.bindMatrix).invert();
  }
}

notePatch('native-scene-world', 'Use a one-shot Scene.updateMatrixWorld during ordinary Native renders. Restore the original before updating matrices and running callbacks.',
  () => {}, { scope: 'engine renderer', lost: 'Three updates the world transforms instead of the native hierarchy pass.' });

export function canUpdateWorld(scene) {
  return scene.isScene === true && scene.parent === null && scene.updateMatrixWorld === updateMatrixWorld &&
    !Object.hasOwn(scene, 'updateMatrixWorld') && Object.isExtensible(scene) && patchOn('native-scene-world');
}

export class SceneWorld {
  constructor(stats, detached, db) {
    this.db = db;
    db.world = this;
    this.stats = stats;
    this.tree = new SceneTree(true, detached);
    this.flags = new Uint32Array(0);
    this.visits = Uint32Array.of(0xffffffff);
    this.registration = -1;
    this.contractRevision = -1;
    this.frameInputs = new Set();
    this.skins = new Set();
    this.stepInputs = new StepInputs();
    this.levels = [];
    const world = this;
    this.once = function (force) {
      world.restore(this);
      if (!world.update(this, force)) updateMatrixWorld.call(this, force);
    };
  }

  // Install only for the duration of Renderer.render's prologue. Using the
  // exact upstream call site keeps inspection, camera updates and nested
  // renders in order. Do not undo a method installed by a project hook.
  intercept(scene) {
    Object.defineProperty(scene, 'updateMatrixWorld', { configurable: true, writable: true, value: this.once });
  }

  restore(scene) {
    if (scene.updateMatrixWorld === this.once) delete scene.updateMatrixWorld;
  }

  update(scene, force = false) {
    const timer = this.db.pool.timer;
    if (!timer) return this.sync(scene, force);
    const previous = timer.enter('world');
    try { return this.sync(scene, force); } finally { timer.enter(previous); }
  }

  _projection(c, batching) {
    const version = batching?.projectionRevision;
    const filtered = batching?.skipping ? batching.skips?.size ?? 0 : 0;
    const changed = this.batchVersion !== version || this.filtered !== filtered || this.batching !== batching;
    this.batchVersion = version;
    this.filtered = filtered;
    this.batching = batching;
    if (this.contract !== c) return;
    if (c.fallback !== 'unmanagedLOD' && (c.fallback || this.contractRevision < c.rebuild)) return;
    let selection = false;
    for (const entry of this.levels) {
      const { lod, visible } = entry;
      c.stats.levelReads++;
      if (!isLevelHeld(lod)) {
        c.block('unmanagedLOD');
        return;
      }
      const index = lod.getCurrentLevel();
      c.stats.levelReads += lod.levels.length;
      if (entry.index !== index || visible.length !== lod.levels.length) selection = true;
      entry.index = index;
      visible.length = lod.levels.length;
      for (let i = 0; i < visible.length; ++i) {
        const v = lod.levels[i].object.visible;
        if (visible[i] !== v) selection = true;
        visible[i] = v;
      }
    }
    if (c.fallback) c.projectChange('managedLOD', true);
    else if (changed || selection) c.projectChange(changed ? 'batchProxy' : 'levelSelection', false, this.contractRevision);
  }

  sync(scene, force) {
    const tree = this.tree;
    const db = this.db, c = db.contract;
    const frames = !!c?.engine?.host?.nativeFrames;
    const batching = frames ? null : c?.engine?.gfx?.batching;
    if (c && c.scene === scene) {
      c.checkSources();
      if (c.pending && !c.reset) c.publish();
      if (!frames && !c.pending) this._projection(c, batching);
    }
    const active = c && c.scene === scene && !c.pending && !c.fallback;
    const fresh = this.registration !== tree.rebuilds || tree.nodes[0] !== scene ||
      (active && (this.contract !== c || this.contractRevision < c.rebuild || this.contractRevision < c.revision - 1));
    if (fresh) {
      // A sliced margin walk may still own unvisited siblings. Preserve
      // those references only when registration interrupts a live slice.
      if (this.marginIndex?.pending) this.marginIndex.nodes = tree.nodes.slice();
      this.marginIndex = null;
      tree.sync(scene);
    }
    const { nodes, parents, links } = tree, n = nodes.length;
    // A failed validation or a throwing getter may leave partially updated
    // staging arrays. Re-register before using them or binding their slots.
    this.registration = -1;
    if (this.flags.length < n) {
      const cap = links.length / 3;
      this.flags = new Uint32Array(cap);
      this.changes = new Uint32Array(cap);
      this.repairs = new Uint32Array(cap);
      this.poses = new Float64Array(cap * 16);
      this.local = new Float64Array(cap * 16);
      this.world = new Float64Array(cap * 16);
    }
    if (fresh) {
      this.slots = new WeakMap();
      if (active) {
        if (!this.marginRuns || this.marginRuns.length < n) this.marginRuns = new Uint32Array(links.length / 3);
        this.marginIndex = { nodes, links, slots: this.slots, runs: this.marginRuns, pending: 0 };
      }
      this.frameInputs.clear();
      this.skins.clear();
      this.stepInputs.animated.clear();
      this.levels.length = 0;
      tree.uploaded = -1;
    }
    const { flags, poses, local, world, changes, repairs } = this;
    const sparse = !fresh && native.residentWorldSlots === true;
    // A ray table subscribes only after a successful import. A different
    // registration cannot acknowledge its pending mesh identities.
    if (!active || fresh) this.rayChanges = null;
    const partial = active && sparse && !force;
    const steps = active && !fresh ? this.stepInputs.sync(c.engine?._poses, this, false) : null;
    let reads = n;
    if (partial) {
      reads = 0;
      const edits = this.contractRevision === c.revision ? null : c.poses;
      for (const o of this.frameInputs) if (!edits?.has(o)) {
        const i = this.slots.get(o);
        if (i !== undefined && !steps.has(i)) changes[reads++] = i;
      }
      for (const i of steps) if (!edits?.has(nodes[i]) && !this.stepInputs.idle(c.engine?._poses, nodes[i]))
        changes[reads++] = i;
      if (edits) for (const o of edits) {
        const i = this.slots.get(o);
        if (i === undefined) return this.sync(scene, force);
        changes[reads++] = i;
      }
      if (reads > 1) changes.subarray(0, reads).sort();
    }
    if (c) c.stats.worldReads += reads;
    let count = 0, pending = 0, runStart = -1;
    // Three fields stay writable. Detect edits without observing setters or
    // patching Vector3/Quaternion. Nothing public is written until all nodes
    // pass the compatibility checks.
    for (let j = 0; j < reads; j++) {
      // The output prefix can never overtake the sorted input.
      const i = partial ? changes[j] : j;
      // Validate the old breadth-first slot while reading its pose. On a
      // structural edit discard the staged prefix. registration is already
      // invalid, so the single retry always takes the full registration path.
      if (!fresh && !partial && !tree.sameBranch(i)) return this.sync(scene, force);
      const o = nodes[i], a = o.matrix, b = o.matrixWorld;
      if (fresh && c && !frames && o.isLOD) {
        const held = isLevelHeld(o);
        this.levels.push({ lod: o, index: held ? o.getCurrentLevel() : -1,
          visible: held ? o.levels.map(l => l.object.visible) : [] });
        if (!held) c.block('unmanagedLOD');
      }
      if (fresh && active && !c.fallback) {
        const reason = frames ? null : blockingReason(o, batching);
        if (reason) c.block(reason);
        if (o.isSkinnedMesh) this.skins.add(o);
        if (o.isSkinnedMesh || o.isBone || o.morphTargetInfluences) this.stepInputs.animate(i, parents);
        // A non-casting leaf consumes exactly one visit even when hidden.
        // Record only run lengths in the original breadth-first slots.
        if (links[3*i+1] || (o.isMesh && o.castShadow)) {
          this.marginRuns[i] = 0;
          runStart = -1;
        } else {
          if (runStart < 0 || parents[i] !== parents[i-1]) runStart = i;
          this.marginRuns[runStart] = i - runStart + 1;
        }
        // The shadow controller and pooled lights update these poses
        // before drawing. Targets may live outside the rendered scene.
        if (!frames && (o.isCamera || o.isLight)) this.frameInputs.add(o);
        if (!frames && o.isLight && o.target?.constructor === Object3D && !o.target.children.length) this.frameInputs.add(o.target);
      }
      let f = o.matrixWorldNeedsUpdate || (i === 0 && force) ? DIRTY : 0;
      const update = o.updateMatrixWorld;
      const underHold = i && (flags[parents[i]] & HELD);
      const heldRoot = update !== updateMatrixWorld && readyWorldUpdate(o, update);
      // A held root can skip its children. Three must preserve a pending
      // child edit (including the dirty flag) until a forced parent walk.
      if (underHold || heldRoot) f |= HELD;
      else if (update === cameraWorld && o.isCamera) f |= CAMERA;
      else if (update === skinWorld && o.isSkinnedMesh &&
          (o.bindMode === AttachedBindMode || o.bindMode === DetachedBindMode)) f |= SKIN;
      if ((update !== updateMatrixWorld && !heldRoot && !(f & (CAMERA | SKIN))) ||
          ((f & HELD) && (o.matrixAutoUpdate || (underHold && (f & DIRTY)))) || o.updateMatrix !== updateMatrix ||
          (i && o.parent !== nodes[parents[i]]) || a.compose !== compose || b.multiplyMatrices !== multiplyMatrices ||
          b.copy !== copy || a.fromArray !== fromArray || b.fromArray !== fromArray ||
          a.toArray !== toArray || b.toArray !== toArray || a === b) {
        db.pool.skip(i && o.parent !== nodes[parents[i]] ? 'hierarchy' : 'customTransform', o);
        c?.block('customTransform');
        this.stats.worldFallback++;
        return false;
      }
      const k = i * 16;
      if (fresh) this.slots.set(o, i);
      if (o.matrixWorldAutoUpdate === true) f |= WORLD;
      // draw() also sets DIRTY on repeated identical blends. Honor the
      // forced update but publish only a real change to a tracked pose.
      let changed = fresh || ((f & DIRTY) !== 0 && !steps?.has(i));
      if (o.matrixAutoUpdate) {
        f |= AUTO;
        const p = o.position, q = o.quaternion, s = o.scale, v = o.pivot;
        if (v !== null) f |= PIVOT;
        if (changed || ((flags[i] ^ f) & ~DIRTY) || !samePose(poses, k, p, q, s, v)) {
          poses[k] = p.x; poses[k+1] = p.y; poses[k+2] = p.z;
          poses[k+3] = q._x; poses[k+4] = q._y; poses[k+5] = q._z; poses[k+6] = q._w;
          poses[k+7] = s.x; poses[k+8] = s.y; poses[k+9] = s.z;
          if (v !== null) { poses[k+10] = v.x; poses[k+11] = v.y; poses[k+12] = v.z; }
          changed = true;
        }
      } else if (changed || ((flags[i] ^ f) & ~DIRTY) || !matchesMatrix(a.elements, poses, k)) {
        a.toArray(poses, k);
        changed = true;
      }
      if ((f & (AUTO | WORLD)) !== (AUTO | WORLD) && (changed || !matchesMatrix(b.elements, world, k))) {
        b.toArray(world, k);
        changed = true;
      }
      if (steps?.has(i)) {
        this.stepInputs.sample(c.engine?._poses, o);
        if (changed) c.publishPose(o, this.contractRevision);
      }
      if (f & DIRTY) changed = true;
      if (changed) {
        flags[i] = f;
        changes[count++] = i;
      }
      // A direct edit of an automatic matrix need not touch any pose.
      // Verify it while the object is in hand, without publishing edits
      // if a later incompatible node forces the ordinary Three update.
      if (sparse && (changed || (f & (CAMERA | SKIN)) ||
          ((f & AUTO) && (!matchesMatrix(a.elements, local, k) ||
            ((f & WORLD) && !matchesMatrix(b.elements, world, k)))))) repairs[pending++] = i;
    }
    const computed = count ? native.sceneWorld(db.handle, n, fresh ? links : null, changes, count, flags, poses, local, world, sparse, this.visits) : 0;
    if (count) {
      db.revision++;
      if (c && this.visits[0] !== 0xffffffff) c.stats.worldVisits += this.visits[0];
    }
    // Merge local fixes with C++'s ordered result in the input buffer.
    // A child can have a new world even with no change to its own pose.
    let fix = 0, done = 0, visits = 0;
    const rayChanges = this.rayChanges;
    while (sparse ? fix < pending || done < computed : visits < n) {
      let i = visits++;
      let derived = !sparse;
      if (sparse) {
        const a = fix < pending ? repairs[fix] : n, b = done < computed ? changes[done] : n;
        i = Math.min(a, b);
        if (i === a) ++fix;
        if (i === b) { ++done; derived = true; }
      }
      const f = flags[i], o = nodes[i], k = i * 16;
      // Share C++'s actual changed descendants. A manual world matrix
      // can arrive via the repair input without a computed product.
      if (rayChanges && (derived || !(f & WORLD)) && o.isMesh) rayChanges.add(o);
      if ((f & AUTO) && !matchesMatrix(o.matrix.elements, local, k)) o.matrix.fromArray(local, k);
      if ((f & WORLD) && !matchesMatrix(o.matrixWorld.elements, world, k)) o.matrixWorld.fromArray(world, k);
      if (o.matrixWorldNeedsUpdate) o.matrixWorldNeedsUpdate = false;
      if (f & (CAMERA | SKIN)) updateInverse(o, f);
      if (this.derived && (derived || !(f & WORLD))) this.derived(o);
    }
    this.registration = tree.rebuilds;
    if (fresh) this.stepInputs.sync(active && !c.fallback ? c.engine?._poses : null, this, true);
    this.stepSource = active && this.stepInputs.slots.size ? c.engine?._poses : null;
    this.heldCount = this.stepSource?.held.length ?? 0;
    const renderer = this.stepSource && c.engine?.renderer;
    const draw = renderer?.getRenderObjectFunction?.();
    this.customDraw = !!draw && !activeGuideHandler(renderer, scene, draw);
    this.contract = c;
    this.contractRevision = active && !c.fallback && !c.pending ? c.revision : -1;
    if (fresh) db.stats.registrations++;
    db.stats.nodes += n;
    db.stats.transforms += count;
    db.stats.computed += computed;
    db.stats.jsWorldApplies += visits;
    this.stats.reusedWorlds += n - computed;
    this.stats.worlds++;
    this.stats.worldNodes += n;
    return true;
  }

  // Call directly after a successful update, before any game callbacks.
  visible(visit) {
    const tree = this.tree, { nodes, order } = tree;
    const c = this.db.contract;
    const active = c && c === this.contract && !c.pending && !c.fallback && this.contractRevision === c.revision;
    tree.changed = 0;
    if (!active || tree.uploaded < 0 || this.visibleRevision < c.raster) {
      this.visibleRevision = -1;
      for (let i = 0; i < nodes.length; i++) {
        if (nodes[i].traverseVisible !== traverseVisible) {
          tree.uploaded = -1;
          this.db.pool.skip('customTraversal', nodes[i]);
          return false;
        }
        tree.role(i, nodes[i].visible === false ? 0 : 6);
      }
      if (active) this.visibleRevision = c.revision;
    }
    const n = tree.project(this.db);
    if (c) c.stats.rayVisits += n;
    for (let k = 0; k < n; k++) visit(nodes[order[k * 2]]);
    this.stats.rayWalks++;
    return true;
  }

  // AO may have executed callbacks. A missing/reordered child, a custom
  // transform or an animation invalidates reuse, even under a hidden parent.
  canReuse(scene, pairedGuide = false) {
    // A direct Three update may not have registered any poses. A plain
    // position/quaternion edit doesn't set matrixWorldNeedsUpdate either.
    if (this.registration !== this.tree.rebuilds || this.tree.nodes[0] !== scene) return false;
    const c = this.db.contract;
    const { nodes, parents } = this.tree;
    const active = c && c === this.contract && !c.pending && !c.fallback && this.contractRevision === c.revision;
    if (active) {
      c.checkSources();
      if (c.pending || !this.stepInputs.matches(c.engine?._poses)) return false;
    }
    if (active && !this.stepInputs.slots.size) return true;
    // Only ScenePass can establish the same synchronous guide/main pair.
    // Registration excludes scene/object/material hooks. Recheck late
    // owners and writes, and never cross undraw or a custom draw function.
    if (active && pairedGuide && !this.customDraw) {
      return this.stepSource === c.engine?._poses && this.heldCount === (this.stepSource?.held.length ?? 0);
    }
    const reusable = i => {
      if (!this.tree.sameBranch(i)) return false;
      const o = nodes[i], k = i * 16;
      const update = o.updateMatrixWorld;
      if ((update !== updateMatrixWorld && !readyWorldUpdate(o, update)) || o.updateMatrix !== updateMatrix ||
          o.onBeforeRender !== onBeforeRender || o.onAfterRender !== onAfterRender ||
          o.matrixWorldNeedsUpdate || (o.isLOD && !isLevelHeld(o)) || o.isSkinnedMesh || o.isBone ||
          (i && o.parent !== nodes[parents[i]])) return false;
      const flags = (o.matrixAutoUpdate ? AUTO | (o.pivot !== null ? PIVOT : 0) : 0) |
        (o.matrixWorldAutoUpdate === true ? WORLD : 0);
      if (((this.flags[i] ^ flags) & ~(DIRTY | HELD)) ||
          ((flags & AUTO) && !samePose(this.poses, k, o.position, o.quaternion, o.scale, o.pivot)) ||
          !matchesMatrix(o.matrix.elements, flags & AUTO ? this.local : this.poses, k) ||
          !matchesMatrix(o.matrixWorld.elements, this.world, k)) return false;
      return true;
    };
    if (active) {
      for (const i of this.stepInputs.slots) {
        c.stats.worldReads++;
        if (!reusable(i)) return false;
      }
    } else {
      for (let i = 0; i < nodes.length; i++) if (!reusable(i)) return false;
    }
    return true;
  }
}
