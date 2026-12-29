// 绘制记录：three 的 _renderObjectDirect（查 RenderObject、刷新判定、节点更新、绑定更新、backend.draw）在稳态下的捷径。
// NativeRenderer._renderObjectDirect 先问这里（tryFast）；能走捷径就只往命令流写两条：
//   PATCH：原生侧把「代表」的逐 RenderObject uniform 组（objectGroup 等非共享组）整块拷进本物体自己的组，再按布局把本物体的世界矩阵、
//          法线矩阵、世界位置写进去（addon/commands.cpp，法线矩阵的运算照搬 three Matrix3.getNormalMatrix，f64 算完再转 f32）；
//   上次这条 RenderObject 走 three 原路径时 backend.draw 编出的 DRAW 字（重放 pso、顶点 / 索引缓冲、各 bind group 句柄和绘制参数。静态实例的首尾范围按相机重算）。
// 命令在流里的位置就是 three 本来发 draw 的位置，所以嵌套渲染（阴影图）、视口贴图拷贝、共享组（相机）的写入顺序与 three 完全相同，不需要快照或切段。
//
// Render objects with the same NodeBuilderState, material and original source share a uniform layout.
// Only solid overrides with proven inputs (overrideInputs) can also share across sources.
// For the node types allowed by classify, only transforms and positions vary per object. Other inputs come
// from the material, the scene, a fixed reference or a constant. The first record for each group and
// nodeFrame.renderId takes the Three path and supplies that render's representative uniform values.
// 材质不是每帧 FULL 刷新（没有 TSL 节点）时，three 对没变的物体不重写 uniform 组：RENDER / FRAME 级的值在非共享组里会停在旧值，拷代表会不同，
// 所以这种组合不走捷径（classify 的 timedInObject）。
//
// 每次走捷径前逐项确认 three 原路径不会做任何别的事（tryFast），任何一项不满足就走 three 原路径并重新登记：
// 材质 version / override 材质 version、RenderObject.needsUpdate（动态缓存键、裁剪）、needsGeometryUpdate、attribute 与索引的 version、
// 绘制参数的输入（drawRange、instance 数、group）、贴图绑定（换了贴图或 version 变了）、贴图重分配代际、管线（照 three 每次调 Pipelines.updateForRender）。
// RENDER / FRAME 级的 updateBefore / updateAfter（阴影图等）照 three 调，nodeFrame 按 renderId 去重，与 three 逐物体触发结果相同。
// 记录的寿命跟着 three 的 RenderObject：材质 / 物体 / lightsNode dispose 时 three 会释放它的管线、绑定、节点（RenderObjects.createRenderObject 的 onDispose），
// 句柄 id 马上会被别的资源复用，所以登记时挂在 ro.onDispose 上把记录摘掉（_drop），之后不再重放。几何 dispose 不带走 RenderObject，tryFast 看 ro.attributes 是否被清。
// 物体级的退回条件（occlusionTest、onBeforeRender、ArrayCamera）登记时记下快照，tryFast 每次比对：游戏中途改了就退回 three 原路径。
// 不认识的一律退回 three 原路径（jsEveryFrame），原因计数进 stats，describe().frame.scene 报。
import Object3DNode from 'three/src/nodes/accessors/Object3DNode.js';
import ModelNode, { modelNormalMatrix } from 'three/src/nodes/accessors/ModelNode.js';
import VelocityNode from 'three/src/nodes/accessors/VelocityNode.js';
import EnvironmentNode from 'three/src/nodes/lighting/EnvironmentNode.js';
import { textureMatrix } from 'three/tsl';
import { materialEnvIntensity, materialEnvRotation, materialRefractionRatio } from 'three/src/nodes/accessors/MaterialProperties.js';
import { Object3D } from 'three/src/core/Object3D.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';
import { Matrix3 } from 'three/src/math/Matrix3.js';
import { instanceRange } from './instanceRange.js';
import { setRecordInstances } from '../CommandStream.js';
import { codedError } from '../../../engine/core/base/errorHints.js';

const _n3 = new Matrix3();

// 与 addon/commands.cpp 的 PATCH 一致
export const PATCH_MAT4 = 1, PATCH_NORMAL = 2, PATCH_POS = 3, PATCH_PREV = 4;

const BASE_ON_BEFORE_RENDER = Object3D.prototype.onBeforeRender;

// three 的 OBJECT 级 uniform 里，update 只读 frame.material 与 frame.scene、不读物体的那几个（MaterialProperties.js：
// 环境图强度 = envMap ? material.envMapIntensity : scene.environmentIntensity；环境图旋转 = 场景或材质的 rotation；折射率 = material.refractionRatio）。
// 代表与本物体同材质、同一次 render（renderId 相同 = 同一个 scene），所以代表算出的值就是本物体的；值变了时代表的材质观察器
// 照 three 自己的判定（材质属性、scene.environmentIntensity / environmentRotation / 环境图 version）做 FULL 刷新，捷径拷到的就是新值。
// 只认这几个具体节点，不按「onReference 返回 material」猜：onObjectUpdate 的回调里读不读 object 从外面看不出来。
const MATERIAL_SCENE_UNIFORMS = new Set([materialEnvIntensity, materialEnvRotation, materialRefractionRatio]);

// AO and shadow overrides can have the same program but borrow different
// coverage from their sources. Only share when every live object uniform is
// patched, or is a checked scalar of Three's solid shadow material.
function overrideInputs(state, where, patched) {
  const checks = [];
  for (const [node, bindings] of where) {
    if (patched.has(node)) continue;
    if (!node.isUniformNode || node.updateType !== NodeUpdateType.NONE || typeof node.value !== 'number') return null;
    const ref = state.updateNodes.find(n => n.node === node);
    if (ref && !(ref.isMaterialReferenceNode && ref.material === null && ref.property === 'opacity')) return null;
    for (let i = 0; i < bindings.length; i += 2) {
      const u = bindings[i + 1];
      if (u.getType?.() !== 'float') return null;
      checks.push({ group: bindings[i], offset: u.offset, node: ref ? null : node });
    }
  }
  return checks;
}

function solidOverride(source, material, checks) {
  return (checks.length === 0 || material.isShadowPassMaterial === true) &&
    !source.transparent && !source.alphaTest && !source.alphaHash && !source.alphaMap &&
    !source.transmission && !source.displacementMap && !source.isNodeMaterial;
}

/** 一种（NodeBuilderState）的分类结果：能否走捷径、为什么不能、补丁表（非共享 uniform 组序号, 种类, 字节偏移）。按 state 缓存，state 的节点表建好后不变。 */
function classify(ro, source) {
  const state = ro.getNodeBuilderState();
  const no = reason => ({ ok: false, reason });
  // EnvironmentNode 在材质自带 envMap 时是 OBJECT 级：updateBefore 只按 frame.material 取 envMap、把 PMREM 贴图换上，只看材质。
  // 捷径照 three 调 updateBefore，换了贴图由 tryFast 的贴图检查退回 three 原路径
  for (const n of state.updateBeforeNodes) if (n.updateBeforeType === NodeUpdateType.OBJECT && !(n instanceof EnvironmentNode)) return no(`updateBefore ${n.type}`);
  for (const n of state.updateAfterNodes) if (n.updateAfterType === NodeUpdateType.OBJECT && !(n instanceof VelocityNode) && !(n.type === 'EventNode' && n.eventType === 'afterObject')) return no(`updateAfter ${n.type}`);
  // 非共享 uniform 组里每个 uniform 节点 -> [组序号, uniform, 组序号, uniform, ...]：同一个节点可能在组里声明两次
  // （顶点与片元阶段各编一份，例如 velocity MRT 下的 modelWorldMatrix），每一处都要补
  const groups = [], where = new Map(), textureUniforms = new Set();
  let clusterIndex = null;
  // A MaterialReferenceNode's texture node is shared by every material with
  // this program. Its value can still belong to the preceding draw. Identify
  // direct material properties by node identity, never by texture equality.
  const mapProperties = new Map();
  for (const ref of state.updateNodes) {
    if (ref.isMaterialReferenceNode && ref.material === null && ref.node?.isTextureNode &&
        ref.properties?.length === 1) mapProperties.set(ref.node, ref.properties[0]);
  }
  const textureKeys = [];
  let passTexturesOnly = true;
  for (const bg of ro.getBindings()) {
    for (const b of bg.bindings) {
      if (b.isNodeUniformsGroup) {
        if (b.groupNode.shared) {
          if (b.uniforms.some(u => u.nodeUniform?.node === modelNormalMatrix)) return no('shared modelNormalMatrix');
          continue;
        }
        const gi = groups.length;
        groups.push(b);
        for (const u of b.uniforms) { const w = where.get(u.nodeUniform.node); if (w) w.push(gi, u); else where.set(u.nodeUniform.node, [gi, u]); }
      } else if (b.isSampler) {
        if (b.textureNode === undefined) return no(`binding ${b.constructor.name}`);
        // TextureNode 的贴图矩阵 / flipY uniform（OBJECT 级）只读 baseNode.value 这张贴图本身（offset / repeat / rotation、图像类型）。
        // 贴图来自材质引用或固定贴图：代表与本物体同材质即同一张贴图；换了贴图由 tryFast 的贴图检查退回
        const base = b.textureNode.getBase();
        textureKeys.push(mapProperties.get(base));
        // The lighting context can also bind the AO render target in a shadow
        // shader. Each draw retains its own descriptors and version checks.
        if (!base.value?.isRenderTargetTexture || mapProperties.has(base)) passTexturesOnly = false;
        // r188 caches UV uniforms in a private WeakMap keyed by the base node.
        // Match the actual node, not all mat3 uniforms (user code can read object).
        if (base.isTextureNode && base.value?.isTexture && base.updateMatrix) textureUniforms.add(textureMatrix(base));
        if (base._flipYUniform) textureUniforms.add(base._flipYUniform);
      } else if (b.isStorageBuffer && ro.lightsNode?.isClusteredLightsNode === true &&
                 b.nodeUniform != null && b.nodeUniform === ro.lightsNode._lightIndexes) {
        // Three tags the view's compute-written index grid as objectGroup. Only
        // this exact node is common to all draws, never arbitrary user storage.
        clusterIndex = b.nodeUniform;
      } else if (b.isUniformBuffer || b.isStorageBuffer) {
        if (!(b.groupNode && b.groupNode.shared)) return no(`binding ${b.constructor.name}`);
      }
    }
  }
  if (groups.length === 0) return no('no object uniform group');
  const patches = [], patched = new Set();
  const patch = (uniformNode, kind) => {
    const w = where.get(uniformNode);
    if (w === undefined) return false;
    patched.add(uniformNode);
    for (let i = 0; i < w.length; i += 2) patches.push(w[i], kind, w[i + 1].offset * 4);
    return true;
  };
  const alwaysFull = state.observer.hasNode === true;
  let velocity = null;
  for (const n of state.updateNodes) {
    const t = n.updateType;
    if (t === NodeUpdateType.OBJECT) {
      // ModelNode 是「当前物体」的节点：它的 update 把 object3d 设成正在画的物体，所以第一次画完后 object3d 不再是 null，不能按它判断
      const current = n instanceof ModelNode || (n instanceof Object3DNode && n.object3d === null);
      if (current) {
        const kind = n.scope === Object3DNode.WORLD_MATRIX ? PATCH_MAT4 : n.scope === Object3DNode.POSITION ? PATCH_POS : 0;
        if (kind === 0) return no(`Object3DNode ${n.scope}`);
        if (!patch(n.uniformNode, kind)) return no(`Object3DNode ${n.scope} not in an object group`);
      } else if (n instanceof VelocityNode) {
        // 上一帧矩阵归 three（VelocityNode 模块私有的表）：捷径照 three 的顺序调它的 update 取值、画完调 updateAfter 记下本帧的，原生侧只写进组。
        // 相机的上一帧矩阵在共享的 renderGroup，按帧去重，由代表那次 three 原路径更新
        if (velocity !== null || !patch(n.previousModelWorldMatrix, PATCH_PREV)) return no('VelocityNode not in an object group');
        velocity = n;
      } else if (n.isUniformGroup === true) {
        // objectGroup 自己：update 只把组标成要更新（three 随后逐项比较写入），捷径整组拷，效果相同
      } else if (MATERIAL_SCENE_UNIFORMS.has(n) || textureUniforms.has(n)) {
        // 只取决于材质与场景 / 只取决于贴图：拷代表的（见 MATERIAL_SCENE_UNIFORMS、上面的 textureUniforms）
      } else if (n === modelNormalMatrix) {
        // r188 can keep this pure matrix updater after eliminating the last shader
        // read (e.g. a standard material with no lights). Only live bindings need a patch.
        // All shared groups have been checked above. Unknown update nodes still fall back.
        if (where.has(n)) patch(n, PATCH_NORMAL);
      } else if (n.isMaterialReferenceNode === true || n instanceof Object3DNode) {
        // 值只取决于材质 / 固定对象：代表算的就是本物体的
      } else if (typeof n.updateReference === 'function' && 'property' in n && n.object !== null && n.object !== undefined) {
        // ReferenceNode 指定了对象
      } else {
        return no(`object node ${n.type}${n.name ? ' ' + n.name : ''}`);
      }
    } else if ((t === NodeUpdateType.RENDER || t === NodeUpdateType.FRAME) && !alwaysFull) {
      // three 对没变的物体不重写非共享组：这类值进了非共享组就不能拷代表的
      for (const c of [n, n.uniformNode, n.node]) if (c && where.has(c)) return no(`timedInObject ${n.type}`);
      if (n.isAnalyticLightNode === true) {
        // 解析灯节点的 uniform 在共享 renderGroup，每帧由代表更新一次；仅当自定义节点落进非共享 objectGroup 时回退
        for (const c of [n.colorNode, n.baseColorNode, n.groundColorNode, n.cutoffDistanceNode, n.decayExponentNode, n.coneCosNode, n.penumbraCosNode, n.lightPositionNode, n.shadowColorNode]) {
          if (c && where.has(c)) return no(`timedInObject ${n.type}`);
        }
      } else if (!n.isUniformNode && n.isUniformGroup !== true && n.uniformNode === undefined && n.node === undefined) return no(`timed node ${n.type}`);
    }
  }
  const checks = source && passTexturesOnly && !clusterIndex ? overrideInputs(state, where, patched) : null;
  return { ok: true, reason: '', groupCount: groups.length, patches: Int32Array.from(patches), velocity, clusterIndex, textureKeys, checks };
}

/** 绘制记录表归 renderer（不挂在 drawingPipeline 上：three 示例与游戏可以换掉 renderer.drawingPipeline，例如 MeshletDrawingPipeline，
 *  而 _renderObjectDirect 照样会被调到）。构造时先查要用的 three 内部接口还在，three 升级改了名字就直接失败，不静默退回。 */
export class RecordTable {
  constructor(renderer) {
    const missing = [
      ['Renderer._renderObjectDirect / _handleObjectFunction', renderer._handleObjectFunction === renderer._renderObjectDirect],
      ['Renderer._currentRenderContext / _currentSourceMaterial / _currentRenderBundle', '_currentRenderContext' in renderer && '_currentSourceMaterial' in renderer && '_currentRenderBundle' in renderer],
    ].filter(([, ok]) => !ok).map(([name]) => name);
    if (missing.length) throw codedError('native-three-internals', `RecordTable: three internals it relies on are missing or changed: ${missing.join(', ')}`);
    this.renderer = renderer;
    // false = 每个物体都走 three 原路径（cppscene-bench --no-records 测改前；cppscene-verify 的对照一侧）
    this.enabled = true;
    // 探针（诊断）：本该走捷径时改走 three 原路径，画完把 three 写出的非共享 uniform 组与捷径会写的逐字节比较，第一处不同记进 probeLog
    this.probe = false;
    this.probeLog = [];
    this._probe = null;
    this._byObject = new WeakMap();   // Object3D -> 记录数组（不同材质 / renderContext / lightsNode / override 材质 / passId 各一条）
    // RenderObjects whose onDispose already drops their records. A RenderObject outlives its records (it gets a new one every time it is captured again),
    // so the hook goes on once per RenderObject: wrapping onDispose per record nests one closure per capture, and a RenderObject captured every frame
    // (the output quad, whose pass nodes render the scene inside its own draw) then overflows the stack when three finally disposes it
    this._hooked = new WeakSet();
    this._classes = new WeakMap();    // NodeBuilderState -> classify 结果
    this._keys = new WeakMap();           // state -> material -> representative
    this._overrideKeys = new WeakMap();   // override -> state -> source material (or proven class) -> representative
    // 本帧计数：fast 走了捷径；js 走 three 原路径，按原因分
    this.stats = { frame: -1, fast: 0, js: 0, reasons: new Map() };
  }

  _count(reason) {
    const s = this.stats, f = this.renderer.info.frame;
    if (s.frame !== f) { s.frame = f; s.fast = 0; s.js = 0; s.reasons.clear(); }
    if (reason === null) { s.fast++; return; }
    s.js++;
    s.reasons.set(reason, (s.reasons.get(reason) || 0) + 1);
  }

  /** 一帧的摘要：describe().frame.scene 用。 */
  summary() {
    const s = this.stats;
    if (s.frame !== this.renderer.info.frame - 1 && s.frame !== this.renderer.info.frame) return { fast: 0, js: 0, reasons: [] };
    const reasons = [...s.reasons].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([reason, count]) => ({ reason, count }));
    return { fast: s.fast, js: s.js, reasons };
  }

  _find(object, material, ctx, lightsNode, source, passId) {
    const list = this._byObject.get(object);
    if (list === undefined) return undefined;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (r.material === material && r.ctx === ctx && r.lightsNode === lightsNode && r.source === source && r.passId === passId) return r;
    }
    return undefined;
  }

  /** 能走捷径就写好命令并返回 true；否则返回 false，调用方走 three 原路径，之后调 capture。 */
  tryFast(object, material, camera, lightsNode, group, clippingContext, passId) {
    const r = this.renderer;
    const source = r._currentSourceMaterial;
    const rec = this._find(object, material, r._currentRenderContext, lightsNode, source, passId);
    this._pending = rec;
    // Even with replay disabled, beforeSlow needs the matching record to undo native uniform patches.
    if (!this.enabled) return false;
    // Single stepping flushes DRAW immediately. No record reaches capture(),
    // so testing there reported every debug draw as a newly seen object.
    if (r.backend._stream.step) { this._count('stream step mode'); return false; }
    if (rec === undefined) { this._count('new'); return false; }
    if (rec.cls.ok !== true) { this._count(rec.cls.reason); return false; }
    const ro = rec.ro;
    if (object.occlusionTest !== rec.occlusion || object.onBeforeRender !== rec.onBeforeRender || (camera.isArrayCamera === true) !== rec.arrayCamera) { this._count('object state'); return false; }
    const slot = rec.slot, renderId = r._nodes.nodeFrame.renderId;
    if (slot === null || slot.renderId !== renderId || slot.ids === null) { this._count('representative'); return false; }   // 本次 render 这一类还没有代表：本物体当代表
    const geometry = object.geometry;
    if (ro.version !== material.version || (source !== null && ro.sourceMaterialVersion !== source.version)) { this._count('material version'); return false; }
    if (rec.sharedOverride) {
      const checks = rec.cls.checks;
      if (!solidOverride(source, material, checks) || source.side !== rec.side || source.shadowSide !== rec.shadowSide) {
        this._count('override coverage'); return false;
      }
      for (let i = 0; i < checks.length; i++) {
        const c = checks[i], value = c.node ? c.node.value : material.opacity;
        if (!Object.is(slot.groups[c.group].buffer[c.offset], Math.fround(value))) { this._count('override scalar'); return false; }
      }
    }
    // clippingContext 为 null（three 的背景网格 Background.js 就这样入列）= 不裁剪且永不变：three 的 RenderObject.clippingNeedsUpdate 对 null 恒为 false，
    // 节点也不建裁剪；所以 null 对 null 等价，只有非 null 的才比 version
    if (rec.clipping !== clippingContext || (clippingContext !== null && clippingContext.version !== rec.clippingVersion)) { this._count('clipping'); return false; }
    // geometry.dispose() 不 dispose RenderObject：three 只释放顶点状态与缓冲并把 ro.attributes 置 null（RenderObject.onGeometryDispose），下一次原路径画时重新取。
    // 记录里的 DRAW 字还指着已释放的顶点 / 索引缓冲句柄，所以 null 了就退回 three 原路径重登记
    if (ro.attributes === null) { this._count('geometry disposed'); return false; }
    if (ro.geometry !== geometry || ro.needsGeometryUpdate || ro.needsUpdate) { this._count('render object update'); return false; }
    // A captured direct draw owns its index binding and instance count.
    if (geometry.index !== rec.index || ro.getIndirect() != null ||
        (geometry.isInstancedBufferGeometry && !object.isInstancedMesh && geometry.instanceCount !== rec.instanceCount)) {
      this._count('draw parameters'); return false;
    }
    const dr = geometry.drawRange;
    if (rec.group !== group || dr.start !== rec.drStart || dr.count !== rec.drCount || object.count !== rec.count || (group !== null && (group.start !== rec.gStart || group.count !== rec.gCount))) { this._count('draw parameters'); return false; }
    const av = rec.attrs;
    for (let i = 0; i < av.length; i += 2) { const a = av[i]; if ((a.isInterleavedBufferAttribute ? a.data.version : a.version) !== av[i + 1]) { this._count('attribute version'); return false; } }
    // updateBefore 先于贴图检查：OBJECT 级的（EnvironmentNode）按本物体的材质把 PMREM 贴图换上，之前别的材质的物体可能刚换成别的贴图，
    // 只有换完再比才知道本物体的绑定还对不对。退回 three 原路径时它再调一次：OBJECT 级的只按材质赋值（重复无害），RENDER / FRAME 级的按 renderId 去重
    const nodes = r._nodes, state = rec.state;
    if (state.updateBeforeNodes.length > 0) nodes.updateBefore(ro);
    // The grid can grow or be disposed and recreated. Match Three Bindings._update
    // after updateBefore, even if the native handle number has been recycled.
    if (rec.cls.clusterIndex !== null) {
      const node = rec.cls.clusterIndex, a = rec.grid;
      if (!a || lightsNode?._lightIndexes !== node || node.value !== a ||
          a.version !== rec.gridVersion || r._attributes.get(a).generation !== rec.gridGeneration) {
        this._count('cluster grid'); return false;
      }
    }
    const tx = rec.textures;
    for (let i = 0; i < tx.length; i++) {
      const b = tx[i], texture = b.texture;
      const key = rec.cls.textureKeys[i];
      if ((key === undefined ? b.textureNode.value : material[key]) !== texture) { this._count('texture'); return false; }
      if (b.version !== texture.version) {
        // ClusteredLightsNode rewrites the light data every view. A textureLoad
        // can reuse its descriptor only after this version has been uploaded.
        if (rec.cls.clusterIndex && texture === lightsNode._lightsTexture) {
          if (b.isSampledTexture) {
            const data = r._textures.get(texture);
            if (data.version === texture.version && data.generation === b.generation && !data.isDefaultTexture) continue;
          } else if (b.samplerKey === r.backend._resolveSampler(b, true)) continue;
        }
        this._count('texture'); return false;
      }
    }
    if (rec.reallocGen !== r.backend._texReallocGen) { this._count('texture realloc'); return false; }
    // 管线：代表在本次 renderId 已为同 (state, material, ctx) 跑过 updateForRender；
    // 只要代表 PSO、ctx、正反面（负缩放）与本记录一致，直接跳过昂贵的 needsRenderUpdate 检查。
    ro.camera = camera;
    const cw = object.isMesh === true && object.matrixWorld.determinantAffine() < 0;
    if (!(slot.repCtx === rec.ctx && slot.repPso === rec.pso && slot.repCw === cw && rec.cw === cw)) {
      r._pipelines.updateForRender(ro);
      if (r.backend.get(ro.pipeline).pipeline !== rec.pso) { this._count('pipeline'); return false; }
      rec.cw = cw;
    }
    ro.drawRange = dr;
    ro.group = group;
    let drawn = rec.instanceCount;
    if (object.isInstancedMesh) {
      const range = instanceRange(ro, rec.vertexCount, drawn);
      drawn = range?.count ?? drawn;
      setRecordInstances(rec.draw, range?.first ?? 0, drawn);
    }
    if (this.probe) { this._probe = { rec, expect: this._expected(rec, slot, nodes, ro, object), draw: rec.draw.slice() }; this._count('probe'); return false; }
    // PATCH + 重放 DRAW
    const vel = rec.cls.velocity;
    if (vel !== null) nodes.getNodeFrameForRender(ro).updateNode(vel);
    r.backend._stream.recordDraw(rec.ids, slot.ids, rec.cls.patches, object.matrixWorld.elements,
      vel === null ? null : vel.previousModelWorldMatrix.value.elements, rec.draw);
    rec.jsStale = true;
    if (drawn !== rec.instanceCount) r.frame.trimmedInstances += rec.instanceCount - drawn;
    if (drawn > 0) r.info.update(object, rec.vertexCount, drawn);
    if (state.updateAfterNodes.length > 0) nodes.updateAfter(ro);
    this._count(null);
    return true;
  }

  /** 探针：捷径会写进本物体各非共享组的字节（代表的 JS 影子 + 矩阵补丁，照 PATCH 的写法）。 */
  _expected(rec, slot, nodes, ro, object) {
    const out = slot.groups.map(g => new Float32Array(g.buffer));
    const pt = rec.cls.patches, e = object.matrixWorld.elements;
    let prev = null;
    if (rec.cls.velocity !== null) { nodes.getNodeFrameForRender(ro).updateNode(rec.cls.velocity); prev = rec.cls.velocity.previousModelWorldMatrix.value.elements; }
    for (let k = 0; k < pt.length; k += 3) {
      const f = out[pt[k]], kind = pt[k + 1], o = pt[k + 2] >> 2;
      if (kind === PATCH_MAT4) for (let i = 0; i < 16; i++) f[o + i] = e[i];
      else if (kind === PATCH_PREV) for (let i = 0; i < 16; i++) f[o + i] = prev[i];
      else if (kind === PATCH_POS) { f[o] = e[12]; f[o + 1] = e[13]; f[o + 2] = e[14]; }
      else if (kind === PATCH_NORMAL) { const n = _n3.getNormalMatrix(object.matrixWorld).elements; f[o] = n[0]; f[o + 1] = n[1]; f[o + 2] = n[2]; f[o + 4] = n[3]; f[o + 5] = n[4]; f[o + 6] = n[5]; f[o + 8] = n[6]; f[o + 9] = n[7]; f[o + 10] = n[8]; }
    }
    return out;
  }

  /** 探针：three 原路径画完后比较。 */
  _probeCompare(rec, ro) {
    const pr = this._probe;
    this._probe = null;
    if (pr === null || pr.rec !== rec || this.probeLog.length >= 20) return;
    const b = this.renderer.backend;
    const got = b._lastDrawWords.subarray(0, b._lastDrawLen);
    if (ro === rec.ro && (got.length !== pr.draw.length || got.some((w, i) => w !== pr.draw[i]))) this.probeLog.push({ object: rec.ro.object.name || rec.ro.object.type, what: 'draw words', got: [...got], want: [...pr.draw] });
    const groups = [];
    for (const bg of rec.ro.getBindings()) for (const x of bg.bindings) if (x.isNodeUniformsGroup && !x.groupNode.shared) groups.push(x);
    for (let g = 0; g < groups.length; g++) {
      const a = new Uint32Array(groups[g].buffer.buffer, groups[g].buffer.byteOffset, pr.expect[g].length), w = new Uint32Array(pr.expect[g].buffer);
      for (let i = 0; i < w.length; i++) {
        if (a[i] === w[i]) continue;
        const u = groups[g].uniforms.filter(u => u.offset <= i).pop();
        this.probeLog.push({ object: rec.ro.object.name || rec.ro.object.type, material: rec.material.type, what: `group ${groups[g].name} float ${i} (${u ? u.name : '?'} @${u ? u.offset : '?'} ${u ? u.nodeUniform.node.constructor.name + ':' + (u.nodeUniform.node.scope ?? u.nodeUniform.node.name ?? '') : ''})`, got: new Float32Array(a.buffer, a.byteOffset)[i], want: pr.expect[g][i], frame: this.renderer.info.frame });
        return;
      }
    }
  }

  /** 记录 rec 的 RenderObject 被 three 释放了：摘掉，并让用它当代表的槽失效（它的 uniform 组句柄已还给原生，别的记录不能再拷）。 */
  _drop(rec) {
    rec.dead = true;
    const list = this._byObject.get(rec.ro.object);
    if (list !== undefined) { const i = list.indexOf(rec); if (i >= 0) list.splice(i, 1); }
    this._release(rec);
  }

  /** three disposed this RenderObject: every record still listed for it goes. @param {any} ro */
  _dropRo(ro) {
    const list = this._byObject.get(ro.object);
    if (list !== undefined) for (const rec of list.filter(x => x.ro === ro)) this._drop(rec);
  }

  _release(rec) {
    if (rec.slot !== null && rec.slot.ids === rec.ids) rec.slot.ids = null;
    rec.slot = null;
  }

  /** 走 three 原路径之前：这条记录的原生 uniform 组被捷径改写过时，让 three 这一次把它整组重写（逐项比较的缓存置 NaN，
   *  并让材质观察器把它当第一次见，刷新判定一定是 FULL），否则 three 会以为没变而不写，留下捷径写的旧矩阵。 */
  beforeSlow() {
    // the record tryFast found goes back to the caller, which hands it to capture: the draw in between may render again (a pass node's updateBefore
    // renders the scene inside the output quad's draw) and that nested draw runs tryFast / capture on this same table
    const rec = this._pending;
    this._pending = undefined;
    this.renderer.backend._lastDrawRo = null;
    if (rec === undefined || !rec.jsStale) return rec;
    rec.jsStale = false;
    for (const bg of rec.ro.getBindings()) for (const b of bg.bindings) if (b.isNodeUniformsGroup && !b.groupNode.shared) b.values.fill(NaN);
    rec.ro.getMonitor().renderObjects.delete(rec.ro);
    return rec;
  }

  /** three 原路径画完后登记（或刷新）这条记录（rec：beforeSlow 交回的、tryFast 找到的那条）；backend.draw 走的是简单路径时才有可重放的 DRAW 字。 */
  capture(rec, object, material, lightsNode, group, clippingContext, passId) {
    const r = this.renderer, backend = r.backend;
    const ro = backend._lastDrawRo;
    backend._lastDrawRo = null;
    if (rec !== undefined && rec.dead) rec = undefined;   // 这一帧里 dispose 了：按没有处理，下面用新的 ro 建新记录
    if (this._probe !== null) this._probeCompare(rec, ro);
    if (ro === null || ro === undefined || ro.object !== object || ro.material !== material) return;
    if (rec === undefined || rec.ro !== ro) {
      rec = { ro, dead: false, occlusion: false, onBeforeRender: null, arrayCamera: false, material, ctx: r._currentRenderContext, lightsNode, source: r._currentSourceMaterial, passId, cls: null, state: null, ids: null,
        draw: null, attrs: [], textures: [], jsStale: false, slot: null };
      let list = this._byObject.get(object);
      if (list === undefined) { list = []; this._byObject.set(object, list); }
      const old = list.findIndex(x => x.material === material && x.ctx === rec.ctx && x.lightsNode === lightsNode && x.source === rec.source && x.passId === passId);
      if (old >= 0) { this._release(list[old]); list[old] = rec; } else list.push(rec);
      // three 释放这个 RenderObject 时（材质 / 物体 / lightsNode dispose）记录一起走
      if (!this._hooked.has(ro)) {
        this._hooked.add(ro);
        const onDispose = ro.onDispose;
        ro.onDispose = () => { onDispose(); this._dropRo(ro); };
      }
    }
    const state = ro.getNodeBuilderState();
    if (rec.state !== state) {
      rec.state = state;
      let cls = this._classes.get(state);
      if (cls === undefined) { cls = classify(ro, rec.source); this._classes.set(state, cls); }
      rec.cls = cls;
      rec.ids = null;
    }
    // 按物体的退回原因（不随 state 变的那些）
    let why = null;
    if (object.isBatchedMesh) why = 'BatchedMesh';
    else if (object.occlusionTest === true) why = 'occlusionTest';
    else if (object.onBeforeRender !== BASE_ON_BEFORE_RENDER) why = 'onBeforeRender';
    else if (ro.camera.isArrayCamera) why = 'ArrayCamera';
    else if (r._currentRenderBundle !== null) why = 'render bundle';
    if (why !== null) { rec.cls = { ok: false, reason: why }; rec.state = null; return; }
    if (rec.cls.ok !== true) return;
    rec.occlusion = object.occlusionTest; rec.onBeforeRender = object.onBeforeRender; rec.arrayCamera = ro.camera.isArrayCamera === true;
    // 非共享 uniform 组的原生句柄、贴图绑定
    const ids = rec.ids || (rec.ids = new Uint32Array(rec.cls.groupCount));
    const jsGroups = rec.groups = [];
    let gi = 0;
    rec.textures.length = 0;
    rec.grid = null;
    for (const bg of ro.getBindings()) {
      for (const b of bg.bindings) {
        if (b.isNodeUniformsGroup && !b.groupNode.shared) {
          ids[gi++] = backend.get(b).id;
          jsGroups.push(b);
        } else if (b.isSampler) {
          rec.textures.push(b);
        } else if (b.isStorageBuffer && rec.cls.clusterIndex && b.nodeUniform === rec.cls.clusterIndex) {
          const bound = backend.get(b);
          if (bound.attribute === b.attribute && bound.generation !== undefined) {
            rec.grid = bound.attribute;
            rec.gridVersion = rec.grid.version;
            rec.gridGeneration = bound.generation;
          }
        }
      }
    }
    // DRAW 字
    const len = backend._lastDrawLen;
    if (rec.draw === null || rec.draw.length !== len) rec.draw = new Uint32Array(len);
    rec.draw.set(backend._lastDrawWords.subarray(0, len));
    rec.pso = backend.get(ro.pipeline).pipeline;
    rec.cw = object.isMesh === true && object.matrixWorld.determinantAffine() < 0;
    rec.reallocGen = backend._texReallocGen;
    const params = ro.getDrawParameters();
    rec.vertexCount = params.vertexCount; rec.instanceCount = params.instanceCount;
    const geometry = object.geometry, dr = geometry.drawRange;
    rec.index = geometry.index;
    rec.group = group; rec.drStart = dr.start; rec.drCount = dr.count; rec.count = object.count;
    rec.gStart = group !== null ? group.start : 0; rec.gCount = group !== null ? group.count : 0;
    rec.clipping = clippingContext; rec.clippingVersion = clippingContext !== null ? clippingContext.version : -1;
    const attrs = rec.attrs;
    attrs.length = 0;
    for (const a of ro.getAttributes()) attrs.push(a, a.isInterleavedBufferAttribute ? a.data.version : a.version);
    const index = ro.getIndex();
    if (index !== null) attrs.push(index, index.version);
    // A shared pass material borrows uniforms such as opacity from its current source.
    let keys = this._keys, owner = ro.material;
    rec.sharedOverride = rec.source != null && rec.cls.checks !== null && solidOverride(rec.source, ro.material, rec.cls.checks);
    if (rec.source != null) {
      keys = this._overrideKeys.get(ro.material);
      if (keys === undefined) { keys = new WeakMap(); this._overrideKeys.set(ro.material, keys); }
      owner = rec.sharedOverride ? rec.cls : rec.source;
      rec.side = rec.source.side;
      rec.shadowSide = rec.source.shadowSide;
    }
    let mats = keys.get(state);
    if (mats === undefined) { mats = new WeakMap(); keys.set(state, mats); }
    let slot = mats.get(owner);
    if (slot === undefined) { slot = { renderId: -1, ids: null, groups: null, repPso: 0, repCw: false, repCtx: null }; mats.set(owner, slot); }
    if (slot.renderId !== r._nodes.nodeFrame.renderId) {
      slot.renderId = r._nodes.nodeFrame.renderId;
      slot.ids = ids;
      slot.groups = jsGroups;
      slot.repPso = rec.pso;
      slot.repCw = rec.cw;
      slot.repCtx = rec.ctx;
    }
    rec.slot = slot;
  }
}

/** renderer.init() 之后才有的 three 内部接口（NodeManager 在 init 里建）。 */
export function checkRecordInternals(renderer) {
  const nodes = renderer._nodes;
  const ok = typeof nodes?.nodeFrame?.renderId === 'number' && typeof nodes.updateBefore === 'function' && typeof nodes.updateAfter === 'function' &&
    typeof renderer._pipelines?.updateForRender === 'function';
  if (!ok) throw codedError('native-three-internals', 'RecordTable: three internals it relies on are missing or changed: NodeManager.nodeFrame.renderId / updateBefore / updateAfter, Renderer._pipelines.updateForRender');
}
