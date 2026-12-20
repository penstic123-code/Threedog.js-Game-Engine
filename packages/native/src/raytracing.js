// Raytracing orchestration: BLAS cache (compacted once), TLAS refit when instances move, instance + light StructuredBuffers, and material/light node hooks.
import { warnOnce } from '../../engine/core/base/validate.js';
import { cloudTermOf } from '../../engine/render/terms.js';
import { boundUniforms } from '../../engine/render/engineUniforms.js';
import { BufferAttribute } from 'three/src/core/BufferAttribute.js';
import { DoubleSide, BackSide } from 'three/src/constants.js';
import { DirectionalLight } from 'three/src/lights/DirectionalLight.js';
import DirectionalLightNode from 'three/src/nodes/lighting/DirectionalLightNode.js';
import PointLightNode from 'three/src/nodes/lighting/PointLightNode.js';
import SpotLightNode from 'three/src/nodes/lighting/SpotLightNode.js';
import MeshStandardNodeMaterial from 'three/src/materials/nodes/MeshStandardNodeMaterial.js';
import MeshPhysicalNodeMaterial from 'three/src/materials/nodes/MeshPhysicalNodeMaterial.js';
import MeshLambertNodeMaterial from 'three/src/materials/nodes/MeshLambertNodeMaterial.js';
import MeshPhongNodeMaterial from 'three/src/materials/nodes/MeshPhongNodeMaterial.js';
import MeshToonNodeMaterial from 'three/src/materials/nodes/MeshToonNodeMaterial.js';
import PhysicalLightingModel from 'three/src/nodes/functions/PhysicalLightingModel.js';
import PhongLightingModel from 'three/src/nodes/functions/PhongLightingModel.js';
import ToonLightingModel from 'three/src/nodes/functions/ToonLightingModel.js';
import { lightPosition, lightTargetPosition } from 'three/src/nodes/accessors/Lights.js';
import { positionWorld, positionViewDirection } from 'three/src/nodes/accessors/Position.js';
import { normalWorld, normalView, clearcoatNormalView } from 'three/src/nodes/accessors/Normal.js';
import { cameraPosition, cameraViewMatrix } from 'three/src/nodes/accessors/Camera.js';
import { diffuseColor, transmission, roughness, specularColor, specularColorBlended, specularF90, ambientOcclusion, retroreflectivity, clearcoatRoughness } from 'three/src/nodes/core/PropertyNode.js';
import F_Schlick from 'three/src/nodes/functions/BSDF/F_Schlick.js';
import NodeMaterial from 'three/src/materials/nodes/NodeMaterial.js';
import { If } from 'three/src/nodes/tsl/TSLBase.js';
import { normalize, mix, transformNormalByInverseViewMatrix } from 'three/src/nodes/math/MathNode.js';
import { vec3, float } from 'three/src/nodes/tsl/TSLCore.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Color } from 'three/src/math/Color.js';
import { rtShadow, rtSegmentShadow, rtSpecular, getRTUniforms, resetRTUniforms } from './rtNodes.js';
import { lightStoreOf } from './lightStore.js';
import { thinSheet } from './lighting.js';
import { updateSkyMap, disposeSkyMap } from './sky.js';
import { EmitterTable } from './emitters.js';
import { createRegirGrid, regirCellSize, regirOrigin, REGIR_MIN_LIGHTS, REGIR_CELLS } from './regir.js';
import { REGIR_DIMS } from './rtNodes.js';
import { isRayMesh, emissiveOf, unlitOf, XF_FROM, instanceFlagsOf } from './raySceneRules.js';

const INSTANCE_STRIDE = 32; // bytes: uint4 bufs (position, normal, index buffer, flags), uint4 extra (uv buffer, material index, material table, 0) (matches _RTInstance)
const MATERIAL_STRIDE = 96; // bytes: float4 baseColor+alphaTest, float4 emissive+metalness, float4 roughness+normalScale, float4 uvTransform, uint4 map/roughness/metalness/normal heap indices, uint4 emissive map/sampler/flags (matches _RTMaterial)
// _RTMaterial flags: which maps the record carries, and the side the material is drawn from (rtNodes.js _rtEmitsFrom: the side that glows)
const MAT_MAP = 1, MAT_NORMAL = 2, MAT_ROUGH = 4, MAT_METAL = 8, MAT_EMISSIVE = 16, MAT_ALPHA = 32, MAT_DOUBLE = 64, MAT_BACK = 128, MAT_CLOUDS = 256;
const COMPACT_AFTER_FRAMES = 4; // BLAS builds must have finished on the GPU before they can be compacted
const _v0 = new Vector3();
const _v1 = new Vector3();

// A light's shadow comes from rays when the materials compile ray code (renderer.raytracing.shadows: the ray path, every tier), from three's shadow map otherwise.
// The master switch (renderer.shadowMap.enabled) stops both. Never both: on the ray path no shadow node is set up, so three neither draws nor reads a shadow map there.
// An exact-shading slot (lighting.js) that holds no light (slotOn 0) traces nothing.
function setupRayShadow(node, builder, visibility, setupMapShadow) {
  if (builder.renderer.shadowMap.enabled === false) return;   // the master switch (engine.gfx.shadows.enabled): no shadow of either kind, like three's own setupShadow
  if (!builder.renderer.raytracing?.shadows) { setupMapShadow(); return; }
  // the light node outlives a build: three's setup() starts the next one from baseColorNode, so the unshadowed colour is kept here (three's own setupShadow does the same), or a later build
  // without shadows (the master switch off, a slot gone) would start from the shadowed colour of the last one
  node.baseColorNode ??= node.colorNode;
  const slotOn = node.light.userData.slotOn;
  if (!slotOn) { node.colorNode = node.colorNode.mul(visibility()); return; }
  // the variable is named per light: one shader declares it once per light, and three renames a repeated name with a warning
  const lit = vec3(0).toVar(`rtShadowLit_${node.light.id}`);
  const color = node.colorNode;
  If(slotOn.equal(1), () => { lit.assign(color.mul(visibility())); });   // a branch, so an empty slot traces no ray
  node.colorNode = lit;
}

class NativeDirectionalLightNode extends DirectionalLightNode {
  setupShadow(builder) {
    setupRayShadow(this, builder, () => rtShadow(positionWorld, lightPosition(this.light).sub(lightTargetPosition(this.light)).normalize()), () => super.setupShadow(builder));
  }
}

// The engine's indirect light, one owner for every lit material family (Standard / Physical below, Lambert / Phong / Toon through withEngineIndirect): calls apply(E)
// where the engine has GI and returns true; returns false (apply not called, three's own sum stays) where it has none. The engine has GI on the ray path only
// (renderer.engineGI = { set: 'rays', perPixel }, Quality._setupGI): there the per-pixel rtGI irradiance E (wheels/rtGI.js) replaces three's unoccluded stand-ins
// (scene.environment's diffuse part, hemisphere / ambient lights) at every point: its rays reach every visible point and see the sky through openings with occlusion,
// so a stand-in on top would count the sky twice. Without ray hardware engineGI is null and three's plain lighting runs (environment, sun shadow map, GTAO): no engine grid.
// gateGI 0 (a measuring switch, rtNodes.js) leaves E (and the specular ray's radiance, NativePhysicalLightingModel) at 0, the picture without indirect light.
function engineIndirect(builder, apply) {
  const gi = builder.renderer.engineGI?.perPixel;
  if (!gi) return false;
  // declared outside the If: a toVar first built inside a branch would be re-initialised after it
  const E = vec3(0).toVar('giIrradiance');
  If(getRTUniforms().gateGI.greaterThan(0.5), () => { E.assign(gi.irradiance(positionWorld, normalWorld)); });
  apply(E);
  return true;
}

// aoMap rule (owner 12-09): the material's own AO (aoMap / aoNode) multiplies only the coarse indirect light (environment, volumes: what three's own lighting reads), never
// per-pixel traced light, whose rays already met the occluders the map was baked from (villa ceilings at half the path tracer's light when both applied). Where the engine
// has GI all the indirect light is traced, so the material AO is left out of three's ambientOcclusion; the screen-space AO (GTAO through builtinAOContext.getAO) stays
// in it as before. Without engine GI three's own path runs (aoMap multiplies the environment and GTAO, which is the rule).
function setupEngineAO(builder) {
  if (!builder.renderer.engineGI) return NodeMaterial.prototype.setupAmbientOcclusion.call(this, builder);
  const screen = builder.context.getAO ? builder.context.getAO(null, builder) : null;
  if (screen !== null) { ambientOcclusion.assign(screen); builder.context.ambientOcclusion = ambientOcclusion; }
}

// Lambert / Phong / Toon read only ctx.irradiance for their indirect diffuse (three never feeds them scene.environment); the engine's E takes its place before their own indirect()
// runs, so the colour, AO and BRDF stay three's. Their models have no indirect specular term (Phong's highlight is direct-only), so there is none to hook.
// shortcut: no glossy GI reflection on Phong, upgrade by giving its model an indirect specular from the grid radiance when a game needs it
const withEngineIndirect = Model => class extends Model {
  indirect(builder) {
    engineIndirect(builder, E => builder.context.irradiance.assign(E));
    super.indirect(builder);
  }
};
const NativePhongLightingModel = withEngineIndirect(PhongLightingModel);
const NativeToonLightingModel = withEngineIndirect(ToonLightingModel);

class NativePhysicalLightingModel extends PhysicalLightingModel {
  start(builder) {
    if (!this.transmission || !thinSheet(builder.material, builder.renderer.getMRT())) return super.start(builder);
    this.transmission = false;
    try { super.start(builder); } finally { this.transmission = true; }
    // The specular lobe already includes Fresnel. Attenuate only the destination, once.
    const F = F_Schlick({ f0: specularColorBlended, f90: specularF90, dotVH: positionViewDirection.dot(normalView).abs().clamp() });
    const peak = diffuseColor.r.max(diffuseColor.g).max(diffuseColor.b);
    diffuseColor.a.assign(float(1).sub(peak.mul(F.oneMinus().dot(vec3(0.2126, 0.7152, 0.0722))).clamp().mul(transmission)));
    builder.context.backdrop = vec3(0);
    builder.context.backdropAlpha = transmission;
  }

  // Direct lights on the ray path: three's direct() with one change, the diffuse layer's share. three weighs it per light by 1 - F( V.H ) (glTF fresnel_mix) but its
  // own indirect diffuse by 1 - the specular layer's directional albedo at the view angle (singleScattering + multiScattering); the ray hits and the reference path
  // tracer use the albedo form for every light (rtNodes.js _rtDiffuseWeight: what Cycles' Principled BSDF does, and what keeps a white rough dielectric at albedo 1).
  // So on the ray path the per-light diffuse is rescaled from three's ( 1 - F ) to that one weight; F is rebuilt exactly as three's direct() builds it (retroreflection
  // included). Where 1 - F is 0 the light is behind the surface (V.H = 0 needs N.L = -N.V), so the guard only keeps the division finite.
  // The raster path (no engine GI) keeps three's direct() unchanged, as in the browser.
  direct(input, builder) {
    if (!builder.renderer.engineGI) return super.direct(input, builder);
    const own = vec3(0).toVar();
    super.direct({ ...input, reflectedLight: { directDiffuse: own, directSpecular: input.reflectedLight.directSpecular } }, builder);
    const halfDir = input.lightDirection.add(positionViewDirection).normalize();
    let F = F_Schlick({ f0: specularColor, f90: specularF90, dotVH: positionViewDirection.dot(halfDir).clamp() });
    if (this.retroreflection === true) {
      const retroView = positionViewDirection.negate().reflect(normalView);
      const retroF = F_Schlick({ f0: specularColor, f90: specularF90, dotVH: retroView.dot(input.lightDirection.add(retroView).normalize()).clamp() });
      F = mix(F, retroF, retroreflectivity.clamp());
    }
    const weight = this.singleScatteringDielectric.add(this.multiScatteringDielectric).oneMinus();
    input.reflectedLight.directDiffuse.addAssign(own.mul(weight).div(F.oneMinus().max(1e-4)));
  }

  // Indirect light on the ray path (engineIndirect): the per-pixel GI is the whole indirect light. three's unoccluded stand-ins for the same light (scene.environment's
  // diffuse part, hemisphere / ambient lights) would count it twice: they are dropped, and E takes the environment's place, so three's own diffuse / specular energy
  // split still applies. A game's own LightProbe / LightProbeGrid keeps three's plain sum where the engine has no GI, as in Chrome.
  // The indirect specular's radiance, every roughness, is the specular ray (rtNodes.js tsl_rtSpecular: one GGX visible-normal ray per pixel, its hit shaded with
  // the radiance cache behind it), on whenever ray code is compiled for GI or reflections; three's indirectSpecular then applies its own F0 * A + F90 * B, the
  // multiple-scattering term and the specular occlusion to it, so the ray replaces scene.environment's prefiltered radiance and nothing is added on top.
  // A clearcoat is a second specular lobe with its own radiance (three fills clearcoatRadiance from scene.environment, the unoccluded sky): it gets its own ray the same
  // way, along the coat's normal at the coat's roughness, F0 0.04 and F90 1 (three's clearcoatF0 / clearcoatF90). Left on the environment, a varnished counter indoors
  // reflected the open sky from every face (the showcase inn's bar, white where the path tracer has it dark; examples/ray-surface-light-check.mjs).
  indirectDiffuse(builder) {
    const ctx = builder.context;
    engineIndirect(builder, E => { ctx.irradiance.assign(vec3(0)); ctx.iblIrradiance.assign(E); });
    const rt = builder.renderer.raytracing;
    if (builder.renderer.engineGI?.perPixel || rt?.reflections) {
      const viewDir = normalize(cameraPosition.sub(positionWorld));
      ctx.radiance.assign(vec3(0));   // gateGI 0 (the measuring switch): no indirect light at all, specular included
      if (this.clearcoat) this.clearcoatRadiance.assign(vec3(0));
      If(getRTUniforms().gateGI.greaterThan(0.5), () => {
        ctx.radiance.assign(rtSpecular(positionWorld, normalWorld, viewDir, roughness, specularColorBlended, specularF90));
        if (this.clearcoat) this.clearcoatRadiance.assign(rtSpecular(positionWorld, transformNormalByInverseViewMatrix(clearcoatNormalView, cameraViewMatrix), viewDir, clearcoatRoughness, vec3(0.04), float(1)));
      });
    }
    super.indirectDiffuse(builder);
  }

  finish(builder) {
    super.finish(builder);
    // Debug view (rtNodes.js debugView, off in every normal frame): the indirect irradiance alone, before the AO, as an albedo-1 diffuse surface would radiate it
    const { outgoingLight: out, irradiance, iblIrradiance } = builder.context;
    If(getRTUniforms().debugView.greaterThan(0.5), () => { out.assign(irradiance.add(iblIrradiance).mul(1 / Math.PI)); });
  }
}

class NativeMeshStandardNodeMaterial extends MeshStandardNodeMaterial {
  setupLightingModel() { return new NativePhysicalLightingModel(); }
}

class NativeMeshPhysicalNodeMaterial extends MeshPhysicalNodeMaterial {
  setupLightingModel() {
    return new NativePhysicalLightingModel(
      this.useClearcoat,
      this.useSheen,
      this.useIridescence,
      this.useAnisotropy,
      this.useTransmission,
      this.useDispersion,
      this.useRetroreflection,
      this.useDiffuseRoughness,
    );
  }
}

class NativeMeshLambertNodeMaterial extends MeshLambertNodeMaterial {
  setupLightingModel() { return new NativePhongLightingModel(false); } // same as three's: specular off
}

class NativeMeshPhongNodeMaterial extends MeshPhongNodeMaterial {
  setupLightingModel() { return new NativePhongLightingModel(); }
}

class NativeMeshToonNodeMaterial extends MeshToonNodeMaterial {
  setupLightingModel() { return new NativeToonLightingModel(); }
}

// Every lit node-material family three has (Basic, Matcap, Line, Points, Sprite take no scene light). [three's class, three's material type, ours]
const LIT_MATERIALS = [
  [MeshStandardNodeMaterial, 'MeshStandardMaterial', NativeMeshStandardNodeMaterial],
  [MeshPhysicalNodeMaterial, 'MeshPhysicalMaterial', NativeMeshPhysicalNodeMaterial],
  [MeshLambertNodeMaterial, 'MeshLambertMaterial', NativeMeshLambertNodeMaterial],
  [MeshPhongNodeMaterial, 'MeshPhongMaterial', NativeMeshPhongNodeMaterial],
  [MeshToonNodeMaterial, 'MeshToonMaterial', NativeMeshToonNodeMaterial],
];

export function installRaytracingLibrary(library) {
  DirectionalLight.registerNode(NativeDirectionalLightNode);
  // Point and spot lights: a segment ray from the surface to the light (hard edge; the soft radius of the sun's disc has no counterpart here). Without it a shadow-casting
  // point light would render a six-face cube map even where rays do the shadowing, and one without castShadow lights through walls. The stock node classes are wrapped, not
  // subclassed: three's ClusteredLighting clusters a light only when its node is exactly PointLightNode / SpotLightNode, so a subclass would take every light off the clusters.
  for (const LightNode of [PointLightNode, SpotLightNode]) {
    const mapShadow = LightNode.prototype.setupShadow;
    LightNode.prototype.setupShadow = function (builder) { setupRayShadow(this, builder, () => rtSegmentShadow(positionWorld, lightPosition(this.light)), () => mapShadow.call(this, builder)); };
  }
  // addMaterial() refuses to replace a type (it only warns), so the library's own entries go first
  for (const [Stock, type, Native] of LIT_MATERIALS) {
    Stock.prototype.setupLightingModel = Native.prototype.setupLightingModel;
    Stock.prototype.setupAmbientOcclusion = Native.prototype.setupAmbientOcclusion = setupEngineAO;
    library.materialNodes.delete(type);
    library.addMaterial(Native, type);
  }
}

const _stateByBackend = new WeakMap();
/** The light list rays and ReSTIR/RIS read: how many lights, total power, buffer capacity (null before the first raytraced frame). */
export function getLightTable(backend) {
  return _stateByBackend.get(backend)?.lightTable || null;
}

/** The emitter table (emitters.js: glowing meshes as lights, two levels) as the last ray-scene sync left it; null while per-pixel GI has not been compiled in (nothing builds it before). */
export function getEmitterTable(backend) {
  return _stateByBackend.get(backend)?.emit || null;
}

/** The emitter table for describe(): its size, what was left out and why */
export function describeEmitters(backend) {
  return getEmitterTable(backend)?.describe() || { built: false, why: 'not built: no per-pixel GI (tier below high)' };
}

/** The ReGIR grid's levers, from Quality (the one caller): mode 'auto' (on above REGIR_MIN_LIGHTS local lights) | 'on' | 'off', maxSlots = slots per cell of the
 *  best tier (the buffer is made that big once, on first use), slots = the current tier's (0 = off on this tier). null = no grid (Quality disposed).
 *  Only uniforms and whether the build is recorded change: no shader recompiles. */
export function setRegirLevers(renderer, levers) {
  const g = getState(renderer.backend).regir;
  if (!levers) g.cell = 0;   // the next Quality's scene chooses its own cell size; the buffer stays for it (freed with the renderer)
  g.mode = levers ? levers.mode : 'off';
  g.maxSlots = levers ? levers.maxSlots : 0;
  g.slots = levers ? levers.slots : 0;
}

/** The grid as of the last sync, for describe(): on, why, cells, slots per cell, alias draws per slot, cell size and covered extent (metres). */
export function describeRegir(backend) {
  const s = _stateByBackend.get(backend), g = s?.regir;
  if (!g) return { on: false, why: 'no ray-traced frame yet' };
  const cov = g.cell ? REGIR_DIMS.map(d => +(d * g.cell).toFixed(2)) : null;
  return { on: g.on, why: g.why, mode: g.mode, cells: REGIR_CELLS, slots: g.on ? g.slots : 0, maxSlots: g.maxSlots, buildCand: g.gpu ? g.gpu.u.cand.value : null, cellSize: g.cell || null, coverage: cov };
}

/** The native handle of the grid's slot buffer (0 before the grid first ran), for checks that watch its render graph states (examples/regir-tier-check.mjs). */
export function getRegirBufferId(backend) {
  const g = _stateByBackend.get(backend)?.regir.gpu;
  return g ? backend.get(g.grid.value).id ?? 0 : 0;
}

/** Materials in the ray scene whose TSL nodes hit shading ignores, for describe(): total and the first few with their slots. */
export function describeIgnoredNodes(backend) {
  const n = _stateByBackend.get(backend)?.ignoredNodes;
  return n ? { count: n.count, list: n.list } : { count: 0, list: [] };
}

/** The ray scene's resident tables, for tests and describe: buffer handles and sizes (null before the first raytraced frame). */
export function describeRaytracingScene(backend) {
  const s = _stateByBackend.get(backend);
  return s && s.instBufId ? { instBufId: s.instBufId, instCount: s.instCount, matBufId: s.matBufId, matCount: s.matCount, tlasId: s.tlasId, instStride: INSTANCE_STRIDE, matStride: MATERIAL_STRIDE, blas: s.blasCount } : null;
}

function getState(backend) {
  let s = _stateByBackend.get(backend);
  if (!s) {
    s = {
      samplerId: 0, lightGpu: null, tlasId: 0, compactIn: 0, tlasForce: 0, frame: 0, lastFrame: -1, lastScene: null,
      deformPsoId: 0,
      blasCount: 0,                         // live BLAS handles (describe; rt-release-check.mjs watches that they go with their geometry)
      heap: new Map(),                      // native handle -> bindless heap index; a handle keeps its slot for its whole life, so each is fetched once
      geoms: new WeakMap(), mats: new WeakMap(),   // GeomRec / MatRec per geometry / material (see refreshGeometry / refreshMaterial)
      liveGeoms: new Set(), liveDeforms: [],
      deforms: new WeakMap(), skeletons: new WeakMap(), instMeshes: new WeakMap(), deformHooked: new WeakSet(),
      // Resident tables, compared on write: nothing is rebuilt or copied unless a value changed
      instBufId: 0, instCap: 0, instXf: new Float32Array(0), instBlas: new Uint32Array(0), instFlags: new Uint32Array(0), instRec: new Uint32Array(0), instCount: -1,
      ignoredNodes: { count: 0, list: [] },  // materials with TSL nodes the rays ignore (noteIgnoredNodes), for describe
      matBufId: 0, matCap: 0, matWords: new Uint32Array(0), matCount: 0, matUploaded: 0, matScratchF: null, matScratchU: null,
      meshes: [], lights: [], sun: null, hemi: null,
      ambient: new Color(),                 // the sum of the AmbientLights' color * intensity (three's irradiance on every normal), redone each frame
      emit: null,                           // EmitterTable, made when per-pixel GI is first compiled in (emitters.js)
      collect: null,                        // the traverseVisible callback, made once
      recWord: new Uint32Array(INSTANCE_STRIDE / 4),
      // ReGIR grid (regir.js): levers from Quality, the grid's GPU side once first on, cell size (chosen once from the light list), last camera position
      regir: { mode: 'off', maxSlots: 0, slots: 0, on: false, why: 'off: no levers (Quality sets them)', gpu: null, cell: 0, hasCam: false, cam: new Vector3(), origin: new Vector3() },
    };
    const scratch = new ArrayBuffer(MATERIAL_STRIDE);
    s.matScratchF = new Float32Array(scratch); s.matScratchU = new Uint32Array(scratch);
    s.collect = obj => collectObject(s, obj);
    _stateByBackend.set(backend, s);
  }
  return s;
}

/** The bindless heap index of a native handle, from native once per handle. */
function heapOf(state, native, id) {
  let h = state.heap.get(id);
  if (h === undefined) state.heap.set(id, h = native.getHeapIndex(id));
  return h;
}

/** The shaders (rtNodes.js) and the BLAS read vertex streams as packed float3 / float2. An attribute that is interleaved (gltf-transform writes position, normal, uv in one stride),
 *  quantized or normalized is not that, so it gets a packed Float32 copy made with getX/getY/getZ, used only here: drawing keeps reading the original.
 *  // shortcut: one extra GPU copy per such attribute, upgrade by passing stride/offset to the instance record and the BLAS (vertexOffset exists) */
const _packed = new WeakMap();
function rtAttribute(attr) {
  if (!attr.isInterleavedBufferAttribute && attr.array instanceof Float32Array) return attr;
  let p = _packed.get(attr);
  if (!p) {
    const out = new Float32Array(attr.count * attr.itemSize), get = [attr.getX, attr.getY, attr.getZ, attr.getW];
    for (let i = 0; i < attr.count; i++) for (let c = 0; c < attr.itemSize; c++) out[i * attr.itemSize + c] = get[c].call(attr, i);
    _packed.set(attr, p = new BufferAttribute(out, attr.itemSize));
  }
  return p;
}

const _packedSkinIdx = new WeakMap();
// Unpacks non-uint32 or interleaved skinIndex attributes into packed uint4 bytes for the compute skinning shader.
function rtSkinIndex(attr) {
  if (!attr.isInterleavedBufferAttribute && attr.array instanceof Uint32Array && attr.itemSize === 4) return attr;
  let p = _packedSkinIdx.get(attr);
  if (!p) {
    const out = new Uint32Array(attr.count * 4), get = [attr.getX, attr.getY, attr.getZ, attr.getW];
    for (let i = 0; i < attr.count; i++) for (let c = 0; c < 4; c++) out[i * 4 + c] = get[c].call(attr, i) >>> 0;
    _packedSkinIdx.set(attr, p = new BufferAttribute(out, 4));
  }
  return p;
}

/** A geometry's morph targets in one float buffer for the deform pass: target after target, each vertex's position delta then its normal delta (only the kinds the
 *  geometry morphs: mp / mn may be undefined). Read with getX/Y/Z, so interleaved or quantized targets come out as plain floats. */
function rtMorphDeltas(mp, mn, vCount) {
  const kinds = [mp, mn].filter(Boolean), stride = kinds.length * 3, count = kinds[0].length;
  const out = new Float32Array(count * vCount * stride);
  for (let t = 0; t < count; t++) {
    for (let k = 0; k < kinds.length; k++) {
      const a = kinds[k][t];
      for (let j = 0, o = t * vCount * stride + k * 3; j < vCount; j++, o += stride) { out[o] = a.getX(j); out[o + 1] = a.getY(j); out[o + 2] = a.getZ(j); }
    }
  }
  return new BufferAttribute(out, 3);
}

/** Frees the GPU buffer of a copy only rays made (three never saw it, so three never frees it). */
function dropCopy(backend, attr) {
  if (attr && backend.get(attr).id !== undefined) backend.destroyAttribute(attr);
}

/** Whether a mesh's vertices move with morph targets: it has influences and the geometry morphs positions or (with a normal attribute) normals; colour-only targets don't move it. */
const morphsOf = (mesh, geom) => mesh.morphTargetInfluences?.length > 0
  && (geom.morphAttributes.position !== undefined || (geom.morphAttributes.normal !== undefined && geom.attributes.normal !== undefined));

// The deform pass: writes a skinned and / or morphing mesh's posed vertices (object space) into its own buffers, which its BLAS is built from and hit shading reads.
// Same order and formulas as three's vertex stage: morph targets first (Morph.js morphReference: base * morphBase + sum(influence * delta), normals too when the
// geometry morphs them), then skinning (Skinning.js) on the morphed vertex. boneCount 0 = not skinned, morphCount 0 = no morph targets.
const DEFORM_HLSL = `#pragma pack_matrix(row_major)
cbuffer _Bindless : register(b0) { uint4 _args0; uint4 _args1; };
uint _bidx(uint s) { StructuredBuffer<uint> _ab = ResourceDescriptorHeap[_args0.x]; return _ab[_args0.y + s]; }
struct _BoneMat { float4x4 v; };
struct _DeformCB {
  uint vertexCount;
  uint hasNormal;
  uint boneCount;
  uint morphCount;
  float morphBase;
  uint morphPos;
  uint morphNorm;
  uint pad;
  float4x4 bindMatrix;
  float4x4 bindMatrixInverse;
};
[numthreads(64, 1, 1)]
void main(uint3 tid : SV_DispatchThreadID) {
  ConstantBuffer<_DeformCB> cb = ResourceDescriptorHeap[_bidx(0u)];
  uint v = tid.x;
  if (v >= cb.vertexCount) return;
  ByteAddressBuffer srcPos = ResourceDescriptorHeap[_bidx(1u)];
  RWByteAddressBuffer outPos = ResourceDescriptorHeap[_bidx(6u)];
  float3 p = asfloat(srcPos.Load3(v * 12u));
  float3 n0 = float3(0.0, 0.0, 0.0);
  if (cb.hasNormal != 0u) {
    ByteAddressBuffer srcNorm = ResourceDescriptorHeap[_bidx(2u)];
    n0 = asfloat(srcNorm.Load3(v * 12u));
  }
  float3 n = n0;

  if (cb.morphCount > 0u) {
    // deltas: target-major, per vertex its position delta then its normal delta (each only when the geometry morphs it)
    StructuredBuffer<float> influences = ResourceDescriptorHeap[_bidx(8u)];
    ByteAddressBuffer deltas = ResourceDescriptorHeap[_bidx(9u)];
    uint stride = (cb.morphPos + cb.morphNorm) * 12u, normAt = cb.morphPos * 12u;
    if (cb.morphPos != 0u) p *= cb.morphBase;
    if (cb.morphNorm != 0u) n *= cb.morphBase;
    for (uint t = 0u; t < cb.morphCount; t++) {
      float w = influences[t];
      if (w != 0.0) {
        uint o = (t * cb.vertexCount + v) * stride;
        if (cb.morphPos != 0u) p += asfloat(deltas.Load3(o)) * w;
        if (cb.morphNorm != 0u) n += asfloat(deltas.Load3(o + normAt)) * w;
      }
    }
  }

  if (cb.boneCount > 0u) {
    ByteAddressBuffer skinIdx = ResourceDescriptorHeap[_bidx(3u)];
    ByteAddressBuffer skinWgt = ResourceDescriptorHeap[_bidx(4u)];
    StructuredBuffer<_BoneMat> bones = ResourceDescriptorHeap[_bidx(5u)];
    uint4 si = skinIdx.Load4(v * 16u);
    float4 sw = asfloat(skinWgt.Load4(v * 16u));
    float4 baseP = mul(float4(p, 1.0), cb.bindMatrix);
    float4 baseN = mul(float4(n, 0.0), cb.bindMatrix);
    float4 skinnedP = float4(0.0, 0.0, 0.0, 0.0), skinnedN = float4(0.0, 0.0, 0.0, 0.0);
    [unroll] for (int k = 0; k < 4; k++) {
      float w = sw[k];
      if (w != 0.0) {
        float4x4 m = bones[min(si[k], cb.boneCount - 1u)].v;
        skinnedP += mul(baseP, m) * w;
        skinnedN += mul(baseN, m) * w;
      }
    }
    p = mul(skinnedP, cb.bindMatrixInverse).xyz;
    n = mul(skinnedN, cb.bindMatrixInverse).xyz;
  }
  outPos.Store3(v * 12u, asuint(p));

  if (cb.hasNormal != 0u) {
    RWByteAddressBuffer outNorm = ResourceDescriptorHeap[_bidx(7u)];
    float lenN = length(n);
    outNorm.Store3(v * 12u, asuint(lenN > 1e-8 ? n / lenN : n0));
  }
}`;

// Compiles the shared deform compute pipeline lazily on the first skinned or morphing mesh.
function ensureDeformPipeline(state, native) {
  if (state.deformPsoId) return;
  const shaderId = native.createShader(DEFORM_HLSL, 'main', 'compute');
  state.deformPsoId = native.createComputePipeline(shaderId);
  // Pipeline holds the compiled DXIL; release the temporary shader handle immediately.
  native.release(shaderId);
}

/** The index buffer the BLAS and the hit shader use: the geometry's own, or for a geometry without one (FBX / OBJ soup, toNonIndexed) a sequential 0..n-1 index made once per geometry.
 *  One path for both: building a BLAS without indices crashes the driver (vertex-only triangles), and the shader's fetch then needs no special case. */
const _sequential = new WeakMap();
function rtIndex(geom, vertexCount) {
  if (geom.index) return geom.index;
  let p = _sequential.get(geom);
  if (!p || p.count !== vertexCount) {
    const n = vertexCount - vertexCount % 3, arr = vertexCount < 65536 ? new Uint16Array(n) : new Uint32Array(n);
    for (let i = 0; i < n; i++) arr[i] = i;
    _sequential.set(geom, p = new BufferAttribute(arr, 1));
  }
  return p;
}

/** traverseVisible callback: the meshes rays see go to state.meshes (isRayMesh);
 *  the first sun and hemisphere light, the ambient lights' sum (three adds them all) and the hand-placed lights are noted for the code below. */
function collectObject(state, obj) {
  if (obj.isMesh) { if (isRayMesh(obj)) state.meshes.push(obj); }
  else if (!state.sun && obj.isDirectionalLight) state.sun = obj;
  else if (!state.hemi && obj.isHemisphereLight) state.hemi = obj;
  else if (obj.isAmbientLight) { const a = state.ambient, c = obj.color, i = obj.intensity; a.setRGB(a.r + c.r * i, a.g + c.g * i, a.b + c.b * i); }
  else if ((obj.isDirectionalLight || obj.isPointLight || obj.isSpotLight) && obj.intensity > 0 && !obj.userData.lightPoolReal) state.lights.push(obj);   // pool sources live in the store; their real lights are only the three-side stand-ins
}

/** One vertex or index stream of a geometry: the attribute rays read (a packed copy when the original is interleaved), its native buffer and heap index.
 *  The buffer id changes when the backend recreated the attribute (dispose, resize); only then is the heap index fetched again. */
function refreshStream(state, backend, native, rec, key, attr, isIndex) {
  const s = rec[key];
  if (!attr) { s.attr = null; s.id = 0; s.heap = 0; return false; }
  const d = backend.get(attr);
  if (d.id === undefined) { if (isIndex) backend.createIndexAttribute(attr); else backend.createAttribute(attr); }
  const id = backend.get(attr).id;
  s.attr = attr;
  if (id === s.id) return false;
  s.id = id;
  s.heap = heapOf(state, native, id);
  return true;
}

/** Per-geometry record, brought up to date once per frame: position / normal / index (and uv once a material with maps asked for it) with their heap indices, the instance flag bits
 *  they give, and the BLAS handles. A BLAS is tied to the buffers it was built from, so when the position or index buffer was recreated it is built again. */
function refreshGeometry(state, backend, native, rec, geom) {
  const attrs = geom.attributes;
  const posSrc = attrs.position;
  if (posSrc !== rec.posSrc) { rec.posSrc = posSrc; rec.posPacked = rtAttribute(posSrc); }
  let changed = refreshStream(state, backend, native, rec, 'pos', rec.posPacked, false);
  const normSrc = attrs.normal;
  if (normSrc !== rec.normSrc) { rec.normSrc = normSrc; rec.normPacked = normSrc ? rtAttribute(normSrc) : null; }
  refreshStream(state, backend, native, rec, 'norm', rec.normPacked, false);
  const idxAttr = rtIndex(geom, rec.posPacked.count);
  rec.idxOwn = geom.index ? null : idxAttr;
  changed = refreshStream(state, backend, native, rec, 'idx', idxAttr, true) || changed;
  if (rec.uvWanted) {
    const uvSrc = attrs.uv;
    if (uvSrc !== rec.uvSrc) { rec.uvSrc = uvSrc; rec.uvPacked = uvSrc ? rtAttribute(uvSrc) : null; }
    refreshStream(state, backend, native, rec, 'uv', rec.uvPacked, false);
  }
  if (rec.skinWanted) {
    const siSrc = attrs.skinIndex;
    if (siSrc !== rec.skinIdxSrc) { rec.skinIdxSrc = siSrc; rec.skinIdxPacked = siSrc ? rtSkinIndex(siSrc) : null; }
    refreshStream(state, backend, native, rec, 'skinIdx', rec.skinIdxPacked, false);
    const swSrc = attrs.skinWeight;
    if (swSrc !== rec.skinWgtSrc) { rec.skinWgtSrc = swSrc; rec.skinWgtPacked = swSrc ? rtAttribute(swSrc) : null; }
    refreshStream(state, backend, native, rec, 'skinWgt', rec.skinWgtPacked, false);
  }
  // three morphs normals only when the geometry has a normal attribute (Morph.js hasMorphNormals); its texture is rebuilt when the target count changes, so is this copy
  const mp = geom.morphAttributes.position, mn = attrs.normal ? geom.morphAttributes.normal : undefined;
  if (rec.morphWanted && (mp || mn)) {
    const count = (mp || mn).length;
    if (mp !== rec.morphPosSrc || mn !== rec.morphNormSrc || count !== rec.morphCount) {
      dropCopy(backend, rec.morphPacked);
      rec.morphPosSrc = mp; rec.morphNormSrc = mn; rec.morphCount = count;
      rec.morphPacked = rtMorphDeltas(mp, mn, attrs.position.count);
    }
    refreshStream(state, backend, native, rec, 'morph', rec.morphPacked, false);
  }
  rec.flags = (rec.norm.attr?.itemSize === 3 ? 4 : 0) | (idxAttr ? 1 | (idxAttr.array instanceof Uint16Array ? 2 : 0) : 0);
  if (changed) releaseBlas(state, native, rec);
}

function releaseBlas(state, native, rec) {
  if (rec.blas) { native.release(rec.blas); rec.blas = 0; state.blasCount--; }
  if (rec.blasAlpha) { native.release(rec.blasAlpha); rec.blasAlpha = 0; state.blasCount--; }
}

// Builds and caches a static BLAS for non-skinned geometry (compacted after COMPACT_AFTER_FRAMES).
function ensureStaticBlas(state, native, rec, alphaTest) {
  let blasId = alphaTest ? rec.blasAlpha : rec.blas;
  if (blasId) return blasId;
  const pos = rec.posPacked, idx = rec.idx.attr;
  blasId = native.createBLAS({
    vertexBuffer: rec.pos.id,
    vertexCount: pos.count,
    vertexStride: pos.itemSize * pos.array.BYTES_PER_ELEMENT,
    indexBuffer: idx ? rec.idx.id : null,
    indexCount: idx ? idx.count : 0,
    indexFormat: idx?.array instanceof Uint16Array ? 'uint16' : 'uint32',
    nonOpaque: alphaTest,
  });
  if (alphaTest) rec.blasAlpha = blasId; else rec.blas = blasId;
  state.blasCount++;
  state.compactIn = COMPACT_AFTER_FRAMES;
  return blasId;
}

// Frees per-geometry deform outputs and dynamic BLAS handles without dropping the mesh's bone and influence buffers.
function releaseDeformGpu(state, native, srec) {
  if (srec.blas) { native.release(srec.blas); srec.blas = 0; state.blasCount--; }
  if (srec.blasAlpha) { native.release(srec.blasAlpha); srec.blasAlpha = 0; state.blasCount--; }
  if (srec.posSrvId) { state.heap.delete(srec.posSrvId); native.release(srec.posSrvId); srec.posSrvId = 0; }
  if (srec.posUavId) { native.release(srec.posUavId); srec.posUavId = 0; }
  if (srec.posBufId) { native.release(srec.posBufId); srec.posBufId = 0; }
  if (srec.normSrvId) { state.heap.delete(srec.normSrvId); native.release(srec.normSrvId); srec.normSrvId = 0; }
  if (srec.normUavId) { native.release(srec.normUavId); srec.normUavId = 0; }
  if (srec.normBufId) { native.release(srec.normBufId); srec.normBufId = 0; }
  if (srec.uniBufId) { native.release(srec.uniBufId); srec.uniBufId = 0; }
  srec.posSrvHeap = 0; srec.normSrvHeap = 0;
  srec.uniInit = false; srec.deformVer = 0; srec.blasVer = 0; srec.blasAlphaVer = 0;
  srec.geom = null;
  if (srec.rec?.deforms) { srec.rec.deforms.delete(srec); srec.rec = null; }
}

// Frees all native resources owned by a deform record (skinned and / or morphing mesh) and removes it from state.deforms.
function releaseDeformRec(state, native, srec) {
  releaseDeformGpu(state, native, srec);
  if (srec.boneBufId) {
    native.release(srec.boneBufId);
    srec.boneBufId = 0; srec.boneCap = 0; srec.boneWords = null; srec.boneUpload = null; srec.boneUploadLen = 0; srec.boneInit = false;
  }
  if (srec.inflBufId) { native.release(srec.inflBufId); srec.inflBufId = 0; srec.inflCap = 0; srec.inflWords = null; srec.inflInit = false; }
  state.deforms.delete(srec.mesh);
  const idx = state.liveDeforms.indexOf(srec);
  if (idx !== -1) {
    const last = state.liveDeforms.pop();
    if (idx < state.liveDeforms.length) state.liveDeforms[idx] = last;
  }
}

const DEFORM_UNI_BYTES = 160;   // _DeformCB: 8 header words, bindMatrix, bindMatrixInverse
const DEFORM_UNI_WORDS = DEFORM_UNI_BYTES / 4;
const DEFORM_SLOTS = 10;        // the bind slots DEFORM_HLSL reads (_bidx 0..9)

// Allocates a deform record for a skinned and / or morphing mesh and hooks its dispose listener outside syncDeformMesh to avoid V8 context allocation.
function addDeformRec(state, native, mesh) {
  const uniBuf = new ArrayBuffer(DEFORM_UNI_BYTES);
  const bindGroup = new Uint32Array(DEFORM_SLOTS);
  const srec = {
    mesh, geom: null, rec: null, vCount: 0, hasNorm: false, posSrcId: 0, idxSrcId: 0, morphSrcId: 0,
    posBufId: 0, posSrvId: 0, posSrvHeap: 0, posUavId: 0,
    normBufId: 0, normSrvId: 0, normSrvHeap: 0, normUavId: 0,
    boneCap: 0, boneBufId: 0, boneWords: null, boneUpload: null, boneUploadLen: 0, boneInit: false,
    inflCap: 0, inflBufId: 0, inflWords: null, inflInit: false,
    uniBufId: 0, uniU32: new Uint32Array(uniBuf), uniF32: new Float32Array(uniBuf), uniPrev: new Uint32Array(DEFORM_UNI_WORDS), uniInit: false,
    bindGroup, groups: [bindGroup],
    blas: 0, blasAlpha: 0, deformStamp: -1, seenStamp: -1, deformVer: 0, blasVer: 0, blasAlphaVer: 0,
    blasOpts: {
      blas: 0, vertexBuffer: 0, vertexCount: 0, vertexStride: 12,
      indexBuffer: null, indexCount: 0, indexFormat: 'uint32', nonOpaque: false,
    },
    out: { blasId: 0, posHeap: 0, normHeap: 0, updated: false },
  };
  state.deforms.set(mesh, srec);
  state.liveDeforms.push(srec);
  if (!state.deformHooked.has(mesh)) {
    state.deformHooked.add(mesh);
    mesh.addEventListener('dispose', () => { const cur = state.deforms.get(mesh); if (cur) releaseDeformRec(state, native, cur); });
  }
  return srec;
}

/** The skeleton's bone matrices for this frame, updated once per skeleton per frame however many meshes share it: the words the bone buffers take. */
function skeletonWords(state, skeleton, stamp) {
  let sk = state.skeletons.get(skeleton);
  if (!sk) state.skeletons.set(skeleton, sk = { stamp: -1, bm: null, srcU32: null, curU32: null, curLen: 0, savedPrev: null });
  const words = skeleton.bones.length * 16;
  if (sk.stamp !== stamp) {
    sk.stamp = stamp;
    // Restore previous boneMatrices when velocity tracking is active so Skinning.js copies true prior-frame poses.
    const hasPrev = skeleton.previousBoneMatrices !== null;
    if (hasPrev) {
      const bm0 = skeleton.boneMatrices;
      if (!sk.savedPrev || sk.savedPrev.length !== bm0.length) sk.savedPrev = new Float32Array(bm0.length);
      sk.savedPrev.set(bm0);
    }
    skeleton.update();
    const bm = skeleton.boneMatrices;
    if (sk.bm !== bm || sk.curLen !== words) {
      sk.bm = bm;
      sk.curLen = words;
      sk.srcU32 = new Uint32Array(bm.buffer, bm.byteOffset, words);
      sk.curU32 = hasPrev ? new Uint32Array(words) : sk.srcU32;
    }
    if (hasPrev) {
      if (sk.curU32 === sk.srcU32) sk.curU32 = new Uint32Array(words);
      const src = sk.srcU32, dst = sk.curU32;
      for (let k = 0; k < words; k++) dst[k] = src[k];
      bm.set(sk.savedPrev);
    } else if (sk.curU32 !== sk.srcU32) {
      sk.curU32 = sk.srcU32;
    }
  }
  return sk.curU32;
}

// Runs the deform pass (morph targets, then skinning) and builds / refits the dynamic BLAS only when bones, influences, bind matrices or geometry change.
function syncDeformMesh(state, backend, native, mesh, rec, geom, alphaTest, stamp, skinned, morphed) {
  let srec = state.deforms.get(mesh);
  if (!srec) srec = addDeformRec(state, native, mesh);
  srec.seenStamp = stamp;

  const vCount = rec.posPacked.count;
  const hasNorm = !!(rec.norm.attr && rec.norm.attr.itemSize === 3);
  const morphId = morphed ? rec.morph.id : 0;
  if (srec.geom !== geom || srec.vCount !== vCount || srec.hasNorm !== hasNorm || srec.posSrcId !== rec.pos.id || srec.idxSrcId !== rec.idx.id || srec.morphSrcId !== morphId) {
    releaseDeformGpu(state, native, srec);
    srec.geom = geom; srec.rec = rec; srec.vCount = vCount; srec.hasNorm = hasNorm;
    srec.posSrcId = rec.pos.id; srec.idxSrcId = rec.idx.id; srec.morphSrcId = morphId;
    (rec.deforms ||= new Set()).add(srec);
    srec.posBufId = native.createStorageBuffer(vCount * 12, false);
    srec.posSrvId = native.createStorageView(srec.posBufId, false, 0);
    srec.posSrvHeap = heapOf(state, native, srec.posSrvId);
    srec.posUavId = native.createStorageView(srec.posBufId, true, 0);
    srec.normBufId = native.createStorageBuffer(hasNorm ? vCount * 12 : 16, false);
    srec.normSrvId = hasNorm ? native.createStorageView(srec.normBufId, false, 0) : 0;
    srec.normSrvHeap = hasNorm ? heapOf(state, native, srec.normSrvId) : 0;
    srec.normUavId = native.createStorageView(srec.normBufId, true, 0);
    srec.uniBufId = native.createBuffer(DEFORM_UNI_BYTES, 'uniform');
  }

  const u32 = srec.uniU32, f32 = srec.uniF32, prev = srec.uniPrev;
  let bonesDirty = false, inflDirty = false;
  const boneCount = skinned ? mesh.skeleton.bones.length : 0;
  if (skinned) {
    const words = boneCount * 16, bmU32 = skeletonWords(state, mesh.skeleton, stamp);
    if (!srec.boneBufId || boneCount > srec.boneCap) {
      if (srec.boneBufId) native.release(srec.boneBufId);
      srec.boneCap = boneCount;
      srec.boneBufId = native.createBuffer(boneCount * 64, 'structured', 64);
      srec.boneWords = new Uint32Array(boneCount * 16);
      srec.boneUpload = null;
      srec.boneUploadLen = 0;
      srec.boneInit = false;
    }
    // Cache exact bone slice because computeBoneTexture() pads skeleton.boneMatrices beyond boneCount * 16.
    if (!srec.boneUpload || srec.boneUploadLen !== words) {
      srec.boneUploadLen = words;
      srec.boneUpload = srec.boneWords.length === words ? srec.boneWords : srec.boneWords.subarray(0, words);
    }
    const bw = srec.boneWords;
    bonesDirty = !srec.boneInit;
    if (!bonesDirty) {
      for (let k = 0; k < words; k++) { if (bw[k] !== bmU32[k]) { bonesDirty = true; break; } }
    }
    if (bonesDirty) {
      for (let k = 0; k < words; k++) bw[k] = bmU32[k];
      native.writeBuffer(srec.boneBufId, 0, srec.boneUpload);
      srec.boneInit = true;
    }
    const bmEl = mesh.bindMatrix.elements, bmiEl = mesh.bindMatrixInverse.elements;
    for (let k = 0; k < 16; k++) { f32[8 + k] = bmEl[k]; f32[24 + k] = bmiEl[k]; }
  }

  // morph influences as three's uniform array holds them; morphBase as Morph.js computes it (1 for relative targets, else 1 - the influences' sum)
  const morphCount = morphed ? rec.morphCount : 0;
  let morphBase = 1;
  if (morphed) {
    if (!srec.inflBufId || morphCount > srec.inflCap) {
      if (srec.inflBufId) native.release(srec.inflBufId);
      srec.inflCap = morphCount;
      srec.inflBufId = native.createBuffer(morphCount * 4, 'structured', 4);
      srec.inflWords = new Float32Array(morphCount);
      srec.inflInit = false;
    }
    const inf = mesh.morphTargetInfluences, iw = srec.inflWords;
    let sum = 0;
    inflDirty = !srec.inflInit;
    for (let k = 0; k < morphCount; k++) {
      const w = inf[k];
      sum += w;
      if (iw[k] !== Math.fround(w)) { iw[k] = w; inflDirty = true; }
    }
    if (inflDirty) { native.writeBuffer(srec.inflBufId, 0, iw); srec.inflInit = true; }
    if (!geom.morphTargetsRelative) morphBase = 1 - sum;
  }

  u32[0] = vCount; u32[1] = hasNorm ? 1 : 0; u32[2] = boneCount; u32[3] = morphCount;
  f32[4] = morphBase; u32[5] = morphed && rec.morphPosSrc ? 1 : 0; u32[6] = morphed && rec.morphNormSrc ? 1 : 0; u32[7] = 0;
  let uniDirty = !srec.uniInit;
  if (!uniDirty) {
    for (let k = 0; k < DEFORM_UNI_WORDS; k++) { if (prev[k] !== u32[k]) { uniDirty = true; break; } }
  }
  if (uniDirty) {
    for (let k = 0; k < DEFORM_UNI_WORDS; k++) prev[k] = u32[k];
    native.writeBuffer(srec.uniBufId, 0, u32);
    srec.uniInit = true;
  }

  let blasId = alphaTest ? srec.blasAlpha : srec.blas;
  const needBuild = !blasId;
  const needDeform = bonesDirty || inflDirty || uniDirty || srec.deformVer === 0;
  const curBlasVer = alphaTest ? srec.blasAlphaVer : srec.blasVer;
  const needUpdate = needDeform || (!needBuild && curBlasVer !== srec.deformVer);
  let updated = false;

  if (needDeform || needBuild || needUpdate) {
    if (needDeform && srec.deformStamp !== stamp) {
      srec.deformStamp = stamp;
      srec.deformVer++;
      ensureDeformPipeline(state, native);
      // slots the pass does not read for this mesh (no normal, no skin, no morph) still need a live handle: the position stream stands in
      const g = srec.bindGroup, pos = rec.pos.id;
      g[0] = srec.uniBufId;
      g[1] = pos;
      g[2] = hasNorm ? rec.norm.id : pos;
      g[3] = skinned ? rec.skinIdx.id : pos;
      g[4] = skinned ? rec.skinWgt.id : pos;
      g[5] = skinned ? srec.boneBufId : pos;
      g[6] = srec.posUavId;
      g[7] = srec.normUavId;
      g[8] = morphed ? srec.inflBufId : pos;
      g[9] = morphed ? rec.morph.id : pos;
      backend._sync();
      native.beginNode('rt.deform', 'compute');
      backend._stream.dispatch(state.deformPsoId, (vCount + 63) >>> 6, 1, 1, 0, srec.groups, DEFORM_SLOTS);
      backend._sync();
      native.endNode();
    }
    const idx = rec.idx.attr;
    if (needBuild) {
      blasId = native.createBLAS({
        vertexBuffer: srec.posBufId,
        vertexCount: vCount,
        vertexStride: 12,
        indexBuffer: idx ? rec.idx.id : null,
        indexCount: idx ? idx.count : 0,
        indexFormat: idx?.array instanceof Uint16Array ? 'uint16' : 'uint32',
        nonOpaque: alphaTest,
        dynamic: true,
      });
      if (alphaTest) { srec.blasAlpha = blasId; srec.blasAlphaVer = srec.deformVer; }
      else { srec.blas = blasId; srec.blasVer = srec.deformVer; }
      state.blasCount++;
      updated = true;
    } else if ((alphaTest ? srec.blasAlphaVer : srec.blasVer) !== srec.deformVer) {
      const bo = srec.blasOpts;
      bo.blas = blasId;
      bo.vertexBuffer = srec.posBufId;
      bo.vertexCount = vCount;
      bo.indexBuffer = idx ? rec.idx.id : null;
      bo.indexCount = idx ? idx.count : 0;
      bo.indexFormat = idx?.array instanceof Uint16Array ? 'uint16' : 'uint32';
      bo.nonOpaque = alphaTest;
      native.updateBLAS(bo);
      if (alphaTest) srec.blasAlphaVer = srec.deformVer; else srec.blasVer = srec.deformVer;
      updated = true;
    }
  }

  srec.out.blasId = blasId;
  srec.out.posHeap = srec.posSrvHeap;
  srec.out.normHeap = hasNorm ? srec.normSrvHeap : 0;
  srec.out.updated = updated;
  return srec.out;
}

/** geometry.dispose() (hot reload's disposeTree, an LOD level dropped, a deleted object) frees what rays made for it: its BLAS handles and the packed / sequential
 *  copies rtAttribute / rtIndex made (three frees the geometry's own attributes; these copies it never saw). Hooked once, when the geometry first gets a record.
 *  A geometry dropped without dispose keeps them, as three keeps its own GPU buffers then. */
function onGeometryDispose(state, backend, native, geom) {
  const rec = state.geoms.get(geom);
  if (!rec) return;
  releaseBlas(state, native, rec);
  if (rec.deforms) {
    while (rec.deforms.size) releaseDeformRec(state, native, rec.deforms.values().next().value);
  }
  for (const k of ['pos', 'norm', 'idx', 'uv', 'skinIdx', 'skinWgt', 'morph']) state.heap.delete(rec[k].id);   // handle ids are never reused, so this only keeps the cache from growing
  for (const [src, copy] of [[rec.posSrc, rec.posPacked], [rec.normSrc, rec.normPacked], [rec.uvSrc, rec.uvPacked], [rec.skinWgtSrc, rec.skinWgtPacked], [geom.index, rec.idx.attr]]) {
    if (!copy || copy === src) continue;   // the geometry's own attribute: three's to free
    const id = backend.get(copy).id;
    if (id !== undefined) backend.destroyAttribute(copy);
    _packed.delete(src);
  }
  if (rec.skinIdxPacked && rec.skinIdxPacked !== rec.skinIdxSrc) {
    const id = backend.get(rec.skinIdxPacked).id;
    if (id !== undefined) backend.destroyAttribute(rec.skinIdxPacked);
    _packedSkinIdx.delete(rec.skinIdxSrc);
  }
  dropCopy(backend, rec.morphPacked);
  _sequential.delete(geom);
  state.liveGeoms.delete(rec);
  state.geoms.delete(geom);
}

/** A geometry's first record, with the dispose hook that frees it. Kept out of the per-mesh loop: a closure there over the loop's `geom` would make V8
 *  allocate a context for every mesh on every frame (rt-sync-check.mjs measures that the sync allocates nothing per mesh). */
function addGeomRec(state, backend, native, geom) {
  const rec = newGeomRec();
  state.geoms.set(geom, rec);
  state.liveGeoms.add(rec);
  geom.addEventListener('dispose', () => onGeometryDispose(state, backend, native, geom));
  return rec;
}

function newGeomRec() {
  const stream = () => ({ attr: null, id: 0, heap: 0 });
  return {
    stamp: -1, posSrc: null, posPacked: null, normSrc: null, normPacked: null, uvSrc: null, uvPacked: null,
    uvWanted: false, skinWanted: false, skinIdxSrc: null, skinIdxPacked: null, skinWgtSrc: null, skinWgtPacked: null,
    morphWanted: false, morphPosSrc: undefined, morphNormSrc: undefined, morphCount: 0, morphPacked: null,
    idxOwn: null, flags: 0, blas: 0, blasAlpha: 0, deforms: null,
    pos: stream(), norm: stream(), idx: stream(), uv: stream(), skinIdx: stream(), skinWgt: stream(), morph: stream(),
  };
}

/** A texture's heap index (0 = none); initTexture uploads a texture whose needsUpdate is set before its handle is read. */
function texHeap(state, renderer, backend, native, tex) {
  if (!tex) return 0;
  renderer.initTexture(tex);
  const id = backend.get(tex).id;
  return id === undefined ? 0 : heapOf(state, native, id);
}

/** The resident material table with room for `need` records (capacity doubles); rows already computed this frame are kept. The buffer is uploaded in full next. */
function growMaterialTable(state, native, need) {
  if (state.matBufId) { state.heap.delete(state.matBufId); native.release(state.matBufId); }
  let cap = Math.max(16, state.matCap);
  while (cap < need) cap *= 2;
  state.matBufId = native.createBuffer(cap * MATERIAL_STRIDE, 'structured', MATERIAL_STRIDE);
  const words = new Uint32Array(cap * (MATERIAL_STRIDE / 4));
  words.set(state.matWords);
  state.matWords = words;
  state.matCap = cap;
}

// Node slots a ray hit does not read: hit shading copies the standard parameter table (refreshMaterial), so a material that shapes its surface with TSL nodes looks different
// in reflections, GI and probes than on screen. The slots below are lighting-side (the aoMap rule, the environment) and are not part of that surface.
const LIGHTING_SLOTS = new Set(['lightsNode', 'envNode', 'aoNode']);
/** The TSL node slots of `mat` that are set and so ignored by ray hit shading (empty for a material without nodes). Exported for the unit check. */
export function ignoredNodeSlots(mat) {
  const out = [];
  for (const k of Object.keys(mat)) if (k.endsWith('Node') && mat[k] && !LIGHTING_SLOTS.has(k)) out.push(k);
  return out;
}
const IGNORED_LIST_MAX = 20;
/** Say once per material that enters the ray scene with nodes the rays ignore, and keep it for describe() (the first IGNORED_LIST_MAX only; `count` is the total). */
function noteIgnoredNodes(state, mat) {
  if (cloudTermOf(mat) === 'game') warnOnce(`ray scene: material "${mat.name || mat.type || mat.uuid}" draws the game's own cloud shadow (engine.gfx.terms.overrideCloudShadow); ray hit shading can run only the engine's built-in one, so its reflections and bounce light have no cloud shadow. Fix: keep the built-in term (tune uCloudShadow, uCloudShadowScale, uWeatherCloud) or accept the difference`, 'native-ray-clouds:' + mat.uuid);
  const slots = ignoredNodeSlots(mat);
  if (!slots.length) return;
  const name = mat.name || mat.type || mat.uuid;
  state.ignoredNodes.count++;
  if (state.ignoredNodes.list.length < IGNORED_LIST_MAX) state.ignoredNodes.list.push({ material: name, uuid: mat.uuid, slots });
  warnOnce(`ray scene: material "${name}" sets ${slots.join(', ')}; ray hit shading ignores TSL nodes and reads only the standard parameters, so it looks different in reflections, GI and probes than on screen. Fix: give the material the matching plain parameters (color, roughness, ...) or accept the difference`, 'native-ray-nodes:' + mat.uuid);
}

const NO_MATERIAL = {};   // stands in for a mesh without a material: WeakMaps need an object key
// 光追要整套实例，不是屏幕里剩下的：gpuCull 把 instanceMatrix 换成 GPU 压实缓冲（CPU 数组全 0），完整矩阵留在 mesh.cullSourceMatrix（@internal，gpuCull.js 设）。
const instMatrixOf = m => m.cullSourceMatrix ?? m.instanceMatrix;
const instCountOf = m => Math.min(Math.max(0, m.count | 0), instMatrixOf(m) ? instMatrixOf(m).count : 0);

/** The material's record (MATERIAL_STRIDE bytes) recomputed into the scratch area, compared word by word with its row in the resident table, copied only when different.
 *  Called once per used material per frame, so a changed parameter or a swapped texture reaches the rays on the next frame. Returns whether the row changed. */
function refreshMaterial(state, renderer, backend, native, mat, k, smpHeapIdx) {
  const f = state.matScratchF, u = state.matScratchU;
  const c = mat?.color;
  const map = mat?.map, rMap = mat?.roughnessMap, mMap = mat?.metalnessMap, nMap = mat?.normalMap, eMap = mat?.emissiveMap;
  const t0 = texHeap(state, renderer, backend, native, map), t1 = texHeap(state, renderer, backend, native, rMap), t2 = texHeap(state, renderer, backend, native, mMap);
  const t3 = texHeap(state, renderer, backend, native, nMap), t4 = texHeap(state, renderer, backend, native, eMap), t5 = texHeap(state, renderer, backend, native, mat?.alphaMap);
  let flags = 0;
  if (t0) flags |= MAT_MAP;
  if (t3) flags |= MAT_NORMAL;
  if (t1) flags |= MAT_ROUGH;
  if (t2) flags |= MAT_METAL;
  if (t4) flags |= MAT_EMISSIVE;
  if (t5) flags |= MAT_ALPHA;
  if (mat?.side === DoubleSide) flags |= MAT_DOUBLE;
  else if (mat?.side === BackSide) flags |= MAT_BACK;
  // the engine's cloud shadow: the material's hits take it where its pixels do (rtNodes.js _rtCloud); a game's own cloud term is TSL the rays cannot run (noteIgnoredNodes says so)
  if (cloudTermOf(mat) === 'engine') flags |= MAT_CLOUDS;
  // an unlit material sends its colour * map (emissiveOf; the map is read as its emissive map) and reflects nothing: base 0 with metalness 1 is no diffuse and F0 = 0.
  // Its map stays the base map too, for the cut-out alpha.
  const unlit = unlitOf(mat);
  if (unlit && t0) flags |= MAT_EMISSIVE;
  f[0] = unlit ? 0 : c ? c.r : 1; f[1] = unlit ? 0 : c ? c.g : 1; f[2] = unlit ? 0 : c ? c.b : 1;
  f[3] = (mat?.alphaTest ?? 0) > 0 ? mat.alphaTest : 0;
  emissiveOf(mat, f, 4);
  // not `mat?.roughness ?? 1`: the nullish check makes V8 box the double it loads, 16 bytes per material per frame (measured by rt-sync-check with one material per mesh)
  const pbr = !!(mat && (mat.isMeshStandardMaterial || mat.isMeshStandardNodeMaterial));
  f[7] = unlit ? 1 : pbr ? mat.metalness : 0;
  f[8] = pbr ? mat.roughness : 1;
  f[9] = mat?.normalScale?.x ?? 1; f[10] = mat?.normalScale?.y ?? 1;
  f[11] = mat?.opacity ?? 1;   // cut-out alpha is opacity * map.a * alphaMap.g, three's diffuse alpha
  // shortcut: one uv transform (repeat/offset of the first present map, no rotation) for all of a material's maps, upgrade when a scene gives maps different transforms
  const tm = map || nMap || rMap || mMap || eMap;
  f[12] = tm ? tm.repeat.x : 1; f[13] = tm ? tm.repeat.y : 1; f[14] = tm ? tm.offset.x : 0; f[15] = tm ? tm.offset.y : 0;
  u[16] = t0; u[17] = t1; u[18] = t2; u[19] = t3;
  u[20] = unlit ? t0 : t4; u[21] = smpHeapIdx; u[22] = flags; u[23] = t5;
  // compared as words (not floats): a NaN or -0 must neither look changed every frame nor hide a change
  const w = state.matWords, o = k * (MATERIAL_STRIDE / 4);
  for (let i = 0; i < MATERIAL_STRIDE / 4; i++) {
    if (w[o + i] !== u[i]) { w.set(u, o); return true; }
  }
  return false;
}

/** Bring the ray-traced scene (TLAS, instance and material tables, light table, ray uniforms) up to `scene`. Its owner calls it once per frame for the scene it draws
 *  (engine.js host.render; low-level loops such as bin/shot.mjs and the checks call it themselves); renderer.render() never does. One TLAS per backend: the last scene
 *  updated is the one rays see this frame. Does nothing while renderer.raytracing has neither shadows nor reflections on (no ray code compiled in).
 *  `camera`: the camera the frame is drawn from; the ReGIR grid is centred on it. A call without one keeps the last camera's position;
 *  the grid stays off until some call gave a camera. */
export function updateRaytracingScene(renderer, scene, { camera = null } = {}) {
  const rt = renderer.raytracing;
  if (!(rt && (rt.shadows || rt.reflections))) return;   // no ray code compiled in: nothing to keep current
  const backend = renderer.backend;
  const native = backend.native;
  const state = getState(backend);
  // once per (frame, scene): a second call in one frame would only advance the noise frame index twice
  if (state.lastFrame === renderer.info.frame && state.lastScene === scene) return;
  state.lastFrame = renderer.info.frame;
  state.lastScene = scene;
  if (camera) { state.regir.cam.setFromMatrixPosition(camera.matrixWorld); state.regir.hasCam = true; }
  syncScene(renderer, backend, native, state, scene);
}

/** updateRaytracingScene's work, once the (frame, scene) check let it through. A function of its own, and the uniform writes another (writeRayUniforms):
 *  measured with rt-sync-check.mjs, keeping the checks and the uniform writes in the one function with the per-mesh loop made the optimized sync
 *  box about 50 more bytes of doubles per frame, and only on some runs (V8 inlines and allocates differently from run to run). */
function syncScene(renderer, backend, native, state, scene) {
  if (!state.samplerId) {
    state.samplerId = native.createSampler({
      addressModeU: 'repeat', addressModeV: 'repeat', addressModeW: 'repeat',
      magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', maxAnisotropy: 4, compare: null,
    });
  }
  const smpHeapIdx = heapOf(state, native, state.samplerId);

  scene.updateMatrixWorld();
  const { meshes, lights } = state;
  meshes.length = 0; lights.length = 0;
  state.sun = state.hemi = null;
  state.ambient.setRGB(0, 0, 0);
  scene.traverseVisible(state.collect);
  const { sun, hemi } = state;

  const meshCount = meshes.length;
  let totalInstances = 0;
  for (let i = 0; i < meshCount; i++) {
    const m = meshes[i];
    totalInstances += m.isInstancedMesh ? instCountOf(m) : 1;
  }
  // the emitter table follows rtGI: it lives only while a per-pixel GI is compiled in, and its buffers are freed when the tier drops it (going back up rebuilds it)
  if (state.emit && !renderer.engineGI?.perPixel) {
    const e = state.emit;
    for (const id of [e.meshGpu.lightBufId, e.meshGpu.aliasBufId, e.triBufId, e.xfBufId]) state.heap.delete(id);   // buffer ids are reused: no stale heap slot may survive
    e.dispose(native);
    state.emit = null;
    getRTUniforms().emitMeshTotal.value = 0;
  }
  const emit = renderer.engineGI?.perPixel ? (state.emit ||= new EmitterTable()) : null;
  if (emit) emit.begin(meshes, meshCount);
  const needCap = Math.max(16, totalInstances);
  let instDirty = false, moved = false, instRealloc = false;
  if (!state.instBufId || needCap > state.instCap) {
    if (state.instBufId) { state.heap.delete(state.instBufId); native.release(state.instBufId); }
    let cap = 64;
    while (cap < needCap) cap *= 2;
    state.instBufId = native.createBuffer(cap * INSTANCE_STRIDE, 'structured', INSTANCE_STRIDE);
    state.instCap = cap;
    state.instXf = new Float32Array(cap * 12); state.instBlas = new Uint32Array(cap); state.instFlags = new Uint32Array(cap); state.instRec = new Uint32Array(cap * (INSTANCE_STRIDE / 4));
    instDirty = moved = instRealloc = true;
  }
  if (totalInstances !== state.instCount) { state.instCount = totalInstances; instDirty = moved = true; }
  const { instXf, instBlas, instFlags, instRec, recWord } = state;

  // Material table: one record per distinct material used this frame, shared by hit shading of every ray effect (shadow alpha test, reflection, rtGI).
  const matStride = MATERIAL_STRIDE / 4;
  let matCount = 0, matDirty = false, slot = 0;
  const stamp = state.frame;

  for (let i = 0; i < meshCount; i++) {
    const mesh = meshes[i];
    if (mesh.isInstancedMesh && instCountOf(mesh) <= 0) {
      const im0 = state.instMeshes.get(mesh);
      if (im0) im0.count = 0;
      continue;
    }
    const geom = mesh.geometry;
    const mat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) || NO_MATERIAL;

    let rec = state.geoms.get(geom);
    if (!rec) rec = addGeomRec(state, backend, native, geom);
    if (rec.stamp !== stamp) { rec.stamp = stamp; refreshGeometry(state, backend, native, rec, geom); }

    let mrec = state.mats.get(mat);
    if (!mrec) { state.mats.set(mat, mrec = { stamp: -1, slot: 0 }); if (mat !== NO_MATERIAL) noteIgnoredNodes(state, mat); }
    if (mrec.stamp !== stamp) {
      // grow the resident table first (its heap index changes with the buffer, which every instance record carries)
      if (matCount >= state.matCap) growMaterialTable(state, native, matCount + 1);
      mrec.stamp = stamp; mrec.slot = matCount++;
      if (refreshMaterial(state, renderer, backend, native, mat === NO_MATERIAL ? null : mat, mrec.slot, smpHeapIdx)) matDirty = true;
    }
    const matK = mrec.slot;
    const matFlags = state.matWords[matK * matStride + 22];
    let uvHeapIdx = 0, flags = rec.flags;
    if (matFlags && !rec.uvWanted) { rec.uvWanted = true; refreshGeometry(state, backend, native, rec, geom); }
    if (matFlags && rec.uv.attr) { uvHeapIdx = rec.uv.heap; flags |= 8; }

    // Alpha-test instances (alphaTest > 0: alpha from opacity, map.a, alphaMap) get a non-opaque BLAS/instance so rays reach the any-hit alpha test; everything else stays opaque (fast path).
    const alphaTest = (mat.alphaTest ?? 0) > 0;
    if (alphaTest) flags |= 16;

    // A skinned or morphing mesh is traced in its posed shape: the deform pass writes its vertices into its own buffers, its BLAS and instance record point there.
    // An InstancedMesh shares one pose (mesh.morphTargetInfluences) across its instances, as three draws it without a morphTexture (raySceneRules.js leaves those out).
    const skinned = !!(mesh.isSkinnedMesh && mesh.skeleton?.bones?.length > 0 && geom.attributes.skinIndex && geom.attributes.skinWeight);
    const morphed = morphsOf(mesh, geom);
    let posHeap = rec.pos.heap, normHeap = rec.norm.attr?.itemSize === 3 ? rec.norm.heap : 0, blasId;
    if (skinned || morphed) {
      if ((skinned && !rec.skinWanted) || (morphed && !rec.morphWanted)) { rec.skinWanted ||= skinned; rec.morphWanted ||= morphed; refreshGeometry(state, backend, native, rec, geom); }
      const dRes = syncDeformMesh(state, backend, native, mesh, rec, geom, alphaTest, stamp, skinned, morphed);
      blasId = dRes.blasId;
      posHeap = dRes.posHeap;
      normHeap = dRes.normHeap;
      if (dRes.updated) moved = true;
    } else {
      blasId = ensureStaticBlas(state, native, rec, alphaTest);
    }

    if (mesh.isInstancedMesh) {
      const instN = instCountOf(mesh);

      let im = state.instMeshes.get(mesh);
      if (!im) {
        im = { world: new Float64Array(16), matrixAttr: null, matrixVer: -1, count: -1, baseSlot: -1, blasId: 0, tlasFlag: -1, w0: 0, w1: 0, w2: 0, w3: 0, w4: 0, w5: 0 };
        state.instMeshes.set(mesh, im);
      }
      const sameSlot = !instRealloc && im.baseSlot === slot && im.count === instN;
      const we = mesh.matrixWorld.elements, mw = im.world;
      const srcAttr = instMatrixOf(mesh);
      let xfSame = sameSlot && im.matrixAttr === srcAttr && im.matrixVer === srcAttr.version;
      if (xfSame) {
        for (let j = 0; j < 16; j++) { if (mw[j] !== we[j]) { xfSame = false; break; } }
      }
      if (!xfSame) {
        for (let j = 0; j < 16; j++) mw[j] = we[j];
        im.matrixAttr = srcAttr;
        im.matrixVer = srcAttr.version;
        const ia = srcAttr.array;
        for (let k = 0; k < instN; k++) {
          const mo = k * 16, xo = (slot + k) * 12;
          for (let r = 0; r < 3; r++) {
            const ro = xo + r * 4, wr0 = we[r], wr1 = we[4 + r], wr2 = we[8 + r], wr3 = we[12 + r];
            for (let c = 0; c < 4; c++) {
              const mc = mo + c * 4;
              const v = Math.fround(wr0 * ia[mc] + wr1 * ia[mc + 1] + wr2 * ia[mc + 2] + wr3 * ia[mc + 3]);
              if (instXf[ro + c] !== v) { instXf[ro + c] = v; moved = true; }
            }
          }
        }
      }

      const tlasFlag = instanceFlagsOf(mesh, alphaTest);
      const w0 = posHeap, w1 = normHeap, w2 = rec.idx.attr ? rec.idx.heap : 0, w3 = flags, w4 = uvHeapIdx, w5 = matK;
      if (!sameSlot || im.blasId !== blasId || im.tlasFlag !== tlasFlag || im.w0 !== w0 || im.w1 !== w1 || im.w2 !== w2 || im.w3 !== w3 || im.w4 !== w4 || im.w5 !== w5) {
        im.blasId = blasId; im.tlasFlag = tlasFlag; im.w0 = w0; im.w1 = w1; im.w2 = w2; im.w3 = w3; im.w4 = w4; im.w5 = w5;
        for (let k = 0; k < instN; k++) {
          const s = slot + k;
          if (instBlas[s] !== blasId) { instBlas[s] = blasId; moved = true; }
          if (instFlags[s] !== tlasFlag) { instFlags[s] = tlasFlag; moved = true; }
          const ro = s * (INSTANCE_STRIDE / 4);
          if (instRec[ro] !== w0) { instRec[ro] = w0; instDirty = true; }
          if (instRec[ro + 1] !== w1) { instRec[ro + 1] = w1; instDirty = true; }
          if (instRec[ro + 2] !== w2) { instRec[ro + 2] = w2; instDirty = true; }
          if (instRec[ro + 3] !== w3) { instRec[ro + 3] = w3; instDirty = true; }
          if (instRec[ro + 4] !== w4) { instRec[ro + 4] = w4; instDirty = true; }
          if (instRec[ro + 5] !== w5) { instRec[ro + 5] = w5; instDirty = true; }
        }
      }
      im.baseSlot = slot;
      im.count = instN;
      slot += instN;
      continue;
    }

    if (emit) flags |= emit.flagOf(mesh, slot);

    // transform: 12 numbers of the world matrix (row-major 3x4), written only where different (compared after rounding to float32, as stored)
    const e = mesh.matrixWorld.elements, xo = slot * 12;
    for (let j = 0; j < 12; j++) {
      const v = Math.fround(e[XF_FROM[j]]);
      if (instXf[xo + j] !== v) { instXf[xo + j] = v; moved = true; }
    }
    if (instBlas[slot] !== blasId) { instBlas[slot] = blasId; moved = true; }
    const tlasFlag = instanceFlagsOf(mesh, alphaTest);
    if (instFlags[slot] !== tlasFlag) { instFlags[slot] = tlasFlag; moved = true; }

    // instance record (matches _RTInstance); word 6 is the material table's heap index, set below once the table's final buffer is known
    recWord[0] = posHeap; recWord[1] = normHeap; recWord[2] = rec.idx.attr ? rec.idx.heap : 0; recWord[3] = flags;
    recWord[4] = uvHeapIdx; recWord[5] = matK; recWord[6] = 0; recWord[7] = 0;
    const ro = slot * (INSTANCE_STRIDE / 4);
    for (let w = 0; w < 6; w++) if (instRec[ro + w] !== recWord[w]) { instRec[ro + w] = recWord[w]; instDirty = true; }
    slot++;
  }

  // Material table upload, then its heap index goes into every instance record.
  if (!state.matBufId) growMaterialTable(state, native, 1);
  if (matCount !== state.matCount) { state.matCount = matCount; matDirty = true; }
  if (matDirty || state.matUploaded !== state.matBufId) {
    native.writeBuffer(state.matBufId, 0, new Uint8Array(state.matWords.buffer, 0, Math.max(1, matCount) * MATERIAL_STRIDE));
    state.matUploaded = state.matBufId;
  }
  const matHeapIdx = heapOf(state, native, state.matBufId);
  for (let s = 0; s < totalInstances; s++) {
    const o = s * (INSTANCE_STRIDE / 4) + 6;
    if (instRec[o] !== matHeapIdx) { instRec[o] = matHeapIdx; instDirty = true; }
  }

  // Instance table: upload only when something in it changed (material edit, new mesh).
  if (instDirty) native.writeBuffer(state.instBufId, 0, new Uint8Array(instRec.buffer, 0, Math.max(1, totalInstances) * INSTANCE_STRIDE));

  // BLAS compaction once, a few frames after the last new BLAS (compaction moves BLAS memory: the TLAS is rebuilt in full for 4 frames).
  if (state.compactIn > 0 && --state.compactIn === 0) {
    native.compactBLAS();
    state.tlasForce = 4;
  }
  // TLAS: native refits when only transforms changed; nothing at all when no instance moved.
  const rebuild = moved || state.tlasForce > 0 || !state.tlasId;
  if (state.tlasForce > 0) state.tlasForce--;
  const tlasId = rebuild ? native.buildTLAS(totalInstances, instXf, instBlas, instFlags) : native.buildTLAS(null);
  state.tlasId = tlasId;
  meshes.length = 0;
  // Evict SkinRecs not visited this frame so removed SkinnedMeshes with shared geometries cannot leak handles.
  if (state.liveDeforms.length > 0) {
    for (let i = state.liveDeforms.length - 1; i >= 0; i--) {
      const srec = state.liveDeforms[i];
      if (srec.seenStamp !== stamp) releaseDeformRec(state, native, srec);
    }
  }
  if (emit) emit.end(native);

  // Light list (besides the sun): the one array hit shading reads and ReSTIR/RIS samples (lightStore.js). Pool sources are already in it; hand-placed three lights are synced here
  // (a few, compared field by field); only changed records go up, the alias table only when a power changed.
  const store = lightStoreOf(scene), tl = performance.now();
  store.syncHand(lights);
  state.lightGpu ||= { lightBufId: 0, aliasBufId: 0, cap: 0, store: null };
  state.lightTable = store.upload(native, state.lightGpu);
  store.cpuMs += performance.now() - tl;
  writeRayUniforms(renderer, state, native, tlasId, state.lightTable, sun, hemi, scene);
  syncRegir(renderer, backend, native, state, store, state.lightTable);
  lights.length = 0; state.sun = state.hemi = null;   // no reference to scene objects is kept between frames (lastScene, the dedup key, is the one kept)
}

/** The ReGIR grid for this frame: decide on / off (levers, local light count, a camera seen), place it on the camera and record its build. Recorded here,
 *  right after the light list and alias table went up (both passes), so it runs before every reader this frame (the scene pass, restir.*). Off: the readers'
 *  uniform regirSlots is 0 and every candidate comes from the alias table, exactly as without a grid. */
function syncRegir(renderer, backend, native, state, store, table) {
  const g = state.regir, u = getRTUniforms();
  const local = table.count - table.dirCount;
  let why = null;
  if (g.maxSlots === 0 || g.mode === 'off') why = g.maxSlots === 0 && g.mode !== 'off' ? 'off: no grid on the best tier' : 'off: disabled';
  else if (g.slots === 0) why = 'off: not on this tier';
  else if (local === 0) why = 'off: no local lights';
  else if (g.mode === 'auto' && local <= REGIR_MIN_LIGHTS) why = `off: ${local} local lights <= ${REGIR_MIN_LIGHTS} (auto)`;
  else if (!g.hasCam) why = 'off: no camera yet';
  if (why) { g.on = false; g.why = why; u.regirSlots.value = 0; return; }
  if (!g.cell) g.cell = regirCellSize(store.raw, table.count, table.dirCount);   // shortcut: chosen once, a later big change of the lights' scale keeps it, recompute when a game needs that
  if (!g.gpu || g.gpu.maxSlots < g.maxSlots) g.gpu = createRegirGrid(g.maxSlots);   // a later Quality with a better tier: the smaller buffer is left to the renderer to free
  const slots = Math.min(g.slots, g.gpu.maxSlots);
  regirOrigin(g.cam, g.cell, g.origin);
  u.regirIdx.value = g.gpu.heapIndex(backend, native);
  u.regirSlots.value = slots;
  u.regirStride.value = g.gpu.maxSlots;
  u.regirOrigin.value.copy(g.origin);
  u.regirCell.value = g.cell;
  g.gpu.setSlots(slots);
  for (const n of g.gpu.nodes) renderer.compute(n);   // presample, then build
  g.on = true;
  g.why = `on: ${local} local lights (${g.mode})`;
}

/** The ray uniforms (heap indices, light counts, sun, sky and ambient colors) for this frame; apart from syncScene so that the doubles written here stay unboxed there. */
function writeRayUniforms(renderer, state, native, tlasId, table, sun, hemi, scene) {
  const rtUniforms = getRTUniforms();
  rtUniforms.tlasIdx.value = heapOf(state, native, tlasId);
  rtUniforms.instIdx.value = heapOf(state, native, state.instBufId);
  rtUniforms.lightsIdx.value = heapOf(state, native, state.lightGpu.lightBufId);
  rtUniforms.aliasIdx.value = heapOf(state, native, state.lightGpu.aliasBufId);
  rtUniforms.lightTotal.value = table.count;
  rtUniforms.dirCount.value = table.dirCount;
  const emit = state.emit;
  if (emit) {
    rtUniforms.emitMeshIdx.value = heapOf(state, native, emit.meshGpu.lightBufId);
    rtUniforms.emitMeshAliasIdx.value = heapOf(state, native, emit.meshGpu.aliasBufId);
    rtUniforms.emitMeshTotal.value = emit.table.count;
    rtUniforms.emitTriAliasIdx.value = heapOf(state, native, emit.triBufId);
    rtUniforms.emitXfIdx.value = heapOf(state, native, emit.xfBufId);
    rtUniforms.emitPowerTotal.value = emit.powerTotal;
  }
  rtUniforms.frameIndex.value = state.frame++;
  // the engine's cloud shadow (rtNodes.js _rtCloud): this frame's values of the uniforms the 'clouds' patch reads on screen; no engine, no clouds
  const E = boundUniforms(renderer);
  if (E) {
    const ph = E.uCloudShadowPhase.value;
    rtUniforms.cloudDrift.value.set(ph.x, ph.y, E.uCloudShadowScale.value, E.uWeatherCloud.value);
    rtUniforms.cloudDark.value = E.uCloudShadow.value;
  } else rtUniforms.cloudDark.value = 0;
  const angDeg = renderer.raytracing?.sunAngularSize || 0;
  rtUniforms.sunTanHalfAngle.value = angDeg > 0 ? Math.tan((angDeg * 0.5) * Math.PI / 180) : 0;

  if (sun) {
    _v0.setFromMatrixPosition(sun.matrixWorld);
    _v1.setFromMatrixPosition(sun.target.matrixWorld);
    rtUniforms.sunDir.value.subVectors(_v0, _v1).normalize();
    rtUniforms.sunColor.value.set(sun.color.r * sun.intensity, sun.color.g * sun.intensity, sun.color.b * sun.intensity);
  } else {
    rtUniforms.sunColor.value.set(0, 0, 0);   // no directional light: no sun in the ray effects either (the uniform's default is a placeholder sun)
  }
  // the sky rays see on a miss: one cube drawn from the scene's background (sky.js), read by direction in rtNodes.js _rtSky
  const skyTex = updateSkyMap(renderer, scene, hemi, state.ambient);
  rtUniforms.skyIdx.value = heapOf(state, native, renderer.backend.get(skyTex).id);
  rtUniforms.skySmp.value = heapOf(state, native, state.samplerId);
  // specular-ray hits without per-pixel GI have no GI of their own: the scene's ambient stands in, as the radiance a diffuse albedo of 1 sends back under it.
  // A hemisphere light: three's irradiance mix(ground, sky) * intensity averaged over normals is (sky + ground) / 2 * intensity, radiance = irradiance / PI.
  // Ambient lights: irradiance color * intensity on every normal, radiance that / PI.
  // An environment map that states its mean radiance (the engine's default ambient map, engine render/lights.js) adds that x environmentIntensity, so the
  // hits see the same ambient as the raster surfaces in Chrome
  const amb = rtUniforms.ambientColor.value.set(0, 0, 0);
  if (hemi) {
    const k = hemi.intensity * 0.5 / Math.PI;
    amb.set((hemi.color.r + hemi.groundColor.r) * k, (hemi.color.g + hemi.groundColor.g) * k, (hemi.color.b + hemi.groundColor.b) * k);
  }
  const a = state.ambient;
  amb.set(amb.x + a.r / Math.PI, amb.y + a.g / Math.PI, amb.z + a.b / Math.PI);
  const mean = scene.environment?.userData.meanRadiance, ei = scene.environmentIntensity ?? 1;
  if (mean) amb.set(amb.x + mean.r * ei, amb.y + mean.g * ei, amb.z + mean.b * ei);
}

/** Releases all native raytracing resources owned by `backend` before device shutdown. */
export function disposeRaytracing(backend) {
  const state = _stateByBackend.get(backend);
  if (!state) return;
  _stateByBackend.delete(backend);
  resetRTUniforms();   // the heap indices in them name this backend's resources, about to be freed
  const native = backend.native;
  disposeSkyMap(backend.renderer);
  while (state.liveDeforms.length > 0) releaseDeformRec(state, native, state.liveDeforms[state.liveDeforms.length - 1]);
  for (const rec of state.liveGeoms) {
    releaseBlas(state, native, rec);
    for (const [src, copy] of [[rec.posSrc, rec.posPacked], [rec.normSrc, rec.normPacked], [rec.uvSrc, rec.uvPacked], [rec.skinWgtSrc, rec.skinWgtPacked]]) {
      if (!copy || copy === src) continue;
      const id = backend.get(copy).id;
      if (id !== undefined) backend.destroyAttribute(copy);
      _packed.delete(src);
    }
    if (rec.skinIdxPacked && rec.skinIdxPacked !== rec.skinIdxSrc) {
      const id = backend.get(rec.skinIdxPacked).id;
      if (id !== undefined) backend.destroyAttribute(rec.skinIdxPacked);
      _packedSkinIdx.delete(rec.skinIdxSrc);
    }
    dropCopy(backend, rec.morphPacked);
    if (rec.idxOwn) {
      const id = backend.get(rec.idxOwn).id;
      if (id !== undefined) backend.destroyAttribute(rec.idxOwn);
      rec.idxOwn = null;
    }
  }
  state.liveGeoms.clear();
  if (state.deformPsoId) { native.release(state.deformPsoId); state.deformPsoId = 0; }
  if (state.samplerId) { native.release(state.samplerId); state.samplerId = 0; }
  if (state.instBufId) { native.release(state.instBufId); state.instBufId = 0; }
  if (state.matBufId) { native.release(state.matBufId); state.matBufId = 0; }
  if (state.lightGpu) {
    if (state.lightGpu.lightBufId) native.release(state.lightGpu.lightBufId);
    if (state.lightGpu.aliasBufId) native.release(state.lightGpu.aliasBufId);
    state.lightGpu = null;
  }
  state.emit?.dispose(native);
  state.emit = null;
  state.heap.clear();
}
