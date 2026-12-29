// native 的绘制管线：three StandardDrawingPipeline 的「遍历 + 视锥剔除 + 算 z」换成「每次最外层 render 采集一次（gather.js）+ 每个 pass 一次 C++ 调用」
// （addon/scene_cull.cpp sceneCull），此处保留完整三维物体列表，排序后的绘制合并由 meshRuns.js 处理。NativeRenderer 构造时装上（installDrawingPipeline）。
// C++ 返回按 three 排序键排好的可见物体，这里按顺序 renderList.push；three 随后照常 renderList.sort，最终顺序仍由它的比较函数定，
// 所以正确性靠 z 与 three 逐位相同（scene_cull.cpp），排好序只让它的排序近 O(n)。
// 走 three 原路径（父类 project）的情形：场景根不是 Scene（QuadMesh 后处理、单独画一个物体）、ArrayCamera、录 bundle 中、sortObjects = false
// （three 那时按遍历顺序画，z 是上一个物体留下的值）、游戏设了自定义排序（比较函数未必是全序，结果依赖输入顺序）；子树级的回退见 gather.js。
// verify = true 时每次 project 另用父类走一遍，排序后逐项比较两份渲染列表（物体、材质、group、groupOrder、renderOrder、z、clippingContext、灯表），
// 不同就抛 native-scene-cull-mismatch：examples/scene-cull-check.mjs 用它。
import StandardDrawingPipeline from 'three/src/renderers/common/StandardDrawingPipeline.js';
import RenderList from 'three/src/renderers/common/RenderList.js';
import { assertSingleThreeObject } from '../singleThreeGuard.js';
import { SceneGather } from './gather.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { RESERVED_LAYERS } from '../../../engine/render/layers.js';
import { native } from '../addon.js';
import { framePassOf } from '../../../engine/render/passCompile.js';

const CAM = 42;   // 与 scene_cull.cpp 一致：_projScreenMatrix 16、平面 24、camera.layers.mask、reversedDepth

export class NativeDrawingPipeline extends StandardDrawingPipeline {
  constructor() {
    super();
    this.verify = false;
    // 每次 project 走了哪条路，测试与测量读
    this.stats = { native: 0, fallback: 0, verified: 0 };
    this._gathers = new WeakMap();    // Scene -> SceneGather
    this._cam = new Float64Array(CAM);
    this._fallbackDepth = 0;          // 父类 project 递归时会回调本类的 project：在回退里一律走父类
    this._verifyLists = new WeakMap();
  }

  project(object, camera, groupOrder, renderList, clippingContext) {
    const r = this.renderer;
    // A cached gather describes the whole scene, including lights. For an
    // exclusion pass use Three's recursive projection and prune at the root
    // of each excluded subtree, without touching visibility or the main list.
    const exclude = r._reflectionViews?.get(camera)?.exclude;
    if (exclude?.has(object)) return;
    if (this._fallbackDepth > 0) {
      assertSingleThreeObject(object);
      return super.project(object, camera, groupOrder, renderList, clippingContext);
    }
    if (exclude?.size || (camera.layers.mask & (1 << RESERVED_LAYERS.batched)) || object.isScene !== true || camera.isArrayCamera === true || this._bundleDepth > 0 || r.sortObjects !== true || r._opaqueSort !== null || r._transparentSort !== null) {
      this.stats.fallback++;
      return this._fallback(object, camera, groupOrder, renderList, clippingContext);
    }
    this.stats.native++;
    const g = this._gatherFor(object, camera);
    this._cull(g, camera, groupOrder, renderList, clippingContext);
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
    if (g === undefined) { g = new SceneGather(); this._gathers.set(scene, g); }
    const epoch = r._renderDepth > 0 ? r._renderEpoch : -1;
    if (g.epoch !== epoch || epoch === -1) {
      g.collect(scene);
      g.epoch = epoch;
      // Only the paired AO view can supply the main pass's transforms. Keep
      // no references to retired cameras, guides or render targets here.
      const guide = framePassOf(r)?._matrixGuide;
      g.matrixGuideId = guide && guide.camera === camera && guide.renderTarget === r.getRenderTarget() &&
        scene.matrixWorldAutoUpdate === true ? guide.id : null;
    }
    return g;
  }

  _cull(g, camera, groupOrder, renderList, clippingContext) {
    const cam = this._cam, p = this._projScreenMatrix.elements, planes = this._frustum.planes;
    for (let k = 0; k < 16; k++) cam[k] = p[k];
    for (let k = 0; k < 6; k++) { const pl = planes[k], n = pl.normal, b = 16 + k * 4; cam[b] = n.x; cam[b + 1] = n.y; cam[b + 2] = n.z; cam[b + 3] = pl.constant; }
    cam[40] = camera.layers.mask | 0;
    cam[41] = camera.reversedDepth === true ? 1 : 0;
    const count = native.sceneCull(g.n, g.mats, g.spheres, g.info, g.renderOrder, g.groups, cam, g.outIdx, g.outZ, g.outGroupOrder);
    const objects = g.objects, idx = g.outIdx, zs = g.outZ, gos = g.outGroupOrder;
    for (let k = 0; k < count; k++) {
      const object = objects[idx[k]], z = zs[k], go = gos[k];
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
    // 灯与回退子树按遍历顺序：灯表顺序与 three 一致
    const work = g.work, workGroup = g.workGroup;
    for (let k = 0, l = g.workCount; k < l; k++) {
      const o = work[k];
      if (o.isLight) { if (o.layers.test(camera.layers)) renderList.pushLight(o); }
      else this._fallback(o, camera, this._groupOrderOf(g, workGroup[k], camera, groupOrder), renderList, clippingContext);
    }
  }

  /** 回退子树根的 groupOrder：最近一个 layers 通过相机测试的 Group 祖先的 renderOrder，没有就是 project 收到的。 */
  _groupOrderOf(g, rec, camera, groupOrder) {
    const G = g.groups, mask = camera.layers.mask;
    for (let r = rec; r >= 0; r = G[r * 3 + 1]) if ((G[r * 3] & mask) !== 0) return G[r * 3 + 2];
    return groupOrder;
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
    ['addon sceneCull', typeof native.sceneCull === 'function'],
  ].filter(([, ok]) => !ok).map(([name]) => name);
  renderer.drawingPipeline = p;
  if (renderer.drawingPipeline !== p || p.renderer !== renderer) missing.push('Renderer.drawingPipeline');
  if (missing.length) throw codedError('native-three-internals', `NativeDrawingPipeline: three internals it relies on are missing or changed: ${missing.join(', ')}`);
  return p;
}
