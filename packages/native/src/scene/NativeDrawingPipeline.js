// native 的绘制管线：three StandardDrawingPipeline 的「遍历 + 视锥剔除 + 算 z」换成「每次最外层 render 采集一次（gather.js）+ 每个 pass 一次 C++ 调用」
// （addon/scene_cull.cpp sceneCull），此处保留完整三维物体列表，排序后的绘制合并由 meshRuns.js 处理。NativeRenderer 构造时装上（installDrawingPipeline）。
// C++ 返回按 three 排序键排好的可见物体。没有回退子树的普通不透明列表可直接使用该顺序，其他列表仍由 Three 排序。
// 走 three 原路径（父类 project）的情形：场景根不是 Scene（QuadMesh 后处理、单独画一个物体）、ArrayCamera、录 bundle 中、sortObjects = false
// （three 那时按遍历顺序画，z 是上一个物体留下的值）、游戏设了自定义排序（比较函数未必是全序，结果依赖输入顺序）；子树级的回退见 gather.js。
// verify = true 时每次 project 另用父类走一遍，排序后逐项比较两份渲染列表（物体、材质、group、groupOrder、renderOrder、z、clippingContext、灯表），
// 不同就抛 native-scene-cull-mismatch：examples/scene-cull-check.mjs 用它。
import StandardDrawingPipeline from 'three/src/renderers/common/StandardDrawingPipeline.js';
import RenderList from 'three/src/renderers/common/RenderList.js';
import { assertSingleThreeObject } from '../singleThreeGuard.js';
import { SceneGather, INFO, VIEW_INPUTS } from './gather.js';
import { SceneWorld, canUpdateWorld } from './world.js';
import { ResidentScenes } from './resident.js';
import { defaults } from './optimizationPolicy.js';
import { PathEvidence } from './optimizationReport.js';
import { CascadeReuse, textureWritten } from './cascadeReuse.js';
import { SecondaryViews } from './secondaryViews.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { RESERVED_LAYERS } from '../../../engine/render/layers.js';
import { native } from '../addon.js';
import { framePassOf } from '../../../engine/render/passCompile.js';
import { ownsWorldWalk } from '../../../engine/render/staticGeometry.js';
import { shadowBoundsIndex } from '../../../engine/render/shadowBounds.js';
import { notePatch, patchOn } from '../../../engine/core/scene/threePatches.js';

const CAM = VIEW_INPUTS + 6; // skipped non-casters, four spatial counters, optional projection version

const orderedLists = new WeakMap();
const { sort: sortThree, push: pushThree, getNextRenderItem: nextThree, finish: finishThree } = RenderList.prototype;
const empty = Object.freeze([]);
notePatch('native-list-order', 'Use the native opaque order for a verified single projection.', () => {},
  { scope: 'Native RenderList', lost: 'Three sorts the same opaque list again.' });

// Upstream sorts just after finishRenderList(). Consume the proof once.
// Only renderer-owned list instances are adapted, never the prototype.
function sortProjected(opaque, transparent) {
  const state = orderedLists.get(this);
  if (state && state.ready) {
    state.ready = false;
    if (!opaque && !transparent && state.items === this.renderItemsIndex && state.length === this.opaque.length &&
        this.sort === sortProjected && patchOn('native-list-order')) {
      state.stats.nativeSorts++;
      // The two transparent lists need Three's back-to-front order. Let
      // Three sort them without ever swapping arrays on the live list.
      if (this.transparent.length > 1 || this.transparentDoublePass.length > 1) {
        state.transparent = this.transparent;
        state.transparentDoublePass = this.transparentDoublePass;
        return sortThree.call(state, null, null);
      }
      return;
    }
  }
  return sortThree.call(this, opaque, transparent);
}

function acceptOrder(list, stats) {
  if (list.opaque.length < 2 || list.push !== pushThree || list.getNextRenderItem !== nextThree ||
      list.finish !== finishThree || !patchOn('native-list-order')) return;
  let state = orderedLists.get(list);
  if (state && list.sort !== sortProjected) return;
  if (!state) {
    if (list.constructor !== RenderList || list.sort !== sortThree || Object.hasOwn(list, 'sort') || !Object.isExtensible(list)) return;
    Object.defineProperty(list, 'sort', { configurable: true, writable: true, value: sortProjected });
    orderedLists.set(list, state = { stats, ready: false, items: 0, length: 0,
      opaque: empty, transparent: empty, transparentDoublePass: empty });
  }
  state.items = list.renderItemsIndex;
  state.length = list.opaque.length;
  state.ready = true;
}

// A cached gather is flat. A leaf can be skipped when emitting the view's
// render list. An excluded parent must prune its entire subtree in Three.
function onlyLeaves(exclude) {
  for (const o of exclude) if (!o?.isMesh || o.children.length !== 0) return false;
  return true;
}

export class NativeDrawingPipeline extends StandardDrawingPipeline {
  constructor() {
    super();
    this.verify = false;
    // 每次 project 走了哪条路，测试与测量读
    this.stats = { native: 0, fallback: 0, verified: 0, walks: 0, worlds: 0, worldFallback: 0, worldNodes: 0,
      reusedWorlds: 0, rayWalks: 0, plain: 0, nativeSorts: 0, skippedNonCasters: 0, reusedCulls: 0, jsListItems: 0 };
    this._policy = defaults;
    this.evidence = new PathEvidence();
    this.resident = new ResidentScenes();
    this.detached = new Set();
    this.cascades = new CascadeReuse();
    this.secondary = new SecondaryViews();
    this._gathers = new WeakMap();    // Scene -> SceneGather
    this._cam = new Float64Array(CAM);
    this._fallbackDepth = 0;          // 父类 project 递归时会回调本类的 project：在回退里一律走父类
    this._verifyLists = new WeakMap();
  }

  get policy() { return this._policy; }
  set policy(next) {
    const previous = this._policy;
    this._policy = next;
    if (previous?.views !== false && next?.views === false) this.secondary.disableViews();
  }

  usesResident(scene) {
    // --optimizations off may disable optional work, never the game owner.
    return this.policy.resident || !!this.resident.cache.get(scene)?.contract?.engine?.host?.nativeFrames;
  }

  [ownsWorldWalk](scene) {
    return this.usesResident(scene) && scene.matrixWorldAutoUpdate === true && canUpdateWorld(scene);
  }

  [shadowBoundsIndex](scene) {
    if (!this[ownsWorldWalk](scene)) return null;
    const db = this.resident.cache.get(scene), c = db?.contract, world = db?.world;
    if (!world?.marginIndex || !c || c.scene !== scene || c.fallback || c.pending ||
        world.registration !== world.tree.rebuilds || world.contract !== c || world.contractRevision < c.rebuild) return null;
    c.checkSources();
    return c.pending ? null : world.marginIndex;
  }

  worldFor(scene) {
    if (!scene.isScene || !this.usesResident(scene)) return null;
    if (!canUpdateWorld(scene)) {
      this.resident.skip(patchOn('native-scene-world') ? 'customRoot' : 'worldPatchOff', scene);
      return null;
    }
    const db = this.resident.get(scene);
    return db.world ?? new SceneWorld(this.stats, this.detached, db);
  }

  disposeScenes() {
    this.resident.dispose();
    this._gathers = new WeakMap();
    this._verifyLists = new WeakMap();
    this.detached.clear();
  }

  written(texture, upload = false) {
    if (!texture) return;
    if (texture.isDepthTexture) this.cascades.written(texture);
    // CPU uploads already have a Texture/Source version. Counting the
    // upload again would invalidate a view that just drew the new data.
    else if (!upload && !texture.isRenderTargetTexture) textureWritten(texture);
    this.secondary.written(texture);
  }

  // A removed mesh can share geometry and material indefinitely. r188's
  // RenderObjects keeps a strong Set even after it leaves the scene. Wait
  // until the next frame, after submission, and allow immediate reparenting.
  retireDetached(r) {
    const gone = this.detached;
    if (!gone.size) return;
    for (const o of gone) if (o.parent !== null) gone.delete(o);
    if (!gone.size) return;
    try {
      for (const o of gone) for (const child of o.children) if (child.parent === o) gone.add(child);
      for (const ro of r._objects._renderObjects) if (gone.has(ro.object)) ro.dispose();
      // Release only this renderer's cached upload, only after all its
      // texture bindings are gone. The skeleton, CPU data and public
      // texture stay intact, including for other renderers and reattachment.
      const textures = r._textures;
      for (const o of gone) {
        const t = o.isSkinnedMesh && o.skeleton?.boneTexture;
        if (!t?.isDataTexture || !textures.has(t)) continue;
        const data = textures.get(t);
        if (data.bindGroups?.size === 0) data.onDispose?.();
      }
    } finally { gone.clear(); }
  }

  beginRenderList(list) {
    this.renderer?._worldViews?.forget(list.opaque);
    const state = orderedLists.get(list);
    if (state) {
      state.ready = false;
      // A project can replace Three's sorter after this list was created.
      // Release only the wrapper we installed, never a user-owned method.
      if ((!patchOn('native-list-order') || RenderList.prototype.sort !== sortThree) &&
          list.sort === sortProjected && Object.getOwnPropertyDescriptor(list, 'sort')?.configurable) {
        delete list.sort;
        orderedLists.delete(list);
      }
    }
    super.beginRenderList(list);
  }

  project(object, camera, groupOrder, renderList, clippingContext) {
    const r = this.renderer;
    // Recursive fallback checks the set at every subtree root.
    const exclude = r._reflectionViews?.get(camera)?.exclude;
    if (exclude?.has(object)) return;
    if (this._fallbackDepth > 0) {
      assertSingleThreeObject(object);
      return super.project(object, camera, groupOrder, renderList, clippingContext);
    }
    // Never gather an excluded mesh just for a reflection (it may not even
    // have valid geometry). Reuse only a gather from this outer render.
    const filtered = exclude?.size ? exclude : null;
    const start = renderList.renderItemsIndex;
    if ((filtered && (r._renderDepth <= 0 || !this._gathers.get(object)?.current(r._renderEpoch) || !onlyLeaves(filtered))) ||
        (camera.layers.mask & (1 << RESERVED_LAYERS.batched)) || object.isScene !== true || camera.isArrayCamera === true || this._bundleDepth > 0 || r.sortObjects !== true || r._opaqueSort !== null || r._transparentSort !== null) {
      this.stats.fallback++;
      if (object.isScene) {
        this.resident.skip(filtered ? 'reflectionFilter' : camera.isArrayCamera ? 'arrayCamera' :
          this._bundleDepth > 0 ? 'bundle' : (camera.layers.mask & (1 << RESERVED_LAYERS.batched)) ? 'batchLayer' : 'customSort');
      }
      this._fallback(object, camera, groupOrder, renderList, clippingContext);
      this.stats.jsListItems += renderList.renderItemsIndex - start;
      return;
    }
    this.stats.native++;
    const g = this._gatherFor(object, camera);
    const castersOnly = g.cascadeCamera === camera && object.overrideMaterial?.isShadowPassMaterial === true &&
      r._renderDepth > 1 && !this.verify && g.canSkipNonCasters();
    g.cascadeCamera = null;
    const timer = this.resident.timer, previous = timer?.enter('project');
    try { this._cull(g, camera, groupOrder, renderList, clippingContext, filtered, castersOnly); }
    finally { timer?.enter(previous); }
    this.stats.jsListItems += renderList.renderItemsIndex - start;
    if (this.verify) this._verify(object, camera, groupOrder, renderList, clippingContext);
  }

  _fallback(object, camera, groupOrder, renderList, clippingContext) {
    assertSingleThreeObject(object);
    this._fallbackDepth++;
    try { super.project(object, camera, groupOrder, renderList, clippingContext); } finally { this._fallbackDepth--; }
  }

  /** 本次最外层 render 已采集过这个场景就复用（嵌套的 pass），否则采集。render 深度为 0（compileAsync 等不经 render 的 project）时不复用也不留给别人。 */
  _gatherFor(scene, camera) {
    const r = this.renderer;
    let g = this._gathers.get(scene);
    const resident=this.usesResident(scene);
    if (g === undefined || !!g.db !== resident) {
      // The projection arrays have different slot layouts. Drain pending
      // uses of the previous layout before changing the active owner.
      g?.db?.beforeSync?.();
      const db = resident ? this.resident.get(scene) : null;
      if (db) {
        const stream = r.backend?._stream;
        // Re-entrant rendering can collect again before a previous pass
        // ends. Drain only commands referencing the replaced projection.
        if (stream) db.beforeSync = () => { if (stream.pendingScene === db.handle) stream.flush(); };
      }
      g = new SceneGather(db);
      this._gathers.set(scene, g);
    }
    const epoch = r._renderDepth > 0 ? r._renderEpoch : -1;
    if (!g.current(epoch)) {
      const recheck = g.checkGuide && g.epoch === epoch && epoch !== -1;
      g.checkGuide = false;
      g.epoch = -1;
      g.tree.occlusion = this.secondary.engine?.gfx?.occlusion;
      const timer = this.resident.timer, previous = timer?.enter('collect');
      try { g.collect(scene, recheck); } finally { timer?.enter(previous); }
      this.evidence.instanced += g.instanced;
      this.stats.walks++;
      g.epoch = epoch;
      // Only the paired AO view can supply the main pass's transforms. Keep
      // no references to retired cameras, guides or render targets here.
      const guide = framePassOf(r)?._matrixGuide;
      g.matrixGuideId = guide && guide.camera === camera && guide.renderTarget === r.getRenderTarget() &&
        scene.matrixWorldAutoUpdate === true ? guide.id : null;
    }
    return g;
  }

  _cull(g, camera, groupOrder, renderList, clippingContext, exclude, castersOnly) {
    const cam = this._cam, p = this._projScreenMatrix.elements, planes = this._frustum.planes;
    for (let k = 0; k < 16; k++) cam[k] = p[k];
    for (let k = 0; k < 6; k++) { const pl = planes[k], n = pl.normal, b = 16 + k * 4; cam[b] = n.x; cam[b + 1] = n.y; cam[b + 2] = n.z; cam[b + 3] = pl.constant; }
    cam[40] = camera.layers.mask | 0;
    cam[41] = camera.reversedDepth === true ? 1 : 0;
    const r = this.renderer;
    const reuse = !this.verify && r._renderDepth > 0 && !r._precompilationState && !r.backend._compileScope &&
      !r.backend._stream.step && r.records.enabled && !r.records.probe;
    const count = g.cull(cam, groupOrder, castersOnly, reuse, this.stats);
    if (castersOnly) this.stats.skippedNonCasters += cam[VIEW_INPUTS];
    let ordered = reuse && renderList.renderItemsIndex === 0 && renderList.camera === camera;
    const resident = ordered && g.db?.contract && !exclude && r._worldViews?.project(
      g, camera, renderList, count, cam, groupOrder, castersOnly, clippingContext);
    if (!resident) ordered = this._emitItems(g, count, camera, renderList, clippingContext, exclude, ordered);
    const work = g.work, workGroup = g.workGroup;
    for (let k = 0, l = g.workCount; k < l; k++) {
      const o = work[k];
      if (exclude?.has(o)) continue;
      if (g.workLight[k]) { if (o.layers.test(camera.layers)) renderList.pushLight(o); }
      else {
        ordered = false;
        this._fallback(o, camera, workGroup[k] < 0 ? groupOrder : g.groupOrders[workGroup[k]], renderList, clippingContext);
      }
    }
    if (ordered && !resident) acceptOrder(renderList, this.stats);
  }

  _emitItems(g, count, camera, renderList, clippingContext, exclude, ordered, positions) {
    const objects = g.objects, idx = g.outIdx, zs = g.outZ, gos = g.outGroupOrder;
    for (let j = 0; j < count; j++) {
      const k = positions ? positions[j] : j;
      const object = objects[idx[k]], z = zs[k], go = gos[k];
      if (exclude?.has(object) || (g.filteredLayers && g.hiddenFromView(object, camera))) continue;
      const slot = g.slots[idx[k]];
      if (ordered && (object.renderOrder !== g.renderOrder[slot] || !Number.isFinite(object.renderOrder) ||
          object.id !== g.info[slot*INFO+3] || !Number.isFinite(z) || !Number.isFinite(go))) ordered = false;
      const { geometry, material } = object;
      if (Array.isArray(material)) {
        const groups = geometry.groups;
        for (let i = 0, l = groups.length; i < l; i++) {
          const group = groups[i], groupMaterial = material[group.materialIndex];
          if (groupMaterial && groupMaterial.visible) renderList.push(object, geometry, groupMaterial, go, z, group, clippingContext);
        }
      } else if (material.visible) {
        renderList.push(object, geometry, material, go, z, null, clippingContext);
      }
    }
    return ordered;
  }

  _verify(scene, camera, groupOrder, renderList, clippingContext) {
    const r = this.renderer;
    let ref = this._verifyLists.get(scene);
    if (ref === undefined) { ref = new RenderList(r.lighting, scene, camera); this._verifyLists.set(scene, ref); }
    ref.camera = camera;
    ref.begin();
    this._fallback(scene, camera, groupOrder, ref, clippingContext);   // 不调 finish：那会改场景的灯节点
    renderList.sort(r._opaqueSort, r._transparentSort);
    ref.sort(r._opaqueSort, r._transparentSort);
    const where = `scene ${scene.name || scene.id}, camera ${camera.type} ${camera.name || camera.id}, frame ${r.info.frame}`;
    for (const key of ['opaque', 'transparentDoublePass', 'transparent']) {
      const a = renderList[key], b = ref[key];
      if (a.length !== b.length) throw mismatch(`${key}: ${a.length} items, three's path has ${b.length} (${where})`);
      for (let i = 0; i < a.length; i++) {
        const x = a[i], y = b[i];
        if (x.object !== y.object || x.material !== y.material || x.group !== y.group || x.groupOrder !== y.groupOrder || x.renderOrder !== y.renderOrder ||
          !Object.is(x.z, y.z) || x.clippingContext !== y.clippingContext) {
          throw mismatch(`${key}[${i}]: ${describeItem(x)}, three's path has ${describeItem(y)} (${where})`);
        }
      }
    }
    const la = renderList.lightsArray, lb = ref.lightsArray;
    if (la.length !== lb.length || la.some((l, i) => l !== lb[i])) throw mismatch(`lights: [${la.map(l => l.id)}], three's path has [${lb.map(l => l.id)}] (${where})`);
    if (renderList.occlusionQueryCount !== ref.occlusionQueryCount) throw mismatch(`occlusionQueryCount ${renderList.occlusionQueryCount}, three's path has ${ref.occlusionQueryCount} (${where})`);
    this.stats.verified++;
  }
}

const describeItem = it => `object ${it.object.type} ${it.object.name || it.object.id}, material ${it.material.id}, group ${it.group ? it.group.start : null}, groupOrder ${it.groupOrder}, renderOrder ${it.renderOrder}, z ${it.z}`;
const mismatch = msg => codedError('native-scene-cull-mismatch', `NativeDrawingPipeline: the native render list differs from three's: ${msg}`);

/** 装到 renderer 上。先查要用的 three 内部接口还在（three 升级改了名字就直接失败，不静默退回）。 */
export function installDrawingPipeline(renderer) {
  const p = new NativeDrawingPipeline();
  const proto = StandardDrawingPipeline.prototype;
  const missing = [
    ['StandardDrawingPipeline.project', typeof proto.project === 'function'],
    ['StandardDrawingPipeline.begin', typeof proto.begin === 'function'],
    ['StandardDrawingPipeline._projScreenMatrix', p._projScreenMatrix?.elements?.length === 16],
    ['StandardDrawingPipeline._frustum.planes', p._frustum?.planes?.length === 6],
    ['StandardDrawingPipeline._bundleDepth', p._bundleDepth === 0],
    ['Renderer._opaqueSort / _transparentSort', renderer._opaqueSort === null && renderer._transparentSort === null],
    ['RenderList.push / pushLight / sort', ['push', 'pushLight', 'sort', 'begin'].every(m => typeof RenderList.prototype[m] === 'function')],
    ['addon sceneWalk', typeof native.sceneWalk === 'function'],
    ['addon sceneWorld', typeof native.sceneWorld === 'function'],
    ['addon sceneCull', typeof native.sceneCull === 'function'],
    ['addon resident scene', ['sceneCreate', 'sceneRelease', 'sceneSync'].every(key => typeof native[key] === 'function')],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  renderer.drawingPipeline = p;
  if (renderer.drawingPipeline !== p || p.renderer !== renderer) missing.push('Renderer.drawingPipeline');
  if (missing.length) throw codedError('native-three-internals', `NativeDrawingPipeline: three internals it relies on are missing or changed: ${missing.join(', ')}`);
  return p;
}
