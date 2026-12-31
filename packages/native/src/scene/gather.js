// JS 保留 Three 身份和可写字段的镜像。C++ 持有跨帧的场景、矩阵、绘制记录和包围体，按相机投影。
// 同一次最外层 render 里嵌套的 render（PassNode 的场景 pass、AO 预 pass、每个阴影 pass）复用这一份，所以树只走一遍、剔除和 z 每个 pass 在 C++ 里算；
// 哪些 render 共用一份由 NativeDrawingPipeline 判（renderer 的 render 深度与纪元）。
// 走树的规则照搬 three StandardDrawingPipeline.project：visible = false 整棵子树跳过；layers 不在这里判（每个 pass 的相机不同，C++ 判）；
// Group 记成一条 Group 记录（groupOrder 要按相机 layers 算）；three 的语义按 pass 变、或这里复刻不了的子树记进「JS 工作表」交还 three 原路径：
// LOD（按每个 pass 的相机改子节点 visible）、ClippingGroup（换 clippingContext）、BundleGroup、LineLoop（three 只报错）、覆写了 intersectsFrustum 的物体、
// 覆写了 layers.test 的物体（C++ 只比 mask；引擎的遮挡剔除就是这样只对主相机藏起一个网格，engine/render/occlusion.js）。
// 灯也进 JS 工作表：它们的推入顺序就是灯表顺序，与回退子树按遍历顺序交错，结果与 three 一致。
import { assertSingleThreeObject } from '../singleThreeGuard.js';
import { fixedParts, drawRoots, perObjectDraw } from '../../../engine/render/staticGeometry.js';
import { Material } from 'three/src/materials/Material.js';
import { heldTree } from '../../../engine/render/occlusion.js';
import { RESERVED_LAYERS } from '../../../engine/render/layers.js';
import { isLevelHeld } from '../../../engine/core/assets/assetLod.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { Mesh } from 'three/src/objects/Mesh.js';
import { Line } from 'three/src/objects/Line.js';
import { Points } from 'three/src/objects/Points.js';
import { Sprite } from 'three/src/objects/Sprite.js';
import { Layers } from 'three/src/core/Layers.js';
import { native } from '../addon.js';
import { matchesMatrix } from './resident.js';

// 与 addon/scene_cull.cpp 的布局一致，两边一起改
export const MAT = 16, SPH = 8, INFO = 4, GRP = 3;
export const VIEW_INPUTS = 42; // matrix, six planes, layer mask, reversed depth
export const FLAG_SPRITE = 1, FLAG_CULLED = 2, FLAG_NONCASTER = 4;

const MESH_TEST = Mesh.prototype.intersectsFrustum, LINE_TEST = Line.prototype.intersectsFrustum, POINTS_TEST = Points.prototype.intersectsFrustum;
const SPRITE_TEST = Sprite.prototype.intersectsFrustum;
const LAYERS_TEST = Layers.prototype.test;
const HELD_LAYER = 1 << RESERVED_LAYERS.batched;

// Match SceneWalk in scene_cull.cpp. A light still has children, while
// Three owns the entire subtree of a custom projector.
const HIDDEN = 0, CUSTOM = 1, GROUP = 2, LIGHT = 3, MESH = 4, SPRITE = 5, OTHER = 6;
function roleOf(o, occlusion) {
  if (o.visible === false) return HIDDEN;
  if (o.layers.test !== LAYERS_TEST) {
    // The engine's own visibility query rejects exactly one camera. Keep
    // its leaf in the ordered list for every other view, including shadows.
    // A wrapper around a user-supplied predicate has a different identity.
    if (!occlusion || !o.isMesh || o.children.length || o.layers.test !== occlusion._unseen ||
        occlusion._hiddenLayers.get(o.layers)?.before !== LAYERS_TEST) return CUSTOM;
  }
  if (o.isGroup) return o.isClippingGroup || o.isBundleGroup ? CUSTOM : GROUP;
  if (o.isLOD) return isLevelHeld(o) ? OTHER : CUSTOM;
  if (o.isLineLoop) return CUSTOM;
  if (o.isLight) return LIGHT;
  if (o.isSprite) return o.intersectsFrustum === SPRITE_TEST ? SPRITE : CUSTOM;
  if (o.isMesh || o.isLine || o.isPoints) {
    const t = o.intersectsFrustum;
    return t === MESH_TEST || t === LINE_TEST || t === POINTS_TEST ? MESH : CUSTOM;
  }
  return OTHER;
}

const childrenOf = o => o.children.length ? drawRoots.get(o)?.drawn ?? o.children : o.children;

// The registration order is deliberately independent of draw order. No
// Object3D patching, no listeners to remove, no assumption of immutability:
// even array edits bypassing add/remove are visible on the next collection.
export class SceneTree {
  constructor(raw = false, detached = null) {
    // World transforms and ray geometry see the original children, even
    // when batching has installed a shorter list for raster projection.
    this.raw = raw;
    this.detached = detached;
    this.nodes = [];
    this.parents = [];
    this.edges = [];
    this.links = new Int32Array(0);
    this.order = new Int32Array(0);
    this.rebuilds = 0;
    this.uploaded = -1;
    this.changed = 0;
    this.heldRoots = [];
    this.heldOwner = [];
  }

  // A held group can only prune its descendants if every layer test
  // agrees. Use the existing breadth-first scan, including raster proxies
  // and direct edits of children. Never evaluate a user predicate here.
  _rasterRole(i, o, fresh) {
    const role = roleOf(o, this.occlusion);
    const roots = this.heldRoots, owner = this.heldOwner;
    const p = this.parents[i], root = roots.length && p >= roots[0] ? owner[p] : -1;
    if (roots.length) owner[i] = root;
    if (root >= 0) {
      if (role === CUSTOM || (o.layers.mask | 0) !== HELD_LAYER) owner[root] = -1;
    } else if (role === GROUP && (o.layers.mask | 0) === HELD_LAYER) {
      const parts = fixedParts(o);
      if (parts && heldTree(o, parts)) {
        roots.push(i);
        owner[i] = i;
        return;
      }
    }
    if (fresh) this.links[3 * i + 2] = role;
    else this.role(i, role);
  }

  _finishHeld(fresh) {
    const before = this.changed;
    for (const i of this.heldRoots) {
      const role = this.heldOwner[i] === i ? HIDDEN : GROUP;
      if (fresh) this.links[3 * i + 2] = role;
      else this.role(i, role);
    }
    // sceneWalk requires strictly ascending deltas. Deferred roots are
    // already ordered among themselves, but may precede a changed leaf.
    if (!fresh && before && before !== this.changed) this.roles.subarray(0, this.changed).sort();
  }

  _register(root) {
    this.remap = this.beforeRegister?.(this.nodes, this);
    this.rebuilds++;
    this.heldRoots.length = 0;
    const nodes = this.nodes;
    const branches = new Set();
    // Only the original, unbatched hierarchy reports removals. Changing
    // layers, LOD, visibility or the raster proxy list must not evict a draw.
    if (this.detached) {
      for (let i = 1; i < nodes.length; ++i) {
        if (nodes[i].parent === null) this.detached.add(nodes[i]);
      }
    }
    this.parents.length = 1;
    this.parents[0] = -1;
    this.edges.length = 0;
    nodes.length = 1;
    nodes[0] = root;
    for (let i = 0; i < nodes.length; i++) {
      const o = nodes[i], children = this.raw ? o.children : childrenOf(o);
      if (children.length > 0) {
        // Direct edits of children can introduce cycles before the addon
        // gets the packed tree. Repeated leaves can still be projected.
        if (branches.has(o)) {
          nodes.length = this.parents.length = this.edges.length = 0;
          throw new RangeError('SceneTree: cyclic or repeated Object3D branch');
        }
        branches.add(o);
      }
      this.edges.push(children);
      if (i * 3 === this.links.length) {
        const capacity = Math.max(64, 2 * i);
        const links = new Int32Array(capacity * 3);
        links.set(this.links);
        this.links = links;
        this.order = new Int32Array(capacity * 2);
        this.roles = new Uint32Array(capacity);
      }
      this.links[3 * i] = nodes.length;
      this.links[3 * i + 1] = children.length;
      if (this.raw) this.links[3 * i + 2] = OTHER;
      else this._rasterRole(i, o, true);
      for (let j = 0; j < children.length; j++) {
        nodes.push(children[j]);
        this.parents.push(i);
      }
    }
    if (this.heldRoots.length) this._finishHeld(true);
  }

  sameBranch(i) {
    const p = this.parents[i], links = this.links, o = this.nodes[i];
    if (p >= 0 && this.edges[p][i - links[p * 3]] !== o) return false;
    const children = this.raw ? o.children : childrenOf(o);
    return children === this.edges[i] && children.length === links[i * 3 + 1];
  }

  _sync(root) {
    const nodes = this.nodes;
    this.changed = 0;
    this.heldRoots.length = 0;
    if (nodes[0] !== root) return false;
    for (let i = 0; i < nodes.length; i++) {
      if (!this.sameBranch(i)) return false;
      if (!this.raw) this._rasterRole(i, nodes[i], false);
    }
    if (this.heldRoots.length) this._finishHeld(false);
    return true;
  }

  sync(root) {
    if (!this._sync(root)) this._register(root);
  }

  role(slot, role) {
    const k = slot * 3 + 2;
    if (this.links[k] === role) return;
    this.links[k] = role;
    this.roles[this.changed++] = slot;
  }

  project(db) {
    this.reused = false;
    if (!db) return native.sceneWalk(this.nodes.length, this.links, this.order);
    const fresh = this.uploaded !== this.rebuilds;
    if (!fresh && !this.changed) {
      this.reused = true;
      db.stats.reusedWalks++;
      return this.visited;
    }
    // A raster walk can relocate models and invalidate the previous order
    // before sceneSync. Drain only commands referencing this very database.
    if (!this.raw) db.beforeSync?.();
    const remap = fresh && this.remap ? this.remap(this.nodes) : undefined;
    this.remap = undefined;
    this.uploaded = -1;
    this.visited = native.sceneWalk(db.handle, this.raw, this.nodes.length, this.links,
      this.roles, fresh ? 0 : this.changed, this.order, fresh, remap);
    if (fresh) {
      if (!this.raw) db.stats.registrations++;
    } else db.stats.roles += this.changed;
    this.uploaded = this.rebuilds;
    return this.visited;
  }

  walk(root, db) {
    try {
      this.sync(root);
      return this.project(db);
    } catch (err) {
      this.uploaded = -1;
      throw err;
    }
  }
}

export class SceneGather {
  constructor(db = null) {
    this.db = db;
    this.synced = -1;
    this.visits = Uint32Array.of(0xffffffff);
    this.contractRevision = -1;
    this.indices = new WeakMap();
    this.tree = new SceneTree();
    this.n = 0;                 // 可画物体数（Mesh / Line / Points / Sprite）
    this.objects = [];          // 下标 -> 物体
    this.recordLists = [];      // same dense lifetime as objects, borrowed from RecordTable
    this.groupCount = 0;
    this.work = [];             // JS 工作表：灯与回退子树的根，按遍历顺序
    this.workGroup = [];        // 工作表每项所在的 Group 记录（回退子树的 groupOrder 要用）
    this.workLight = [];        // 只有普通灯已在 SceneWalk 中处理子节点，覆写 layers.test 的灯需连同子树交还 Three
    this.workCount = 0;
    this.epoch = -1;            // 采集时 renderer 的最外层 render 纪元；-1 = 不可复用
    this.lastCamera = new Float64Array(VIEW_INPUTS);
    this.lastCount = -1;
    this.orderVersion = this.orderLife = 0;
    this.serial = 0;
    this.checkGuide = false;
    this._alloc(1024, 64);
  }

  // The packed scene is immutable until collect(). A guide and its main
  // camera often have identical projection inputs. Reuse only C++'s four
  // output arrays, never materials, render items, hooks or JS exclusions.
  // Any other projection overwrites those arrays and consumes the slot.
  cull(cam, order, castersOnly, reuse, stats) {
    const residentOrder = !!this.db?.contract && cam.length >= VIEW_INPUTS + 6;
    if (reuse && !castersOnly && this.lastCount >= 0 && Object.is(this.lastOrder, order) &&
        (!residentOrder || this.orderVersion)) {
      let j = 0;
      while (j < VIEW_INPUTS && Object.is(cam[j], this.lastCamera[j])) ++j;
      if (j === VIEW_INPUTS) {
        stats.reusedCulls++;
        if (residentOrder) cam[47] = this.orderVersion;
        return this.lastCount;
      }
    }
    this.lastCount = -1;
    // A nested camera may replace the order before its beginRender.
    // Flush the parent only if it is still using this scene.
    if (this.orderVersion) this.db.beforeSync?.();
    this.orderVersion = 0;
    const keepOrder = reuse && (residentOrder || (this.orderLife > 0 && !castersOnly && cam.length >= VIEW_INPUTS + 6));
    if (keepOrder && !residentOrder) --this.orderLife;
    const count = this.db ?
      native.sceneCull(this.db.handle, cam, this.outIdx, this.outZ, this.outGroupOrder, this.groupOrders, order, castersOnly, keepOrder) :
      native.sceneCull(this.n, this.mats, this.spheres, this.info, this.renderOrder, this.groups, cam,
        this.outIdx, this.outZ, this.outGroupOrder, this.groupOrders, this.groupCount, order, castersOnly);
    if (this.db) {
      const s = this.db.stats;
      if (keepOrder) this.orderVersion = cam[47];
      s.culls++;
      if (native.residentSpatial === true && cam.length >= VIEW_INPUTS + 5) {
        s.spatialCells += cam[43]; s.spatialRejected += cam[44];
        s.spatialBuilds += cam[45]; s.spatialRefits += cam[46];
      }
    }
    if (reuse && !castersOnly) {
      for (let j = 0; j < VIEW_INPUTS; ++j) this.lastCamera[j] = cam[j];
      this.lastOrder = order;
      this.lastCount = count;
    }
    return count;
  }

  // An epoch can outlive the attached contract. Untracked callbacks can
  // also write again between two nested views without advancing a version.
  current(epoch) {
    if (this.epoch !== epoch || epoch === -1 || this.checkGuide) return false;
    const c = this.db?.contract;
    if (!c) return !this.contract;
    return this.contract === c && !c.pending && !c.fallback && this.contractRevision === c.revision &&
      this.synced === this.db.revision && this.sourceWorld === this.db.world && this.sourceWorld?.registration >= 0;
  }

  _alloc(cap, gcap) {
    const grow = (Old, old, size) => { const a = new Old(size); if (old) a.set(old.subarray(0, Math.min(old.length, size))); return a; };
    if (!this.mats || cap > this.cap) {
      this.cap = cap;
      this.mats = grow(Float64Array, this.mats, cap * MAT);
      this.spheres = grow(Float64Array, this.spheres, cap * SPH);
      this.info = grow(Int32Array, this.info, cap * INFO);
      this.renderOrder = grow(Float64Array, this.renderOrder, cap);
      this.sources = grow(Int32Array, this.sources, cap);
      this.slots = grow(Uint32Array, this.slots, cap);
      this.present = grow(Uint8Array, this.present, cap);
      this.changed = grow(Uint32Array, this.changed, cap);
      // 输出：可见下标、z、groupOrder
      this.outIdx = new Int32Array(cap);
      this.outZ = new Float64Array(cap);
      this.outGroupOrder = new Float64Array(cap);
    }
    if (!this.groups || gcap > this.groupCap) {
      this.groupCap = gcap;
      this.groups = grow(Float64Array, this.groups, gcap * GRP);
      this.groupOrders = new Float64Array(gcap);
      this.groupChanges = grow(Uint32Array, this.groupChanges, gcap);
    }
  }

  _sync() {
    const db = this.db;
    db.beforeSync?.();
    this.orderVersion = 0;
    db.stats.bounds += native.sceneSync(db.handle, this.n, this.changed, this.updates, this.info, this.renderOrder,
      this.spheres, this.sources, this.mats, this.groupCount, this.groupChanges, this.updatedGroups, this.groups, this.visits);
    if (db.contract && this.visits[0] !== 0xffffffff) db.contract.stats.rasterVisits += this.visits[0];
  }

  // The resident projection retains a mesh's dense index until visibility
  // or topology changes. A hidden mesh gets its new bounds when it returns.
  _editMeshes(c, meshes, skip) {
    let reads = 0;
    for (const o of meshes) {
      if (skip?.has(o)) continue;
      ++reads;
      const d = this.indices.get(o);
      if (d === undefined || d >= this.n || this.objects[d] !== o) continue;
      const slot = this.slots[d], k = slot * INFO + 1;
      if (this.info[k] !== (o.layers.mask | 0)) {
        this.info[k] = o.layers.mask | 0;
        this.changed[this.updates++] = d;
      }
      this._meshSphere(o, slot, d);
    }
    this.db.stats.jsRasterNodes += reads;
    c.stats.rasterReads += reads;
  }

  /** 从场景根开始采集（根自己也照 project 的规则处理）。 */
  collect(root, recheck = false) {
    const cachedCount = this.lastCount;
    this.serial++;
    this.lastCount = -1;
    const db = this.db, synced = this.synced;
    const c = db?.contract;
    const active = c?.scene === root && !c.pending && !c.fallback && db.world?.registration >= 0 &&
      db.world.contract === c && db.world.contractRevision === c.revision;
    if (active && synced >= 0 && this.contract === c && this.contractRevision >= c.raster &&
        this.contractRevision >= c.revision - 1 &&
        this.sourceWorld === db.world && this.linked === this.n && this.occlusion === this.tree.occlusion) {
      // A parent pose can move every linked item. sceneSync follows the
      // resident node revisions, no JS descriptor reads or local copies.
      this.cascadeCamera = null;
      this.updates = this.updatedGroups = 0;
      this.synced = -1;
      const edits = this.contractRevision !== c.revision && c.meshEdits.size ? c.meshEdits : null;
      if (edits) this._editMeshes(c, edits);
      // Three lets the animator recompute or clear a posed bounding sphere
      // independently of the local mesh pose, including on shared skeletons.
      const skins = this.sourceWorld.skins;
      if (skins.size) this._editMeshes(c, skins, edits);
      if (this.updates > 1) this.changed.subarray(0, this.updates).sort();
      // Report resident membership even when none of the descriptors were read.
      db.stats.items += this.n;
      db.stats.linked += this.linked;
      db.stats.drawables += this.updates;
      if (synced !== db.revision || this.updates) this._sync();
      else if (recheck) this.lastCount = cachedCount;
      this.synced = db.revision;
      this.contractRevision = c.revision;
      return;
    }
    this.contract = null;
    this.contractRevision = -1;
    this.oldCount = synced < 0 ? 0 : this.n;
    this.oldGroups = synced < 0 ? 0 : this.groupCount;
    this.synced = -1;
    this.n = 0; this.groupCount = 0; this.workCount = 0;
    this.updates = this.updatedGroups = this.linked = 0;
    this.instanced = 0;
    this.filteredLayers = false;
    this.sourceWorld = db?.world?.registration >= 0 ? db.world : null;
    this.nonCasters = 0; // -1 means at least one omitted candidate needs validating at shadow time
    this.canFilterShadows = true;
    this.cascadeCamera = null;
    const tree = this.tree, count = tree.walk(root, db);
    const { nodes, order, links } = tree;
    // Native descriptors stay at stable breadth-first tree slots. Only
    // the view list is dense. Stateless callers keep the old dense arrays.
    if (db && nodes.length > this.cap) this._alloc(links.length / 3, this.groupCap);
    if (db && (synced < 0 || this.topology !== tree.rebuilds)) this.present.fill(0);
    this.topology = tree.rebuilds;
    for (let k = 0; k < count; k++) {
      const slot = order[k * 2], rec = order[k * 2 + 1], o = nodes[slot];
      assertSingleThreeObject(o);
      switch (links[slot * 3 + 2]) {
        case GROUP: this._pushGroup(o, rec); break;
        case LIGHT: this._pushWork(o, rec, true); break;
        case CUSTOM: this._pushWork(o, rec, false); break;
        case SPRITE: this._pushSprite(o, rec, slot); break;
        case MESH: this._pushMesh(o, rec, slot); break;
      }
    }
    if (db) {
      const stats = db.stats;
      stats.jsRasterNodes += nodes.length;
      if (c) c.stats.rasterReads += nodes.length;
      stats.items += this.n;
      stats.drawables += this.updates;
      stats.groups += this.updatedGroups;
      stats.linked += this.linked;
      if (!tree.reused || this.updates || this.updatedGroups || this.n !== this.oldCount || this.groupCount !== this.oldGroups || synced !== db.revision) {
        this._sync();
      } else if (recheck) this.lastCount = cachedCount;
      this.synced = db.revision;
      if (active) {
        if (this.filteredLayers || !this.canFilterShadows || tree.heldRoots.length || this.linked !== this.n)
          c.block('dynamicProjection');
        this.contract = c;
        this.occlusion = tree.occlusion;
        if (!c.pending && !c.fallback) this.contractRevision = c.revision;
      }
    }
    // 上一帧多出来的引用清掉，物体不被这里留着
    for (let i = this.n, l = this.objects.length; i < l && this.objects[i] !== null; i++) {
      this.objects[i] = this.recordLists[i] = null;
    }
    for (let i = this.workCount, l = this.work.length; i < l && this.work[i] !== null; i++) this.work[i] = null;
  }

  hiddenFromView(o, camera) {
    if (o.layers.test !== this.tree.occlusion?._unseen || o.layers.test(camera.layers)) return false;
    if (this.db) { this.db.stats.occluded++; this.db.stats.queryHidden++; }
    return true;
  }

  matrixSlot(o, matrix, hint = -1) {
    // A filtered view need not agree with the raw projection. A hint
    // avoids the map lookup only when identity matches the live array.
    const d = hint >= 0 && hint < this.n && this.objects[hint] === o ? hint : this.indices.get(o);
    if (d === undefined || d >= this.n || this.objects[d] !== o || this.synced !== this.db.revision) return -1;
    const i = this.slots[d];
    const source = this.sources[i];
    if (source < 0) return matchesMatrix(matrix, this.mats, i * MAT) ? i : -1;
    return this.sourceWorld.registration >= 0 && matchesMatrix(matrix, this.sourceWorld.world, source * MAT) ? i : -1;
  }

  // Only borrow a live array. Disposal and replacement splice that exact
  // array in RecordTable, so this cannot extend the life of a dropped draw.
  recordsAt(registry, o, hint) {
    if (!(hint >= 0 && hint < this.n && this.objects[hint] === o)) return registry.get(o);
    if (registry !== this.recordRegistry) {
      this.recordRegistry = registry;
      this.recordLists.fill(null);
    }
    return this.recordLists[hint] ??= registry.get(o);
  }

  _pushWork(o, rec, light) {
    if (!light) {
      this.canFilterShadows = false;
      if (this.db) this.db.stats.custom++;
    }
    const k = this.workCount++;
    this.work[k] = o;
    this.workGroup[k] = rec;
    this.workLight[k] = light;
  }

  // Build the mask at the first actual depth projection. Cached cascades,
  // custom renderers and scenes with no shadow pass pay no per-object cost.
  // A hook can change later casters while drawing. Keep the entire live
  // Three predicate in that case. A non-casting reflector, on the other
  // hand, never enters its TSL material during a stock shadow pass.
  canSkipNonCasters() {
    if (!this.canFilterShadows || !this.nonCasters) return false;
    if (this.nonCasters < 0) {
      this.nonCasters = 0;
      if (!this.nonCasterSlots || this.nonCasterSlots.length < this.n) this.nonCasterSlots = new Int32Array(this.cap);
      for (let i = 0; i < this.n; ++i) {
        const o = this.objects[i], m = o.material, casts = o.castShadow === true;
        if (!o.isMesh || perObjectDraw(o) || !m || Array.isArray(m) ||
            (casts && m.isNodeMaterial) || m.isShaderMaterial || m.onBeforeRender !== Material.prototype.onBeforeRender ||
            m.onBeforeCompile !== Material.prototype.onBeforeCompile) {
          this.canFilterShadows = false;
          return false;
        }
        // An earlier hook can change a caster *after* collection. A
        // previously excluded slot must not remain filtered for this view.
        if (casts !== !(this.info[this.slots[i] * INFO] & FLAG_NONCASTER)) {
          this.canFilterShadows = false;
          return false;
        }
        if (casts) continue;
        this.nonCasterSlots[this.nonCasters++] = i;
      }
      return this.nonCasters > 0;
    }
    // Between views a previously omitted object may have started casting.
    // A disabled caster will still reach Three's own live predicate.
    const c = this.db?.contract;
    if (c && !c.fallback && !c.pending && this.contractRevision === c.revision) return true;
    for (let i = 0; i < this.nonCasters; ++i) {
      const o = this.objects[this.nonCasterSlots[i]];
      if (o.castShadow === true || o.occlusionTest === true) return false;
    }
    return true;
  }

  _pushGroup(o, parent) {
    if (this.groupCount === this.groupCap) this._alloc(this.cap, this.groupCap * 2);
    const g = this.groupCount++, b = g * GRP, G = this.groups;
    const mask = o.layers.mask | 0;
    if (g >= this.oldGroups || G[b] !== mask || G[b+1] !== parent || !Object.is(G[b+2], o.renderOrder)) {
      G[b] = mask; G[b + 1] = parent; G[b + 2] = o.renderOrder;
      this.groupChanges[this.updatedGroups++] = g;
    }
    return g;
  }

  /** 公共部分：矩阵、标志、layers、Group 记录、id、renderOrder；返回下标。 */
  _pushCommon(o, rec, flags, slot) {
    if (this.n === this.cap) this._alloc(this.cap * 2, this.groupCap);
    const dense = this.n++, i = this.db ? slot : dense;
    const fresh = this.db ? !this.present[i] : true;
    if (fresh) this.present[i] = 1;
    if (this.objects[dense] !== o || this.slots[dense] !== i || fresh) {
      this.recordLists[dense] = null;
      this.objects[dense] = o;
      this.slots[dense] = i;
      if (this.db) this.indices.set(o, dense);
    }
    const e = o.matrixWorld.elements, world = this.sourceWorld;
    let source = -1;
    if (world) {
      const nodes = world.tree.nodes, prior = this.sources[i];
      if (!fresh && nodes[prior] === o) source = prior;
      else if (nodes[i] === o) source = i;
      else source = world.slots.get(o) ?? -1;
    }
    if (source >= 0 && !matchesMatrix(e, world.world, source * MAT)) source = -1;
    let changed = fresh || this.sources[i] !== source;
    if (source < 0) {
      if (changed || !matchesMatrix(e, this.mats, i * MAT)) {
        for (let j = 0; j < MAT; ++j) this.mats[i * MAT + j] = e[j];
        changed = true;
      }
    } else this.linked++;
    const I = this.info, ib = i * INFO, mask = o.layers.mask | 0;
    if (o.frustumCulled) flags |= FLAG_CULLED;
    if (o.castShadow !== true) { flags |= FLAG_NONCASTER; this.nonCasters = -1; }
    if (changed || I[ib] !== flags || I[ib+1] !== mask || I[ib+2] !== rec ||
        I[ib+3] !== o.id || !Object.is(this.renderOrder[i], o.renderOrder)) {
      this.sources[i] = source;
      I[ib] = flags; I[ib+1] = mask; I[ib+2] = rec; I[ib+3] = o.id;
      this.renderOrder[i] = o.renderOrder;
      this.changed[this.updates++] = dense;
    }
    return i;
  }

  _sphere(i, x, y, z, radius, gx, gy, gz, dense = this.n - 1) {
    const s = this.spheres, b = i * SPH;
    if (Object.is(s[b], x) && Object.is(s[b+1], y) && Object.is(s[b+2], z) && Object.is(s[b+3], radius) &&
        Object.is(s[b+4], gx) && Object.is(s[b+5], gy) && Object.is(s[b+6], gz)) return;
    s[b] = x; s[b+1] = y; s[b+2] = z; s[b+3] = radius;
    s[b+4] = gx; s[b+5] = gy; s[b+6] = gz;
    if (!this.updates || this.changed[this.updates-1] !== dense) this.changed[this.updates++] = dense;
  }

  _pushSprite(o, rec, slot) {
    const i = this._pushCommon(o, rec, FLAG_SPRITE, slot);
    // Frustum.intersectsSprite：球心在原点，半径 0.7071067811865476 + |(0.5, 0.5) - center|（Vector2.distanceTo 的运算顺序）
    const dx = 0.5 - o.center.x, dy = 0.5 - o.center.y;
    this._sphere(i, 0, 0, 0, 0.7071067811865476 + Math.sqrt(dx * dx + dy * dy), 0, 0, 0);
  }

  _pushMesh(o, rec, slot) {
    if (o.isInstancedMesh) this.instanced++;
    if (o.layers.test !== LAYERS_TEST) this.filteredLayers = true;
    const i = this._pushCommon(o, rec, 0, slot);
    this._meshSphere(o, i, this.n - 1);
  }

  _meshSphere(o, i, dense) {
    // z 用几何体包围球心（即使对象有自有包围球）；剔除用对象自有包围球（InstancedMesh / BatchedMesh / SkinnedMesh）优先，照 Frustum.intersectsObject。
    // 球为空时照 three 先算；对象自有球只在要剔除时算（three 也只在 isCulled 里算，它的计算可能很贵且依赖当时的实例矩阵 / 骨骼）
    const geometry = o.geometry;
    if (!geometry) {   // e.g. mergeGeometries returned null: say which mesh instead of "Cannot read properties of null"
      const path = []; for (let n = o; n; n = n.parent) path.push(n.name || n.type);
      throw codedError('native-mesh-no-geometry', `mesh "${path.reverse().join('/')}" has geometry ${geometry}`);
    }
    if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
    const gs = geometry.boundingSphere;
    let cs = gs;
    if (o.boundingSphere !== undefined && o.frustumCulled) {
      if (o.boundingSphere === null) o.computeBoundingSphere();
      cs = o.boundingSphere;
    }
    const c = cs.center, g = gs.center;
    this._sphere(i, c.x, c.y, c.z, cs.radius, g.x, g.y, g.z, dense);
  }
}
