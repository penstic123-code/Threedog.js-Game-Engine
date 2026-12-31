// 绘制记录：three 的 _renderObjectDirect（查 RenderObject、刷新判定、节点更新、绑定更新、backend.draw）在稳态下的捷径。
// 普通绘制和重放都通过 DRAW_LIST 进入 C++。tryFast 只写模板偏移、实例范围、代表的句柄和变化的矩阵。
// addon/scene_patch.cpp 拷贝代表的非共享 uniform 组，按布局写世界矩阵、法线矩阵和世界位置。
// addon/commands.cpp 从模板读取管线、顶点、索引与绑定组，按原顺序提交。代表在 prepare 中保留 Three 的节点更新。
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
import { BufferAttributeNode, EventDispatcher, InstancedMesh, Matrix4, ReferenceAttributeNode } from 'three/webgpu';
import { MaterialReferenceNode, Mesh, MeshBasicMaterial, MeshStandardMaterial, ReferenceNode, RendererReferenceNode, UserDataNode } from 'three/webgpu';
import ModelNode, { modelNormalMatrix } from 'three/src/nodes/accessors/ModelNode.js';
import VelocityNode from 'three/src/nodes/accessors/VelocityNode.js';
import EnvironmentNode from 'three/src/nodes/lighting/EnvironmentNode.js';
import PMREMNode from 'three/src/nodes/pmrem/PMREMNode.js';
import { renderGroup, textureMatrix, toneMappingExposure, velocity as stockVelocity } from 'three/tsl';
import { materialEnvIntensity, materialEnvRotation, materialRefractionRatio } from 'three/src/nodes/accessors/MaterialProperties.js';
import { Object3D } from 'three/src/core/Object3D.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';
import { Matrix3 } from 'three/src/math/Matrix3.js';
import { DynamicDrawUsage, RenderObjectRefreshType as Refresh } from 'three/src/constants.js';
import RenderObject from 'three/src/renderers/common/RenderObject.js';
import { instanceRange, finishRange, denseSurface, selectRecordRange } from './instanceRange.js';
import { runCandidate } from './meshRuns.js';
import { hasDetailPair } from './detail.js';
import { isStockVelocity } from './motion.js';
import { beforeSettled } from './reflection.js';
import { objectExample, workCounters } from './optimizationReport.js';
import { canProjectSpan, matchesSpanHeader, matchesSpanMember, setRecordInstances, textureGenerationValid } from '../CommandStream.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { hasDirectAttributes, hasDrawNodes, perObjectDraw, sharedDraw } from '../../../engine/render/staticGeometry.js';
import { listOf } from '../../../engine/render/materialClone.js';
import { activeGuideHandler } from '../../../engine/render/backend.js';

const _n3 = new Matrix3();

// 与 addon/commands.cpp 的 PATCH 一致
export const PATCH_MAT4 = 1, PATCH_NORMAL = 2, PATCH_POS = 3, PATCH_PREV = 4;

const BASE_ON_BEFORE_RENDER = Object3D.prototype.onBeforeRender;
const BASE_ON_AFTER_RENDER = Object3D.prototype.onAfterRender;
const BASE_DETERMINANT = Matrix4.prototype.determinantAffine;
const MIN_SPAN = 4;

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

function solidSource(source) {
  return !source.alphaTest && !source.alphaHash && !source.alphaMap && !source.transmission &&
    !source.displacementMap && sharedDraw(source) && !listOf(source)?.length;
}

function solidOverride(source, material, checks) {
  return (checks.length === 0 || material.isShadowPassMaterial === true) && solidSource(source);
}

// Three restores side and displacement, but leaves alpha inputs on the
// override. Different PBR colours/maps are immaterial for a solid source.
// drawIssue separately validates each source, live scalar and pipeline.
function solidShadow(r, source) {
  // An earlier alpha configuration may still own Three's versioned shadow
  // nodes. Never infer their absence solely from a live material field.
  const nodes = r._cacheShadowNodes.get(source);
  return nodes?.version === source.version && nodes.colorNode === null && nodes.depthNode === null && nodes.positionNode === null;
}

function solidHead(r, head, shadow) {
  return head?.allowOverride === true && solidSource(head) && (!shadow || solidShadow(r, head));
}

function compatibleOverride(r, head, source, shadow) {
  if (source === head) return true;
  if (source.allowOverride !== true || source.alphaTest !== head.alphaTest || source.alphaMap !== head.alphaMap) return false;
  return !shadow || (source.side === head.side && source.shadowSide === head.shadowSide && solidShadow(r, source));
}

// The builder's node list is stable. onReference and onObjectUpdate can
// still redirect an existing node to frame.object without a new state.
function stockReference(guard) {
  const { ref, proto, scope, uniform, type } = guard;
  if (!proto || Object.getPrototypeOf(ref) !== proto || ref.updateType !== type ||
      ref.scope !== scope || ref.uniformNode !== uniform || ref.getUpdateType !== proto.getUpdateType ||
      ref.updateReference !== proto.updateReference || ref.update !== proto.update ||
      ref.updateValue !== proto.updateValue || ref.getValueFromReference !== proto.getValueFromReference ||
      !!ref.isMaterialReferenceNode !== (proto === MaterialReferenceNode.prototype)) return false;
  if (proto === ModelNode.prototype) return type === NodeUpdateType.OBJECT;
  // r188 takes the radius from frame.object.geometry even with a fixed
  // transform source. A representative need not draw the same geometry.
  if (proto === Object3DNode.prototype) return ref.object3d != null && scope !== Object3DNode.RADIUS;
  if (proto === MaterialReferenceNode.prototype) {
    // r188 resolves material ?? frame.material on each update and walks
    // properties, not the original property string. The transient reference
    // itself normally changes between materials sharing this program.
    const path = guard.path, live = ref.properties;
    if (ref.material !== guard.material || ref.node !== guard.node || live?.length !== path.length) return false;
    for (let i = 0; i < path.length; ++i) if (live[i] !== path[i]) return false;
    return true;
  }
  if (proto === UserDataNode.prototype) return ref.userData != null;
  if (proto === RendererReferenceNode.prototype) {
    // Three's output quad reads this exact shared exposure from its renderer.
    return ref.renderer != null || (ref === toneMappingExposure && ref.group === renderGroup);
  }
  return proto === ReferenceNode.prototype && (ref.object != null || ref.updateType !== NodeUpdateType.OBJECT);
}

/** 一种（NodeBuilderState）的分类结果：能否走捷径、为什么不能、补丁表（非共享 uniform 组序号, 种类, 字节偏移）。按 state 缓存，state 的节点表建好后不变。 */
function classify(ro, source) {
  const state = ro.getNodeBuilderState();
  const no = reason => ({ ok: false, reason });
  // EnvironmentNode 在材质自带 envMap 时是 OBJECT 级：updateBefore 只按 frame.material 取 envMap、把 PMREM 贴图换上，只看材质。
  // 捷径照 three 调 updateBefore，换了贴图由 tryFast 的贴图检查退回 three 原路径
  for (const n of state.updateBeforeNodes) if (n.updateBeforeType === NodeUpdateType.OBJECT && !(n instanceof EnvironmentNode)) return no(`updateBefore ${n.type}`);
  for (const n of state.updateAfterNodes) {
    if (n.updateAfterType !== NodeUpdateType.OBJECT) continue;
    // Instance.js advances its history after a velocity draw. An arbitrary
    // TSL event can even change the draw range before capture() sees it.
    if (ro.object.isInstancedMesh && !ro.material.isNodeMaterial && n.type === 'EventNode' &&
        n.eventType === 'afterObject' && !state.observer.hasNode) continue;
    return no(`updateAfter ${n.type}`);
  }
  // 非共享 uniform 组里每个 uniform 节点 -> [组序号, uniform, 组序号, uniform, ...]：同一个节点可能在组里声明两次
  // （顶点与片元阶段各编一份，例如 velocity MRT 下的 modelWorldMatrix），每一处都要补
  const groups = [], where = new Map(), textureUniforms = new Set();
  let clusterIndex = null;
  // A MaterialReferenceNode's texture node is shared by every material with
  // this program. Its value can still belong to the preceding draw. Identify
  // direct material properties by node identity, never by texture equality.
  const mapProperties = new Map();
  // r188 ReferenceNode marks its uniformArray OBJECT even for the CSM's
  // renderGroup. The first receiver already packed these splits for this view.
  // Match the actual engine light's reference and buffer, never the TSL name.
  const splitBuffers = new Set(), references = [];
  for (const ref of state.updateNodes) {
    if (ref instanceof VelocityNode && !isStockVelocity(ref)) return no('custom velocity');
    if (ref instanceof Object3DNode || ref instanceof ReferenceNode || ref instanceof RendererReferenceNode || ref.isMaterialReferenceNode) {
      const guard = { ref, proto: Object.getPrototypeOf(ref), scope: ref.scope, uniform: ref.uniformNode, type: ref.updateType };
      if (guard.proto === MaterialReferenceNode.prototype) {
        if (typeof ref.property !== 'string') return no('custom material path');
        guard.material = ref.material;
        guard.node = ref.node;
        guard.path = ref.property.split('.');
      }
      if (!stockReference(guard)) return no(`custom reference ${ref.type}`);
      references.push(guard);
    }
    if (ref instanceof ReferenceNode && ref.property === '_cascades' && ref.object?.isEngineCascade === true &&
        ref.node?.type === 'UniformArrayNode' && ref.node.groupNode === renderGroup &&
        ref.node.array === ref.object._cascades && !Object.hasOwn(ref.node, 'update')) {
      splitBuffers.add(ref.node);
    }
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
  if (groups.length > 8) return no('too many object uniform groups');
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
        // r188 在 update 内按相机与帧号维护历史，原生侧只写进组。
        // 相机的上一帧矩阵在共享的 renderGroup，按帧去重，由代表那次 three 原路径更新
        if (velocity !== null || !patch(n.previousModelWorldMatrix, PATCH_PREV)) return no('VelocityNode not in an object group');
        velocity = n;
      } else if (n.isUniformGroup === true) {
        // objectGroup 自己：update 只把组标成要更新（three 随后逐项比较写入），捷径整组拷，效果相同
      } else if (MATERIAL_SCENE_UNIFORMS.has(n) || textureUniforms.has(n) || splitBuffers.has(n)) {
        // 只取决于材质与场景 / 只取决于贴图：拷代表的（见 MATERIAL_SCENE_UNIFORMS、上面的 textureUniforms）
      } else if (n === modelNormalMatrix) {
        // r188 can keep this pure matrix updater after eliminating the last shader
        // read (e.g. a standard material with no lights). Only live bindings need a patch.
        // All shared groups have been checked above. Unknown update nodes still fall back.
        if (where.has(n)) patch(n, PATCH_NORMAL);
      } else if (n instanceof Object3DNode || n instanceof ReferenceNode || n instanceof RendererReferenceNode) {
        // 值只取决于材质 / 固定对象：代表算的就是本物体的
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
  return { ok: true, reason: '', groupCount: groups.length, patches: Int32Array.from(patches), velocity, clusterIndex, textureKeys, checks, references,
    splitBuffers: splitBuffers.size ? splitBuffers : null };
}

// Instance.js copies the new matrices to the previous-frame attribute in
// updateAfter, after the upload. Track the actual GPU generation and version
// here. getVertexBuffers() also collapses interleaved views to one owner.
function snapshotAttribute(attrs, manager, a) {
  const data = manager.get(a);
  attrs.push(a, data.version, data.generation);
}

// r188 RenderObject.getAttributes builds the vertex owner set in shader
// input order. Only a one-to-one layout can check names in the existing
// upload-version walk. Aliases, missing inputs and node streams use Three.
function directLayout(ro, inputs, buffers) {
  if (Object.getPrototypeOf(ro) !== RenderObject.prototype || !inputs?.length ||
      inputs.length !== buffers.length || inputs.length !== ro.attributes?.length) return false;
  for (let i = 0; i < inputs.length; ++i) {
    const input = inputs[i], a = buffers[i];
    if (input.node !== null || a !== ro.attributes[i] || a.isInterleavedBufferAttribute ||
        ro.attributesId[input.name] !== a.id) return false;
  }
  return true;
}

// The representative has executed the real TSL updates. Special resources
// still need Bindings._update (storage transitions, texture changes, etc.).
// When only UBO bytes can change, preserve Three's updateGroup bookkeeping
// and upload order without rebuilding any descriptor tables.
function refreshUniforms(rec, r, shared) {
  if (!rec.uniformOnly || !textureGenerationValid(rec, r.backend)) return false;
  const tx = rec.textures;
  for (let i = 0; !shared && i < tx.length; ++i) {
    const b = tx[i], texture = b.texture;
    if (!texture || b.textureNode.value !== texture || b.version !== texture.version ||
        texture.isStorageTexture || texture.isVideoTexture || texture.isExternalTexture) return false;
  }
  updateRecordUniforms(r, rec.uniforms, shared);
  return true;
}

export function updateRecordUniforms(r, u, shared = false) {
  for (let i = 0; i < u.length; ++i) {
    const b = u[i];
    if (shared && (!(b.isNodeUniformsGroup || b.isNodeUniformBuffer) || !b.groupNode.shared)) continue;
    if (!r._nodes.updateGroup(b)) continue;
    if (b.update()) r.backend.updateBinding(b);
    if (b.isBuffer && b.updateRanges.length) b.clearUpdateRanges();
  }
}

// r188 Geometries.updateAttribute already records every buffer owner at
// info.render.calls. Read that same map, including the generated index.
function geometryVisited(rec, r) {
  const g = r._geometries, av = rec.attrs;
  if (!av.length || !g.attributeCall) return false;
  const call = r.info.render.calls;
  for (let i = 0; i < av.length; i += 3) if (g.attributeCall.get(av[i]) !== call) return false;
  return g.has(rec.ro.geometry);
}

function publish(rec, id, revision) {
  const slot = rec.slot;
  if (slot.renderId === id && slot.revision === revision && slot.ids !== null) return;
  slot.renderId = id;
  slot.revision = revision;
  slot.ids = rec.ids;
  slot.groups = rec.groups;
  slot.repPso = rec.pso;
  slot.repCw = rec.cw;
  slot.repCtx = rec.ctx;
  const ro = rec.ro, context = ro.renderer.contextNode;
  slot.nodesKey = ro.initialNodesCacheKey;
  slot.sceneId = ro.scene.id;
  slot.lightsId = ro.lightsNode?.id;
  slot.receive = ro.object.receiveShadow;
  slot.contextId = context.id;
  slot.contextVersion = context.version;
}

// For a single camera, r188 RenderObject.getDynamicCacheKey hashes the
// receiveShadow flag, context id/version and NodeManager's environment
// key. Three caches that key by (scene, lights, renderId). A representative
// has already validated this tuple. Clipping remains individual.
function sameNodeInputs(ro, slot) {
  const context = ro.renderer.contextNode;
  return ro.initialNodesCacheKey === slot.nodesKey && ro.scene.id === slot.sceneId &&
    ro.lightsNode?.id === slot.lightsId && ro.object.receiveShadow === slot.receive &&
    context.id === slot.contextId && context.version === slot.contextVersion;
}

// One description of the inputs to r188 RenderObject.getDrawParameters.
// The cached packet already contains the clamped first vertex, vertex and
// instance counts. Counts can change without replacing a BufferAttribute.
// Wireframes use Three's generated index and must check that owner too.
function sameDraw(rec, object, group) {
  const g = object.geometry, dr = g.drawRange;
  if (g.index !== rec.index || g.indirect != null || object.count !== rec.count ||
      (g.isInstancedBufferGeometry && !object.isInstancedMesh && g.instanceCount !== rec.instanceCount) ||
      group !== rec.group || dr.start !== rec.drStart || dr.count !== rec.drCount ||
      group !== null && (group.start !== rec.gStart || group.count !== rec.gCount)) return false;
  const index = rec.material.wireframe === true ? rec.ro.getIndex() : g.index;
  return index === rec.drawIndex && (index ?? g.attributes.position)?.count === rec.itemCount;
}

// r188 also calls node.getObjectAttribute from needsGeometryUpdate. Never
// speculate on a TSL reference path, even if its last buffer is still live.
// Instance.js supplies its own matrix columns, history and optional color.
function dataField(object, name) {
  return Object.getOwnPropertyDescriptor(object, name)?.writable !== undefined;
}

function attributeCallback(state, object) {
  const attrs = state.nodeAttributes;
  if (!attrs) return false;
  let lastRef;
  for (let i = 0; i < attrs.length; ++i) {
    const node = attrs[i].node;
    if (!node || !('attribute' in node)) continue;
    if (Object.hasOwn(node, 'getObjectAttribute') || !dataField(node, 'attribute')) return true;
    const proto = Object.getPrototypeOf(node);
    if (proto === BufferAttributeNode.prototype) continue;
    if (!object.isInstancedMesh || !proto || !node.isReferenceBufferAttributeNode ||
        Object.getPrototypeOf(proto) !== BufferAttributeNode.prototype) return true;
    const ref = node.referenceNode;
    if (!ref) return true;
    if (ref === lastRef) continue; // four columns of one matrix
    lastRef = ref;
    if (ref.object !== null || Object.hasOwn(ref, 'getAttribute') || Object.hasOwn(ref, 'getValueFromReference') ||
        ref.properties?.length !== 1 || ref.properties[0] !== ref.property) return true;
    const base = Object.getPrototypeOf(ref);
    if (ref.property === 'previousInstanceMatrix') {
      if (!base || Object.getPrototypeOf(base) !== ReferenceAttributeNode.prototype || Object.hasOwn(base, 'getAttribute')) return true;
    } else if ((ref.property !== 'instanceMatrix' && ref.property !== 'instanceColor') ||
        base !== ReferenceAttributeNode.prototype || !dataField(object, ref.property)) return true;
  }
  return false;
}

// Inspection has no callbacks or submissions. A failed look-ahead can go
// back to tryFast without replaying any part of an object's render.
function drawIssue(r, rec, object, camera, group, clippingContext, leader, span = null) {
  const { material, source, slot, ro } = rec;
  if (rec.cls.ok !== true) return rec.cls.reason;
  if (!hasDirectAttributes(object.geometry)) return 'custom geometry';
  const direct = rec.directAttributes && !Object.hasOwn(ro, 'needsGeometryUpdate');
  if (!direct && attributeCallback(rec.state, object)) return 'custom node attribute';
  // A program's node list belongs to its builder state. Share the check
  // only inside this callback-free inspection, then recheck before submit.
  // An ordinary draw, even in the same frame, can redirect a TSL reference.
  if ((leader || rec.state.observer.hasNode) && rec.cls.references.length) {
    if (span?._programs.has(rec.cls)) span.work.spanProgramReuses++;
    else {
      if (span) span.work.spanProgramChecks++;
      if (!rec.cls.references.every(stockReference)) return 'reference changed';
      span?._programs.add(rec.cls);
    }
  }
  if (!rec.packet || rec.packet.ids !== rec.ids || rec.packet.cls !== rec.cls) {
    return 'draw packet changed';
  }
  if (object.occlusionTest !== rec.occlusion || object.onBeforeRender !== rec.onBeforeRender || (camera.isArrayCamera === true) !== rec.arrayCamera) return 'object state';
  const geometry = object.geometry;
  if (ro.version !== material.version || (source !== null && ro.sourceMaterialVersion !== source.version)) return 'material version';
  if (rec.sharedOverride) {
    const checks = rec.cls.checks;
    if (!solidOverride(source, material, checks) || source.side !== rec.side || source.shadowSide !== rec.shadowSide) {
      return 'override coverage';
    }
    for (let i = 0; !leader && i < checks.length; i++) {
      const c = checks[i], value = c.node ? c.node.value : material.opacity;
      if (!Object.is(slot.groups[c.group].buffer[c.offset], Math.fround(value))) return 'override scalar';
    }
  }
  // clippingContext 为 null（three 的背景网格 Background.js 就这样入列）= 不裁剪且永不变：three 的 RenderObject.clippingNeedsUpdate 对 null 恒为 false，
  // 节点也不建裁剪；所以 null 对 null 等价，只有非 null 的才比 version
  if (rec.clipping !== clippingContext || (clippingContext !== null && clippingContext.version !== rec.clippingVersion)) return 'clipping';
  // geometry.dispose() 不 dispose RenderObject：three 只释放顶点状态与缓冲并把 ro.attributes 置 null（RenderObject.onGeometryDispose），下一次原路径画时重新取。
  // 记录里的 DRAW 字还指着已释放的顶点 / 索引缓冲句柄，所以 null 了就退回 three 原路径重登记
  if (ro.attributes === null) return 'geometry disposed';
  if (ro.geometry !== geometry || ro.attributes !== rec.attributes || (!direct && ro.needsGeometryUpdate) ||
      ro.clippingContext !== clippingContext || (clippingContext && clippingContext.cacheKey !== ro.clippingContextCacheKey) ||
      ((leader || !sameNodeInputs(ro, slot)) && ro.needsUpdate)) {
    return 'render object update';
  }
  if (!sameDraw(rec, object, group)) return 'draw parameters';
  const av = rec.attrs;
  const inputs = direct ? rec.state.nodeAttributes : null;
  if (direct && inputs?.length !== rec.attributes.length) return 'render object update';
  const attr = r._attributes, version = attr.disposeVersion, recheck = rec.disposeVersion !== version;
  for (let i = 0, j = 0; i < av.length; i += 3, ++j) {
    const a = av[i];
    // The optional index follows the vertex buffers and is checked by sameDraw.
    if (inputs && j < inputs.length) {
      const input = inputs[j];
      if (input.node !== null) return 'custom node attribute';
      if (geometry.getAttribute(input.name) !== a || a.isInterleavedBufferAttribute) return 'render object update';
    }
    if (a.usage === DynamicDrawUsage) return 'attribute version';
    if (recheck || a.version !== av[i + 1]) {
      const data = attr.has(a) && attr.get(a);
      if (!data || data.generation !== av[i + 2]) return 'attribute disposed';
      // A preceding draw can already have uploaded a shared vertex/index
      // buffer. Never assume this for a pending previousInstanceMatrix.
      if (a.version !== data.version) return 'attribute version';
      av[i + 1] = data.version;
    }
  }
  if (attr.disposeVersion !== version) return 'attribute disposed';
  rec.disposeVersion = version;
  return null;
}

function bindingIssue(r, rec, material, lightsNode) {
  // The grid can grow or be disposed and recreated. Match Three Bindings._update
  // after updateBefore, even if the native handle number has been recycled.
  if (rec.cls.clusterIndex !== null) {
    const node = rec.cls.clusterIndex, a = rec.grid;
    if (!a || lightsNode?._lightIndexes !== node || node.value !== a ||
        a.version !== rec.gridVersion || r._attributes.get(a).generation !== rec.gridGeneration) {
      return 'cluster grid';
    }
  }
  const tx = rec.textures;
  for (let i = 0; i < tx.length; i++) {
    const b = tx[i], texture = b.texture;
    const key = rec.cls.textureKeys[i];
    if (!texture || (key === undefined ? b.textureNode.value : material[key]) !== texture) return 'texture';
    if (b.version !== texture.version) {
      // A representative may already have uploaded this version of a
      // material map or light grid. Reuse only the exact same resource
      // generation and sampler. Do not advance Three's binding versions.
      const map = key !== undefined && !texture.isRenderTargetTexture && !texture.isStorageTexture &&
        !texture.isVideoTexture && !texture.isExternalTexture && !b.store;
      if (map || (rec.cls.clusterIndex && texture === lightsNode._lightsTexture)) {
        const data = r._textures.get(texture);
        if (data.version === texture.version && !data.isDefaultTexture &&
            (b.isSampledTexture ? data.generation === b.generation : b.samplerKey === r.backend._resolveSampler(b, true))) continue;
      }
      return 'texture';
    }
  }
  if (!textureGenerationValid(rec, r.backend)) return 'texture realloc';
  return null;
}

// Admission uses the same packet, attribute and resource guards as replay.
// A view installs the entire draw. Range selection and per-object hooks
// cannot be substituted by a fixed command.
export function viewRecordIssue(r, rec) {
  if (!rec || rec.dead || !rec.slot) return rec?.cls?.reason || 'missing record';
  const { ro, material, source, state, cls, draw } = rec, object = ro.object;
  const original = source ?? material, instanced = object.isInstancedMesh === true;
  // beforeBypass can leave temporary set on followers across frames.
  // Admission rebuilds object bytes, but a live hook can change the PSO.
  if (rec.ctx !== r._currentRenderContext || r._currentSourceMaterial || r._currentRenderBundle ||
      r.records.inCallback || (rec.temporary && r.records._barrierAt === r._nodes.nodeFrame.renderId)) return 'pass';
  if (object.constructor !== (instanced ? InstancedMesh : Mesh) || object.material !== original || object.morphTargetInfluences ||
      perObjectDraw(object) || object.matrixWorld.determinantAffine !== BASE_DETERMINANT) return 'object';
  if ((original.constructor !== MeshBasicMaterial && original.constructor !== MeshStandardMaterial) ||
      !sharedDraw(original) || listOf(original)?.length || original.wireframe || original.envMap) return 'material';
  if (!cls.ok) return cls.reason;
  const quality = r._nativeDrawing.secondary?.engine?.quality;
  if (source) {
    const shadow = material.isShadowPassMaterial === true;
    const supported = shadow ? object.castShadow :
      r._nativeView === 2 && activeGuideHandler(r, ro.scene, r._currentRenderObjectFunction);
    if (!supported || ro.scene.overrideMaterial !== material || !rec.sharedOverride ||
        !solidHead(r, source, shadow) || material.opacity !== 1) return 'override coverage';
  }
  // classify accepts only r188's stock instance history copy. If the
  // previous stream still needs uploading, drawIssue rejects its version.
  // r188 also sets hasNode for engine-owned AO and lighting contexts.
  // Never infer a custom context or user material is constant from its name.
  if (!source && state.observer.hasNode && (!quality || hasDrawNodes(original))) return 'material nodes';
  if (cls.clusterIndex || !rec.uniformOnly) return 'dynamic bindings';
  if (state.updateAfterNodes.some(n => !instanced || !cls.velocity || n.eventType !== 'afterObject')) return 'after node';
  for (const node of state.updateBeforeNodes) {
    if (node.isShadowBaseNode && node.updateBeforeType === NodeUpdateType.RENDER) continue;
    if (quality && (node === quality._aoDenoised || node === quality._gtao ||
        (node.updateBeforeType === NodeUpdateType.RENDER && (node instanceof EnvironmentNode || node instanceof PMREMNode)))) continue;
    return 'before node ' + node.type;
  }
  // Replay can refresh fixed references on its first draw every render.
  // A resident object group cannot hold e.g. a light's view-space position.
  for (const { proto, ref } of cls.references) {
    if (proto === ModelNode.prototype || proto === MaterialReferenceNode.prototype) continue;
    if (!(ref.uniformNode ?? ref.node)?.groupNode?.shared) return 'object reference';
  }
  if (cls.velocity && (!isStockVelocity(cls.velocity) || r.getMRT()?.outputNodes?.velocity !== cls.velocity)) return 'velocity';
  if (!draw || draw[0] !== 5 || draw[1] & ~0x13 || draw.length !== 11 + draw[9] + draw[10] ||
      draw[3] !== rec.vertexCount || rec.instanceCount < 1 ||
      (!instanced && rec.instanceCount !== 1) || rec.vertexCount <= 0) return 'draw range';
  // Include registration in the same totals as legacy draws. The two
  // registration fields are subsets, never additional work to add twice.
  const work = r.records.work;
  ++work.jsDrawChecks;
  ++work.registrationDrawChecks;
  const drawProblem = drawIssue(r, rec, object, ro.camera, null, ro.clippingContext, true);
  if (drawProblem) return drawProblem;
  ++work.jsBindingChecks;
  ++work.registrationBindingChecks;
  const issue = bindingIssue(r, rec, material, rec.lightsNode);
  if (issue) return issue;
  if (rec.packet !== r.backend.get(ro).drawPacket || rec.pso !== draw[2] ||
      rec.pso !== r.backend.get(ro.pipeline).pipeline || rec.cw !== (object.matrixWorld.determinantAffine() < 0)) return 'pipeline';
  if (draw[8] !== (rec.drawIndex ? r.backend.get(rec.drawIndex).id : 0) ||
      draw[9] !== rec.attrs.length / 3 - (rec.drawIndex ? 1 : 0)) return 'geometry handle';
  for (let i = 0; i < draw[9]; i++) {
    if (draw[11 + i] !== r.backend.get(rec.attrs[3 * i]).id) return 'geometry handle';
  }
  return null;
}

function samePipeline(rec, slot, cw) {
  return slot !== null && slot.repCtx === rec.ctx && slot.repPso === rec.pso && slot.repCw === cw && rec.cw === cw;
}

function needsRepresentative(slot, id, revision) {
  return !slot || slot.renderId !== id || slot.revision !== revision || slot.ids === null;
}

function matchesRecord(rec, material, ctx, lightsNode, source, passId) {
  return rec.material === material && rec.ctx === ctx && rec.lightsNode === lightsNode && rec.source === source && rec.passId === passId;
}

// A bank stores each packet's PSO and bindings. Program changes need
// their own validation, not another dispatch or a different draw order.
function settledProgram(r, rec) {
  const state = rec.state;
  return state && rec.cls.ok && !state.updateAfterNodes.length && !rec.cls.clusterIndex &&
    beforeSettled(r, state.updateBeforeNodes);
}

function noSpan(evidence, code, object) {
  evidence?.skip(code, object);
  return 0;
}

function previousModel(rec, camera) {
  const ro = rec.ro;
  ro.camera = camera;
  ro.renderer._nodes.getNodeFrameForRender(ro).updateNode(stockVelocity);
  return stockVelocity.previousModelWorldMatrix.value.elements;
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
    this._leader = null;
    this._byObject = new WeakMap();   // Object3D -> 记录数组（不同材质 / renderContext / lightsNode / override 材质 / passId 各一条）
    // RenderObjects whose onDispose already drops their records. A RenderObject outlives its records (it gets a new one every time it is captured again),
    // so the hook goes on once per RenderObject: wrapping onDispose per record nests one closure per capture, and a RenderObject captured every frame
    // (the output quad, whose pass nodes render the scene inside its own draw) then overflows the stack when three finally disposes it
    this._hooked = new WeakSet();
    this._classes = new WeakMap();    // NodeBuilderState -> classify 结果
    this._keys = new WeakMap();           // state -> material -> representative
    this._overrideKeys = new WeakMap();   // override -> state -> source material (or proven class) -> representative
    // 本帧计数：fast 走了捷径；js 走 three 原路径，按原因分
    this.revision = 0;
    this.inCallback = false;
    this._barrierAt = -1;
    this._span = [];
    this._heads = [];
    this._programs = new Set();
    this._inspecting = false;
    // These phases overlap. A draw can be checked in JS, then dispatched
    // without a per-object JS call, even when it participates in training.
    this.work = Object.fromEntries(workCounters.map(key => [key, 0]));
    this.stats = { frame: -1, fast: 0, js: 0, prepared: 0, barriers: 0, reasons: new Map(), examples: new Map() };
  }

  _currentStats() {
    const s = this.stats, f = this.renderer.info.frame;
    if (s.frame !== f) { s.frame = f; s.fast = 0; s.js = 0; s.prepared = 0; s.barriers = 0; s.reasons.clear(); s.examples.clear(); }
    return s;
  }

  // No slot enumeration or material.version trick. A user callback can
  // edit any later material, including pipeline state and shared TSL values.
  barrier() {
    ++this.revision;
    this._barrierAt = this.renderer._nodes.nodeFrame.renderId;
    ++this._currentStats().barriers;
  }

  // A release from a getter can invalidate an earlier member of the same
  // unsubmitted span. Outside inspection normal ownership is sufficient.
  invalidateInspection() {
    if (this._inspecting) this.barrier();
  }

  // r188 checks shared material properties only once per renderId. A hook
  // can set a temporary value *after* that check and undo it before the
  // next frame. Refresh this draw on both sides of that boundary without
  // mutating the material version or Three's global material cache.
  _temporaryMaterial(rec) {
    return (this.inCallback || this._barrierAt === this.renderer._nodes.nodeFrame.renderId) &&
      !rec.ro.getMonitor().hasNode && !rec.ro.object.static;
  }

  _count(reason, object) {
    const s = this._currentStats();
    if (reason === null) { s.fast++; return; }
    s.js++;
    const count = s.reasons.get(reason) || 0;
    if (!count && reason !== 'new' && reason !== 'representative')
      s.examples.set(reason, objectExample(object ?? this._pending?.ro.object));
    s.reasons.set(reason, count + 1);
  }

  /** 一帧的摘要：describe().frame.scene 用。 */
  summary(currentOnly = false) {
    const s = this.stats;
    if (s.frame !== this.renderer.info.frame && (currentOnly || s.frame !== this.renderer.info.frame - 1))
      return { fast: 0, js: 0, prepared: 0, representatives: 0, barriers: 0, reasons: [] };
    const reasons = [...s.reasons].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([reason, count]) => {
      const example = s.examples.get(reason);
      return example ? { reason, count, example } : { reason, count };
    });
    return { fast: s.fast, js: s.js, prepared: s.prepared, representatives: s.reasons.get('representative') || 0, barriers: s.barriers, reasons };
  }

  _find(object, material, ctx, lightsNode, source, passId, gather, index) {
    const list = gather?.recordsAt ? gather.recordsAt(this._byObject, object, gather.outIdx[index]) : this._byObject.get(object);
    if (list === undefined) return undefined;
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      if (matchesRecord(r, material, ctx, lightsNode, source, passId)) return r;
    }
    return undefined;
  }

  // Ordered opaque packets only. Keep one source of draw, binding, pipeline
  // and live projection checks. Never execute a node or hook speculatively.
  trySpan(list, first, scan, camera, scene, lights, passId, gather, override = null, directSeed = null) {
    const r = this.renderer, { material: m, object } = list[first], evidence = r._nativeDrawing?.evidence;
    if (evidence) evidence.spanAttempts++;
    // A getter on an otherwise ordinary object can synchronously enter
    // this renderer. Invalidate the outer look-ahead, never share scratch.
    if (this._inspecting) {
      this.barrier();
      return noSpan(evidence, 'span.object', object);
    }
    if (first + MIN_SPAN > list.length) return noSpan(evidence, 'span.short', object);
    if (this.inCallback || r.info.update !== Object.getPrototypeOf(r.info).update)
      return noSpan(evidence, 'span.object', object);
    if (r._detailView && hasDetailPair(list[first].geometry)) return noSpan(evidence, 'span.detail', object);
    const shadow = override?.isShadowPassMaterial, head = override && list[first - 1]?.material;
    // A real draw just established the pass material for this source.
    // Reusing it must leave exactly the same state for Three's next draw.
    if (override && !solidHead(r, head, shadow))
      return noSpan(evidence, 'span.source', list[first - 1]?.object);
    if ((m.constructor !== MeshBasicMaterial && m.constructor !== MeshStandardMaterial) || m.wireframe || m.transparent)
      return noSpan(evidence, 'span.material', object);
    if (scan && runCandidate(list, first + 1, scan)) return noSpan(evidence, 'span.runs', list[first + 1].object);
    const ctx = r._currentRenderContext, seed = this._find(object, override ?? m, ctx, lights, override ? m : null, passId, gather, first);
    if (!seed?.slot) return noSpan(evidence, 'span.packet', object);
    if (needsRepresentative(seed.slot, r._nodes.nodeFrame.renderId, this.revision)) {
      if (directSeed) directSeed.leader = seed;
      return noSpan(evidence, 'span.first', object);
    }
    return this._inspectSpan(list, first, scan, camera, scene, lights, passId, gather, override, seed, head);
  }

  _inspectSpan(list, first, scan, camera, scene, lights, passId, gather, override, seed, head) {
    const r = this.renderer, evidence = r._nativeDrawing?.evidence, object = seed.ro.object;
    const shadow = override?.isShadowPassMaterial, ctx = seed.ctx;
    const slot = seed.slot, state = seed.state;
    if (!settledProgram(r, seed)) return noSpan(evidence, 'span.program', object);
    const velocity = seed.cls.velocity, stream = r.backend._stream;
    if (!stream.canSubmitSpan(gather, velocity !== null)) return noSpan(evidence, 'span.camera', object);
    if (velocity && (!isStockVelocity(velocity) || r.getMRT()?.outputNodes?.velocity !== velocity))
      return noSpan(evidence, 'span.program', object);
    const records = this._span;
    const order = gather.orderVersion, serial = gather.serial, revision = this.revision;
    const buffers = r._attributes.disposeVersion, textures = r.backend._texReallocGen;
    const version = head?.version, side = head?.side, shadowSide = head?.shadowSide;
    let checked = !velocity && seed.span?.offset >= 0 && !seed.span.temporal &&
      seed.span.epoch === stream.templateEpoch ? seed.span : null;
    let n = 0, mixed = false, lastBefore = null, stop = 'span.validation', ranges = false;
    let drawChecks = 0, bindingChecks = 0, accepted = 0;
    this._inspecting = true;
    try {
      for (let i = first; i < list.length; ++i) {
        const item = list[i], o = item.object, material = item.material;
        // Leave selection, proxy lifetime and level tracking to DetailDraws.
        if (r._detailView && i !== first && hasDetailPair(item.geometry)) { stop = 'span.detail'; break; }
        if (override && (!compatibleOverride(r, head, material, shadow) || (shadow && (o.castShadow !== true || perObjectDraw(o) ||
            (r._shadowEntry?.active && r._shadowEntry.region.skip.has(o)))))) { stop = 'span.source'; break; }
        if ((material.constructor !== MeshBasicMaterial && material.constructor !== MeshStandardMaterial) ||
            material.wireframe || material.transparent) { stop = 'span.material'; break; }
        const instanced = o.isInstancedMesh === true;
        if (item.group !== null || o.material !== material || o.constructor !== (instanced ? InstancedMesh : Mesh) ||
            o.geometry !== item.geometry || o.matrixWorld.determinantAffine !== BASE_DETERMINANT || o.onBeforeRender !== BASE_ON_BEFORE_RENDER ||
            o.onAfterRender !== BASE_ON_AFTER_RENDER) { stop = 'span.object'; break; }
        if (i !== first && runCandidate(list, i, scan)) { stop = 'span.runs'; break; }
        const rec = i === first ? seed : this._find(o, override ?? material, ctx, lights, override ? material : null, passId, gather, i);
        if (!rec?.slot || rec.ro.scene !== scene) { stop = 'span.packet'; break; }
        if (rec.state !== state && (rec.cls.velocity !== velocity || !settledProgram(r, rec))) { stop = 'span.program'; break; }
        if (override && !rec.sharedOverride) { stop = 'span.source'; break; }
        if (rec.slot !== slot && needsRepresentative(rec.slot, r._nodes.nodeFrame.renderId, this.revision)) { stop = 'span.first'; break; }
        const select = instanced || denseSurface(rec.vertexCount, 1) || !!rec.window;
        if (rec.vertexCount <= 0 || (!instanced && rec.instanceCount !== 1) || (instanced && (velocity || rec.instanceCount < 1)) ||
            (select && (!stream.rangeSpans || rec.vertexCount !== rec.itemCount ||
              o.geometry.addEventListener !== EventDispatcher.prototype.addEventListener))) {
          stop = 'span.ranges'; break;
        }
        drawChecks++;
        if (drawIssue(r, rec, o, camera, null, item.clippingContext, false, this)) break;
        bindingChecks++;
        if (bindingIssue(r, rec, override ?? material, lights) || !samePipeline(rec, rec.slot, o.matrixWorld.determinantAffine() < 0)) break;
        const index = gather.matrixSlot(o, o.matrixWorld.elements, gather.outIdx?.[i]);
        if (index < 0) { stop = 'span.camera'; break; }
        rec.modelSlot = index;
        if (select) ranges = true;
        if (checked && !matchesSpanMember(checked, rec, n, gather, first)) checked = null;
        if (rec.slot !== slot) mixed = true;
        if (rec.state.updateBeforeNodes.length) lastBefore = rec.ro;
        records[n++] = rec;
      }
      if (!n) return noSpan(evidence, stop, list[first]?.object);
      // The regular range selector owns visibility. Check it once, after
      // the prefix is accepted, even for a previously learned sequence.
      let windows = false;
      if (ranges) for (let j = 0; j < n; ++j) {
        const rec = records[j], ro = rec.ro;
        if (!ro.object.isInstancedMesh && !denseSurface(rec.vertexCount, 1) && !rec.window) continue;
        ro.camera = camera;
        ro.group = null;
        ro.drawRange = ro.object.geometry.drawRange;
        if (selectRecordRange(rec)) windows = true;
        if (checked && rec.span !== checked) checked = null;
      }
      // A different mesh can lead a moving view. Include the current
      // representative in a learned lookup but never draw it twice.
      // A validated ordered span needs no projection heads. A shorter
      // prefix or a new representative can still need projection learning.
      if (!windows && canProjectSpan(stream, n) && gather.orderVersion && !seed.span?.projected &&
          !matchesSpanHeader(stream, checked, n, mixed ? null : slot.ids, false)) {
        const limit = Math.max(0, first - (mixed ? n >> 2 : 1));
        for (let j = first - 1; j >= limit; --j) {
          const { object: o, material } = list[j];
          const rec = this._find(o, override ?? material, ctx, lights, override ? material : null, passId, gather, j);
          if (!rec?.slot || rec.cls.velocity !== velocity || (!mixed && rec.slot !== slot) ||
              rec.packet?.templateEpoch !== stream.templateEpoch || rec.group !== null || o.constructor !== Mesh || rec.window) break;
          rec.modelSlot = gather.matrixSlot(o, o.matrixWorld.elements, gather.outIdx?.[j]);
          if (rec.modelSlot >= 0) this._heads.push(rec);
        }
      }
      const prior = override && stream.batchStats.spanDraws;
      // A late attribute read can change the source after the final member
      // checked it. Keep the individual checks for transient changes too.
      if (override && (!solidHead(r, head, shadow) || head.version !== version ||
          head.side !== side || head.shadowSide !== shadowSide))
        return noSpan(evidence, 'span.source', object);
      for (const cls of this._programs) {
        this.work.spanProgramChecks++;
        if (!cls.references.every(stockReference)) return noSpan(evidence, 'span.program', object);
      }
      if (revision !== this.revision || buffers !== r._attributes.disposeVersion || textures !== r.backend._texReallocGen)
        return noSpan(evidence, 'span.invalidated', object);
      if (order !== gather.orderVersion || serial !== gather.serial)
        return noSpan(evidence, 'span.camera', object);
      const short = n < MIN_SPAN;
      if (!short) {
        // PROJECTED represents a whole single copy. Variable windows use
        // only the ordered format, which stores the exact validated words.
        if (!stream.submitSpan(records, n, mixed ? null : slot.ids, gather, velocity ? previousModel : null, camera,
            windows ? -1 : first, this._heads, checked))
          return noSpan(evidence, 'span.camera', object);
        if (stop === 'span.detail') evidence?.skip(stop, list[first + n]?.object);
      } else {
        // Keep validated prefixes on DRAW_LIST. Retrying every suffix at
        // the same boundary would run the live checks up to four times.
        evidence?.skip(stop, list[first + n]?.object);
      }
      // Learning or updating history can still emit individual list entries.
      if (override) {
        const hits = stream.batchStats.spanDraws - prior;
        if (shadow) r.frame.views.shadowSpanDraws += hits;
        else r.frame.views.guideSpanDraws += hits;
      }
      const info = r.info, frame = info.frame;
      for (let i = 0; i < n; ++i) {
        const rec = records[i], ro = rec.ro, o = ro.object;
        ro.camera = camera;
        ro.group = null;
        ro.drawRange = o.geometry.drawRange;
        const w = rec.window;
        if (short) stream.submit(rec.packet, rec.slot.ids, o.matrixWorld.elements, velocity ? previousModel(rec, camera) : null,
          w?.first ?? 0, w?.count ?? 1, w, gather, o, rec.modelSlot);
        rec.jsStale = true;
        r.drawnAt.set(o, frame);
        if (w) finishRange(w, r, info, o, rec.vertexCount, rec.instanceCount);
        else info.update(o, rec.vertexCount, 1);
      }
      if (lastBefore && !velocity) r._nodes.getNodeFrameForRender(lastBefore);
      this.work.jsSpanItems += n;
      accepted = n;
      this._currentStats().fast += n;
      return n;
    } finally {
      // Count abandoned look-ahead separately from the normal per-draw
      // verification. Nested work has its own counters, even on failure.
      this.work.jsDrawChecks += drawChecks;
      this.work.jsBindingChecks += bindingChecks;
      this.work.spanMissDrawChecks += drawChecks - accepted;
      this.work.spanMissBindingChecks += bindingChecks - accepted;
      this._inspecting = false;
      this._programs.clear();
      records.length = 0;
      this._heads.length = 0;
    }
  }

  // No capture follows a diagnostic/reference draw. Undo any native patches
  // first. Only retain a packet confirmed by the independent ordinary draw.
  beforeBypass(object, material, lightsNode, passId, replay) {
    this.work.jsObjectDispatches++;
    const r = this.renderer;
    if (replay && this.enabled) this._count('stream step mode', object);
    const rec = this._find(object, material, r._currentRenderContext, lightsNode, r._currentSourceMaterial, passId);
    if (!rec) return;
    this._pending = rec;
    this._leader = null;
    this.beforeSlow();
    if (!rec.packet) return;
    if (rec.slot?.revision === this.revision) this.barrier();
    return rec;
  }

  afterBypass(rec, completed) {
    const b = this.renderer.backend;
    if (!rec.dead && (!completed || b._lastDrawRo !== rec.ro || b._lastPacket !== rec.packet ||
        rec.ro.getNodeBuilderState() !== rec.state)) {
      rec.packet = null;
      this._release(rec);
    }
    b._lastPacket = b._lastDrawRo = null;
  }

  /** 能走捷径就写好命令并返回 true；否则返回 false，调用方走 three 原路径，之后调 capture。 */
  tryFast(object, material, camera, lightsNode, group, clippingContext, passId, seed) {
    this.work.jsObjectDispatches++;
    const r = this.renderer;
    const source = r._currentSourceMaterial;
    const reuse = seed?.slot && !seed.dead && seed.ro.object === object &&
      matchesRecord(seed, material, r._currentRenderContext, lightsNode, source, passId);
    if (reuse) this.work.spanLeaderReuses++;
    const rec = reuse ? seed : this._find(object, material, r._currentRenderContext, lightsNode, source, passId);
    this._pending = rec;
    this._leader = null;
    if (this.inCallback) { this._count('render callback', object); return false; }
    if (rec === undefined) { this._count('new'); return false; }
    if (rec.cls.velocity && !isStockVelocity(rec.cls.velocity)) { this._count('custom velocity'); return false; }
    const ro = rec.ro, slot = rec.slot;
    const leader = needsRepresentative(slot, r._nodes.nodeFrame.renderId, this.revision);
    this.work.jsDrawChecks++;
    const issue = drawIssue(r, rec, object, camera, group, clippingContext, leader);
    if (issue) { this._count(issue); return false; }
    if (leader && (!slot || this.probe || r._currentRenderBundle || r.backend._compileScope)) {
      this._count('representative'); return false;
    }
    const dr = object.geometry.drawRange;
    if (leader) {
      this._leader = rec;
      this._count('representative');
      return false;
    }
    // updateBefore 先于贴图检查：OBJECT 级的（EnvironmentNode）按本物体的材质把 PMREM 贴图换上，之前别的材质的物体可能刚换成别的贴图，
    // 只有换完再比才知道本物体的绑定还对不对。退回 three 原路径时它再调一次：OBJECT 级的只按材质赋值（重复无害），RENDER / FRAME 级的按 renderId 去重
    const nodes = r._nodes, state = rec.state;
    ro.camera = camera;
    if (state.updateBeforeNodes.length > 0) nodes.updateBefore(ro);
    this.work.jsBindingChecks++;
    const problem = bindingIssue(r, rec, material, lightsNode);
    if (problem) { this._count(problem); return false; }
    // 管线：代表在本次 renderId 已为同 (state, material, ctx) 跑过 updateForRender；
    // 只要代表 PSO、ctx、正反面（负缩放）与本记录一致，直接跳过昂贵的 needsRenderUpdate 检查。
    const cw = object.isMesh === true && object.matrixWorld.determinantAffine() < 0;
    if (!samePipeline(rec, slot, cw)) {
      r._pipelines.updateForRender(ro);
      if (r.backend.get(ro.pipeline).pipeline !== rec.pso) { this._count('pipeline'); return false; }
      rec.cw = cw;
    }
    ro.drawRange = dr;
    ro.group = group;
    const range = instanceRange(ro, rec.vertexCount, rec.instanceCount);
    const drawn = range?.count ?? rec.instanceCount;
    if (object.isInstancedMesh || range || rec.draw[4] !== drawn) {
      setRecordInstances(rec.draw, range?.first ?? 0, drawn);
    }
    if (this.probe) { this._probe = { rec, expect: this._expected(rec, slot, nodes, ro, object), draw: rec.draw.slice() }; this._count('probe'); return false; }
    // 追加到 C++ 在同一绘制位置展开的列表。
    const vel = rec.cls.velocity;
    if (vel !== null) nodes.getNodeFrameForRender(ro).updateNode(vel);
    r.backend._stream.submit(rec.packet, slot.ids, object.matrixWorld.elements,
      vel === null ? null : vel.previousModelWorldMatrix.value.elements, rec.draw[6], drawn, range,
      r._nativeDrawing?._gathers?.get(ro.scene), object);
    rec.jsStale = true;
    if (range) finishRange(range, r, r.info, object, rec.vertexCount, rec.instanceCount);
    else if (drawn > 0) r.info.update(object, rec.vertexCount, drawn);
    if (state.updateAfterNodes.length > 0) nodes.updateAfter(ro);
    this._count(null);
    return true;
  }

  // Same refresh phases as r188 Renderer._renderObjectDirect. The validated
  // RenderObject is already in hand. No speculative node execution: after
  // updateBefore starts we finish here, even on a binding or pipeline change.
  prepare(rec, scene, camera, group, clippingContext, passId) {
    if (!rec || rec !== this._leader || rec.ro.scene !== scene) return false;
    this._leader = null;
    const r = this.renderer, ro = rec.ro, nodes = r._nodes, backend = r.backend;
    const object = ro.object, state = rec.state;
    ro.camera = camera;
    ro.group = group;
    ro.drawRange = object.geometry.drawRange;
    const refresh = nodes.needsRefresh(ro);
    let stable = true;
    if (refresh !== Refresh.NONE) {
      const before = state.updateBeforeNodes.length !== 0;
      if (before) nodes.updateBefore(ro);
      if (refresh === Refresh.FULL && (before || !geometryVisited(rec, r))) r._geometries.updateForRender(ro);
      nodes.updateForRender(ro);
      const shared = refresh === Refresh.SHARED;
      if (!refreshUniforms(rec, r, shared)) {
        if (shared) r._bindings.updateSharedForRender(ro);
        else {
          r._bindings.updateForRender(ro);
          stable = false;
        }
      }
    }
    r._pipelines.updateForRender(ro);
    if (!r._pipelines.isReady(ro)) return true;
    // A nested updateBefore can replace the draw range. Validate its
    // inputs again, without evaluating draw parameters on a stable leader.
    stable = stable && !rec.dead && rec.packet === backend.get(ro).drawPacket &&
      rec.pso === backend.get(ro.pipeline).pipeline && textureGenerationValid(rec, backend) &&
      rec.disposeVersion === r._attributes.disposeVersion && ro.attributes === rec.attributes &&
      ro.geometry === object.geometry && ro.drawRange === object.geometry.drawRange && sameDraw(rec, object, ro.group);
    if (stable) {
      const range = instanceRange(ro, rec.vertexCount, rec.instanceCount);
      const count = range?.count ?? rec.instanceCount;
      backend._stream.submit(rec.packet, null, null, null, range?.first ?? 0, count, range);
      if (range) finishRange(range, r, r.info, object, rec.vertexCount, rec.instanceCount);
      else if (count > 0) r.info.update(object, rec.vertexCount, count);
      rec.cw = object.isMesh === true && object.matrixWorld.determinantAffine() < 0;
      this.stats.prepared++;
    } else {
      backend._lastDrawRo = null;
      backend.draw(ro, r.info);
    }
    if (refresh !== Refresh.NONE && state.updateAfterNodes.length) nodes.updateAfter(ro);
    if (stable && !rec.dead) publish(rec, nodes.nodeFrame.renderId, this.revision);
    else if (!stable) this.capture(rec, object, ro.material, rec.lightsNode, group, clippingContext, passId);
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
    if (rec.views) for (const view of rec.views) view.invalidateResource(rec);
    this.invalidateInspection();
    if (rec.slot !== null && rec.slot.ids === rec.ids) {
      rec.slot.ids = null;
      rec.slot.groups = null;
      rec.slot.repCtx = null;
    }
    rec.slot = null;
  }

  // A new or rebuilt TSL program has no attribute list to inspect yet.
  guardAttributes(object, material) {
    if (this.inCallback || this._leader) return false;
    const rec = this._pending, source = this.renderer._currentSourceMaterial;
    if (rec?.state && attributeCallback(rec.state, object)) return true;
    if (rec?.state && rec.ro.version === material.version && (!source || rec.ro.sourceMaterialVersion === source.version)) return false;
    return hasDrawNodes(source ?? material);
  }

  /** 走 three 原路径之前：这条记录的原生 uniform 组被捷径改写过时，让 three 这一次把它整组重写（逐项比较的缓存置 NaN，
   *  并让材质观察器把它当第一次见，刷新判定一定是 FULL），否则 three 会以为没变而不写，留下捷径写的旧矩阵。 */
  beforeSlow() {
    // the record tryFast found goes back to the caller, which hands it to capture: the draw in between may render again (a pass node's updateBefore
    // renders the scene inside the output quad's draw) and that nested draw runs tryFast / capture on this same table
    const rec = this._pending;
    this._pending = undefined;
    this.renderer.backend._lastDrawRo = null;
    this.renderer.backend._lastPacket = null;
    if (rec === undefined) return rec;
    const previous = rec.temporary;
    rec.temporary = this._temporaryMaterial(rec);
    if (!rec.jsStale && !previous && !rec.temporary) return rec;
    if (rec.jsStale) {
      rec.jsStale = false;
      // Restore exactly the object groups patched by the captured command.
      for (const b of rec.groups) b.values.fill(NaN);
    }
    rec.ro.getMonitor().renderObjects.delete(rec.ro);
    return rec;
  }

  /** three 原路径画完后登记（或刷新）这条记录（rec：beforeSlow 交回的、tryFast 找到的那条）；backend.draw 走的是简单路径时才有可重放的 DRAW 字。 */
  capture(rec, object, material, lightsNode, group, clippingContext, passId) {
    const r = this.renderer, backend = r.backend;
    const ro = backend._lastDrawRo, packet = backend._lastPacket;
    backend._lastDrawRo = null;
    backend._lastPacket = null;
    if (rec !== undefined && rec.dead) rec = undefined;   // 这一帧里 dispose 了：按没有处理，下面用新的 ro 建新记录
    if (this._probe !== null) this._probeCompare(rec, ro);
    if (ro === null || ro === undefined || ro.object !== object || ro.material !== material) return;
    if (rec === undefined || rec.ro !== ro) {
      rec = { ro, dead: false, occlusion: false, onBeforeRender: null, arrayCamera: false, material, ctx: r._currentRenderContext, lightsNode, source: r._currentSourceMaterial, passId, cls: null, state: null, ids: null,
        draw: null, attrs: [], textures: [], uniforms: [], groups: [], jsStale: false, slot: null };
      rec.temporary = this._temporaryMaterial(rec);
      let list = this._byObject.get(object);
      if (list === undefined) { list = []; this._byObject.set(object, list); }
      const old = list.findIndex(x => matchesRecord(x, material, rec.ctx, lightsNode, rec.source, passId));
      if (old >= 0) { this._release(list[old]); list[old] = rec; } else list.push(rec);
      // three 释放这个 RenderObject 时（材质 / 物体 / lightsNode dispose）记录一起走
      if (!this._hooked.has(ro)) {
        this._hooked.add(ro);
        const onDispose = ro.onDispose;
        ro.onDispose = () => { onDispose(); this._dropRo(ro); };
      }
    }
    const state = ro.getNodeBuilderState();
    if (rec.views && (rec.state !== state || rec.packet !== packet))
      for (const view of rec.views) view.invalidateResource(rec);
    if (rec.state !== state) {
      rec.state = state;
      let cls = this._classes.get(state);
      if (cls === undefined) { cls = classify(ro, rec.source); this._classes.set(state, cls); }
      rec.cls = cls;
      rec.ids = null;
    }
    if (rec.cls.ok && ((rec.cls.velocity && !isStockVelocity(rec.cls.velocity)) || !rec.cls.references.every(stockReference))) {
      this._release(rec);
      rec.cls = { ok: false, reason: 'reference changed' };
      rec.state = null;
    }
    // 按物体的退回原因（不随 state 变的那些）
    let why = null;
    if (object.isBatchedMesh) why = 'BatchedMesh';
    else if (object.occlusionTest === true) why = 'occlusionTest';
    else if (object.onBeforeRender !== BASE_ON_BEFORE_RENDER) why = 'onBeforeRender';
    else if (ro.camera.isArrayCamera) why = 'ArrayCamera';
    else if (r._currentRenderBundle !== null) why = 'render bundle';
    if (why !== null) { rec.cls = { ok: false, reason: why }; rec.state = null; return; }
    if (rec.cls.ok !== true) {
      // A custom node can mutate another object's inputs without installing
      // an Object3D hook. That draw cannot represent subsequent objects.
      if (!this.inCallback) this.barrier();
      return;
    }
    rec.occlusion = object.occlusionTest; rec.onBeforeRender = object.onBeforeRender; rec.arrayCamera = ro.camera.isArrayCamera === true;
    // 非共享 uniform 组的原生句柄、贴图绑定
    const ids = rec.ids || (rec.ids = new Uint32Array(rec.cls.groupCount));
    const jsGroups = rec.groups;
    jsGroups.length = 0;
    rec.uniforms.length = 0;
    rec.uniformOnly = true;
    let gi = 0;
    rec.textures.length = 0;
    rec.grid = null;
    for (const bg of ro.getBindings()) {
      for (const b of bg.bindings) {
        if (b.isUniformBuffer && b.groupNode) rec.uniforms.push(b);
        else if (!b.isSampler || b.store || b.groupNode?.updateType !== NodeUpdateType.OBJECT) rec.uniformOnly = false;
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
    // Direct draws and replay share a packet. The probe uses an independent
    // copy of the normal DRAW so it can compare every handle and parameter.
    if (packet) {
      rec.draw = packet.draw;
      rec.packet = packet;
      if (packet.ids !== ids || packet.cls !== rec.cls) {
        packet.ids = ids;
        packet.cls = rec.cls;
        packet.templateEpoch = -1;
      }
    } else {
      rec.draw = backend._lastDrawWords.slice(0, backend._lastDrawLen);
      rec.packet = { draw: rec.draw, ids, cls: rec.cls, templateEpoch: -1, template: 0 };
    }
    rec.pso = backend.get(ro.pipeline).pipeline;
    rec.cw = object.isMesh === true && object.matrixWorld.determinantAffine() < 0;
    // uniformOnly also permits object samplers. Exclude those here.
    rec.reallocGen = rec.uniformOnly && !rec.textures.length ? null : backend._texReallocGen;
    const params = ro.getDrawParameters();
    rec.vertexCount = params.vertexCount; rec.instanceCount = params.instanceCount;
    const geometry = object.geometry, dr = geometry.drawRange;
    rec.index = geometry.index;
    rec.group = group; rec.drStart = dr.start; rec.drCount = dr.count; rec.count = object.count;
    rec.gStart = group !== null ? group.start : 0; rec.gCount = group !== null ? group.count : 0;
    rec.clipping = clippingContext; rec.clippingVersion = clippingContext !== null ? clippingContext.version : -1;
    const attrs = rec.attrs;
    attrs.length = 0;
    rec.attributes = ro.attributes;
    const buffers = ro.getVertexBuffers();
    rec.directAttributes = directLayout(ro, state.nodeAttributes, buffers);
    for (const a of buffers) snapshotAttribute(attrs, r._attributes, a);
    const index = ro.getIndex();
    rec.drawIndex = index;
    rec.itemCount = (index ?? geometry.attributes.position)?.count;
    if (index !== null) snapshotAttribute(attrs, r._attributes, index);
    rec.disposeVersion = r._attributes.disposeVersion;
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
    if (slot === undefined) { slot = { renderId: -1, revision: -1, ids: null, groups: null, repPso: 0, repCw: false, repCtx: null }; mats.set(owner, slot); }
    rec.slot = slot;
    publish(rec, r._nodes.nodeFrame.renderId, this.revision);
  }
}

/** renderer.init() 之后才有的 three 内部接口（NodeManager 在 init 里建）。 */
export function checkRecordInternals(renderer) {
  const nodes = renderer._nodes;
  const ok = typeof nodes?.nodeFrame?.renderId === 'number' && typeof nodes.updateBefore === 'function' && typeof nodes.updateAfter === 'function' &&
    typeof renderer._pipelines?.updateForRender === 'function';
  if (!ok) throw codedError('native-three-internals', 'RecordTable: three internals it relies on are missing or changed: NodeManager.nodeFrame.renderId / updateBefore / updateAfter, Renderer._pipelines.updateForRender');
}
