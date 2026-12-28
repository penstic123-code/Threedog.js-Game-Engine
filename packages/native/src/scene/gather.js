// 场景采集：一次最外层 render 走一遍场景树，把 C++ 剔除（addon/scene_cull.cpp sceneCull）要的东西写进常驻类型化数组。
// 同一次最外层 render 里嵌套的 render（PassNode 的场景 pass、AO 预 pass、每个阴影 pass）复用这一份，所以树只走一遍、剔除和 z 每个 pass 在 C++ 里算；
// 哪些 render 共用一份由 NativeDrawingPipeline 判（renderer 的 render 深度与纪元）。
// 走树的规则照搬 three StandardDrawingPipeline.project：visible = false 整棵子树跳过；layers 不在这里判（每个 pass 的相机不同，C++ 判）；
// Group 记成一条 Group 记录（groupOrder 要按相机 layers 算）；three 的语义按 pass 变、或这里复刻不了的子树记进「JS 工作表」交还 three 原路径：
// LOD（按每个 pass 的相机改子节点 visible）、ClippingGroup（换 clippingContext）、BundleGroup、LineLoop（three 只报错）、覆写了 intersectsFrustum 的物体、
// 覆写了 layers.test 的物体（C++ 只比 mask；引擎的遮挡剔除就是这样只对主相机藏起一个网格，engine/render/occlusion.js）。
// 灯也进 JS 工作表：它们的推入顺序就是灯表顺序，与回退子树按遍历顺序交错，结果与 three 一致。
import { assertSingleThreeObject } from '../singleThreeGuard.js';
import { fixedParts, drawRoots } from '../../../engine/render/staticGeometry.js';
import { heldTree } from '../../../engine/render/occlusion.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { Mesh } from 'three/src/objects/Mesh.js';
import { Line } from 'three/src/objects/Line.js';
import { Points } from 'three/src/objects/Points.js';
import { Sprite } from 'three/src/objects/Sprite.js';
import { Layers } from 'three/src/core/Layers.js';

// 与 addon/scene_cull.cpp 的布局一致，两边一起改
export const MAT = 16, SPH = 8, INFO = 4, GRP = 3;
export const FLAG_SPRITE = 1, FLAG_CULLED = 2;

const MESH_TEST = Mesh.prototype.intersectsFrustum, LINE_TEST = Line.prototype.intersectsFrustum, POINTS_TEST = Points.prototype.intersectsFrustum;
const SPRITE_TEST = Sprite.prototype.intersectsFrustum;
const LAYERS_TEST = Layers.prototype.test;

export class SceneGather {
  constructor() {
    this.n = 0;                 // 可画物体数（Mesh / Line / Points / Sprite）
    this.objects = [];          // 下标 -> 物体
    this.groupCount = 0;
    this.work = [];             // JS 工作表：灯与回退子树的根，按遍历顺序
    this.workGroup = [];        // 工作表每项所在的 Group 记录（回退子树的 groupOrder 要用）
    this.workCount = 0;
    this.epoch = -1;            // 采集时 renderer 的最外层 render 纪元；-1 = 不可复用
    this._alloc(1024, 64);
  }

  _alloc(cap, gcap) {
    const grow = (Old, old, size) => { const a = new Old(size); if (old) a.set(old.subarray(0, Math.min(old.length, size))); return a; };
    if (!this.mats || cap > this.cap) {
      this.cap = cap;
      this.mats = grow(Float64Array, this.mats, cap * MAT);
      this.spheres = grow(Float64Array, this.spheres, cap * SPH);
      this.info = grow(Int32Array, this.info, cap * INFO);
      this.renderOrder = grow(Float64Array, this.renderOrder, cap);
      // 输出：可见下标、z、groupOrder
      this.outIdx = new Int32Array(cap);
      this.outZ = new Float64Array(cap);
      this.outGroupOrder = new Float64Array(cap);
    }
    if (!this.groups || gcap > this.groupCap) {
      this.groupCap = gcap;
      this.groups = grow(Float64Array, this.groups, gcap * GRP);
    }
  }

  /** 从场景根开始采集（根自己也照 project 的规则处理）。 */
  collect(root) {
    this.n = 0; this.groupCount = 0; this.workCount = 0;
    this._visit(root, -1);
    // 上一帧多出来的引用清掉，物体不被这里留着
    for (let i = this.n, l = this.objects.length; i < l && this.objects[i] !== null; i++) this.objects[i] = null;
    for (let i = this.workCount, l = this.work.length; i < l && this.work[i] !== null; i++) this.work[i] = null;
  }

  _visit(o, rec) {
    if (o.visible === false) return;
    assertSingleThreeObject(o);
    // a layers.test of its own decides per camera in JS (the occlusion culler hides a mesh from the main camera only): three's path runs it for the subtree
    if (o.layers.test !== LAYERS_TEST) { this._pushWork(o, rec); return; }
    if (o.isGroup) {
      const parts = fixedParts(o);
      if (parts && heldTree(o, parts)) return;
      if (o.isClippingGroup || o.isBundleGroup) { this._pushWork(o, rec); return; }
      rec = this._pushGroup(o, rec);
    } else if (o.isLOD || o.isLineLoop) {
      this._pushWork(o, rec); return;
    } else if (o.isLight) {
      this._pushWork(o, rec);
    } else if (o.isSprite) {
      if (o.intersectsFrustum !== SPRITE_TEST) { this._pushWork(o, rec); return; }
      this._pushSprite(o, rec);
    } else if (o.isMesh || o.isLine || o.isPoints) {
      const t = o.intersectsFrustum;
      if (t !== MESH_TEST && t !== LINE_TEST && t !== POINTS_TEST) { this._pushWork(o, rec); return; }
      this._pushMesh(o, rec);
    }
    const children = o.children.length ? drawRoots.get(o)?.drawn ?? o.children : o.children;
    for (let i = 0, l = children.length; i < l; i++) this._visit(children[i], rec);
  }

  _pushWork(o, rec) {
    const k = this.workCount++;
    this.work[k] = o;
    this.workGroup[k] = rec;
  }

  _pushGroup(o, parent) {
    if (this.groupCount === this.groupCap) this._alloc(this.cap, this.groupCap * 2);
    const g = this.groupCount++, b = g * GRP, G = this.groups;
    G[b] = o.layers.mask | 0; G[b + 1] = parent; G[b + 2] = o.renderOrder;
    return g;
  }

  /** 公共部分：矩阵、标志、layers、Group 记录、id、renderOrder；返回下标。 */
  _pushCommon(o, rec, flags) {
    if (this.n === this.cap) this._alloc(this.cap * 2, this.groupCap);
    const i = this.n++;
    this.objects[i] = o;
    // 逐个拷：从普通 Array 到 Float64Array，16 次赋值比 TypedArray.set 快，f64 不丢位（z 要与 three 逐位相同）
    const e = o.matrixWorld.elements, m = this.mats, b = i * MAT;
    m[b] = e[0]; m[b + 1] = e[1]; m[b + 2] = e[2]; m[b + 3] = e[3];
    m[b + 4] = e[4]; m[b + 5] = e[5]; m[b + 6] = e[6]; m[b + 7] = e[7];
    m[b + 8] = e[8]; m[b + 9] = e[9]; m[b + 10] = e[10]; m[b + 11] = e[11];
    m[b + 12] = e[12]; m[b + 13] = e[13]; m[b + 14] = e[14]; m[b + 15] = e[15];
    const I = this.info, ib = i * INFO;
    I[ib] = o.frustumCulled ? flags | FLAG_CULLED : flags;
    I[ib + 1] = o.layers.mask | 0;
    I[ib + 2] = rec;
    I[ib + 3] = o.id;
    this.renderOrder[i] = o.renderOrder;
    return i;
  }

  _pushSprite(o, rec) {
    const i = this._pushCommon(o, rec, FLAG_SPRITE), s = this.spheres, b = i * SPH;
    // Frustum.intersectsSprite：球心在原点，半径 0.7071067811865476 + |(0.5, 0.5) - center|（Vector2.distanceTo 的运算顺序）
    const dx = 0.5 - o.center.x, dy = 0.5 - o.center.y;
    s[b] = 0; s[b + 1] = 0; s[b + 2] = 0; s[b + 3] = 0.7071067811865476 + Math.sqrt(dx * dx + dy * dy);
  }

  _pushMesh(o, rec) {
    const i = this._pushCommon(o, rec, 0), s = this.spheres, b = i * SPH;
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
    const c = cs.center;
    s[b] = c.x; s[b + 1] = c.y; s[b + 2] = c.z; s[b + 3] = cs.radius;
    const g = gs.center;
    s[b + 4] = g.x; s[b + 5] = g.y; s[b + 6] = g.z;
  }
}
