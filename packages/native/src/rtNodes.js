// TSL raytracing nodes (rtShadow, rtSpecular) and the shared HLSL hit-shading library for SM 6.6 inline RayQuery on HLSLNodeBuilder.
// Throws on any non-HLSL backend (WGSL / GLSL).
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { renderGroup } from 'three/src/nodes/core/UniformGroupNode.js';
import { nodeObject, vec3, vec4, float } from 'three/src/nodes/tsl/TSLCore.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { HLSL_RT_SHADOW_SRC, HLSL_RT_HIT_SRC, HLSL_RT_SPECULAR_SRC, RT_CLOUD_FN, rtCloudFactor, REGIR_DIMS } from './rtHlsl.js';
export { REGIR_DIMS };
// Automatic grid threshold. The hit shader's exact-light count (8) is independent.
export const REGIR_MIN_LIGHTS = 12;
export const REGIR_CELLS = REGIR_DIMS[0] * REGIR_DIMS[1] * REGIR_DIMS[2];

let _rtUniforms = null;
let _rtInitial = null;   // the uniforms' first values, for resetRTUniforms
export function getRTUniforms() {
  if (_rtUniforms === null) {
    _rtUniforms = {
      tlasIdx: uniform(0, 'uint').setGroup(renderGroup),
      instIdx: uniform(0, 'uint').setGroup(renderGroup),
      lightsIdx: uniform(0, 'uint').setGroup(renderGroup),
      aliasIdx: uniform(0, 'uint').setGroup(renderGroup),     // alias table over the light list (for RIS light sampling)
      lightTotal: uniform(0, 'uint').setGroup(renderGroup),   // lights in the list
      dirCount: uniform(0, 'uint').setGroup(renderGroup),     // the first dirCount records are the directional lights (lightStore keeps them in front)
      // Emitter table (emitters.js, raytracing.js writes these; _rtEmitNee reads them for rtGI's first hop and the radiance cache's update paths): heap indices of the mesh records, the alias over the meshes, the alias over the
      // triangles of all of them, the transform slots; the mesh count; the sum of their power (0 = nothing to draw from)
      emitMeshIdx: uniform(0, 'uint').setGroup(renderGroup),
      emitMeshAliasIdx: uniform(0, 'uint').setGroup(renderGroup),
      emitMeshTotal: uniform(0, 'uint').setGroup(renderGroup),
      emitTriAliasIdx: uniform(0, 'uint').setGroup(renderGroup),
      emitXfIdx: uniform(0, 'uint').setGroup(renderGroup),
      emitPowerTotal: uniform(0, 'float').setGroup(renderGroup),
      // Hit shading loops over every local light while there are at most exactMax of them, else picks one by RIS (_rtDirectRadiance). A check sets it to
      // 0xFFFFFFFF to get the exact loop at any light count (examples/hit-ris-check.mjs), so there is no second exact implementation.
      exactMax: uniform(8, 'uint').setGroup(renderGroup),
      // ReGIR grid (regir.js builds it, raytracing.js owns the buffer and writes these): the slots' SRV heap index, the slots used per cell this tier
      // (0 = grid off: every candidate comes from the alias table), the slots allocated per cell (buffer stride), the grid's world-space corner and cell size
      regirIdx: uniform(0, 'uint').setGroup(renderGroup),
      regirSlots: uniform(0, 'uint').setGroup(renderGroup),
      regirStride: uniform(0, 'uint').setGroup(renderGroup),
      regirOrigin: uniform(new Vector3()).setGroup(renderGroup),
      regirCell: uniform(1.0, 'float').setGroup(renderGroup),
      frameIndex: uniform(0, 'uint').setGroup(renderGroup),
      sunDir: uniform(new Vector3(0.5, 0.8, 0.3)).setGroup(renderGroup),
      sunColor: uniform(new Vector3(3, 3, 3)).setGroup(renderGroup),
      // The sky cube rays read on a miss (sky.js draws it from scene.background) and the sampler to read it with: heap indices
      skyIdx: uniform(0, 'uint').setGroup(renderGroup),
      skySmp: uniform(0, 'uint').setGroup(renderGroup),
      // Unoccluded fill on hits of rays that carry no GI of their own (rtSpecular without per-pixel GI): the hemisphere light's irradiance / PI, zero without one (raytracing.js sets it)
      ambientColor: uniform(new Vector3(0, 0, 0)).setGroup(renderGroup),
      sunTanHalfAngle: uniform(0.0, 'float').setGroup(renderGroup),
      // Sun-disc shadow ray count per pixel: 8 standalone (no denoiser), 1-2 under DLSS-RR (spatiotemporally reconstructed by Ray Reconstruction).
      sunShadowSamples: uniform(8, 'uint').setGroup(renderGroup),
      // Roughness cutoff above which non-metal (metalness < 0.05) surfaces reuse per-pixel rtGI irradiance instead of tracing an extra GGX rtSpecular ray.
      // 0 = disabled (exact GGX ray for every roughness, default standalone); Quality sets ~0.82 on the ray path for matte grass/foliage/terrain speed.
      specRoughCutoff: uniform(0.0, 'float').setGroup(renderGroup),
      // Surface-hashed radiance cache (radianceCache.js owns the buffers and writes these; _rtRadianceCacheFind reads it): SRV heap indices of the key and the resolved
      // value buffers, the table size (0 = no cache: the hook returns 0), the cell scale (voxel = 2^level / scale, level from the distance to rcCam), the camera position
      rcKeysIdx: uniform(0, 'uint').setGroup(renderGroup),
      rcValsIdx: uniform(0, 'uint').setGroup(renderGroup),
      rcCap: uniform(0, 'uint').setGroup(renderGroup),
      rcScale: uniform(50.0, 'float').setGroup(renderGroup),
      rcCam: uniform(new Vector3()).setGroup(renderGroup),
      // rtGI on (1) / off (0): no tier writes it (the ray path runs per-pixel GI on every tier); a measuring switch only, examples/emissive-check.mjs times and
      // measures the noise of the picture without rtGI through it
      gateGI: uniform(1.0, 'float').setGroup(renderGroup),
      // 1 = rtGI's first hop and the radiance cache's update paths light surfaces from the emitter table by next-event estimation (and their rays' hits on a
      // table mesh add no emission); 0 = rays only.
      // Not a quality setting: examples/emissive-check.mjs sets it to 0 as the control for "NEE gives the same mean as hit-counting".
      emitNee: uniform(1.0, 'float').setGroup(renderGroup),
      // The engine's cloud shadow on hits (_rtCloud): raytracing.js copies the engine's uniforms here each frame: drift = (uCloudShadowPhase.xy, uCloudShadowScale,
      // uWeatherCloud), dark = uCloudShadow (0 = off, also with no engine). Copies and not the engine's own nodes: ray code reads only this set (N23)
      cloudDrift: uniform(new Vector4(0, 0, 0.006, 0)).setGroup(renderGroup),
      cloudDark: uniform(0.0, 'float').setGroup(renderGroup),
      // Debug view only (examples/lighting-gate.mjs): 1 = a lit Standard / Physical surface outputs just its indirect irradiance E / PI (an albedo-1 Lambertian's radiance from E), 0 = the normal picture. Never set by Quality.
      debugView: uniform(0.0, 'float').setGroup(renderGroup),
    };
    _rtInitial = Object.fromEntries(Object.entries(_rtUniforms).map(([k, u]) => [k, u.value?.clone ? u.value.clone() : u.value]));
  }
  return _rtUniforms;
}

/** Puts every ray uniform back to its first value (heap indices 0 = the null descriptor, counts 0). The uniforms are one set per process, but the heap indices
 *  in them belong to one device's resources: after an engine is disposed its slots go back to the free list and the next engine hands them to other
 *  resources, so a stale TLAS index left here made the next engine's first frames (the fog's inject pass runs in onBeforeDraw, before this frame's
 *  updateRaytracingScene writes the indices) trace against a texture's descriptor: DXGI_ERROR_DEVICE_HUNG. disposeRaytracing calls it. */
export function resetRTUniforms() {
  if (_rtUniforms === null) return;
  for (const [k, u] of Object.entries(_rtUniforms)) {
    const v = _rtInitial[k];
    if (v?.clone) u.value.copy(v); else u.value = v;
  }
}

const _shadowCode = new CodeNode(HLSL_RT_SHADOW_SRC), _hitCode = new CodeNode(HLSL_RT_HIT_SRC), _specularCode = new CodeNode(HLSL_RT_SPECULAR_SRC);

function addCodes(builder, codes) {
  if (!builder.isHLSLNodeBuilder) throw codedError('native-rt-builder', 'the ray tracing nodes require HLSLNodeBuilder');
  for (const c of codes) {
    if (!c) continue;
    c.build(builder);
    builder.addInclude(c);
  }
}

// The shared start of every node that calls custom HLSL: the HLSL-only check, the ray tracing includes (the shadow ray function and, unless
// shadowOnly, the shared hit library and rtSpecular), then the node's own code block (when it has one).
export function includeRTCode(builder, code = null, shadowOnly = false) {
  if (!shadowOnly) addCloudFn(builder);
  addCodes(builder, shadowOnly ? [_shadowCode, code] : [_shadowCode, _hitCode, _specularCode, code]);
}

// Puts tdRtCloudFactor's definition (and the noise functions it calls) into the shader's code list before the hit library that calls it. Building a call
// registers the function once per shader (three's FunctionNode); the call text itself is not used. Its name must be the one the hit library calls: three
// renames a function only when its name is taken, so a different name means a clash to fix, not a silently uncalled function.
function addCloudFn(builder) {
  const call = rtCloudFactor(vec3(0, 0, 0), vec4(0, 0, 0, 0), float(0)).build(builder, 'float');
  if (!String(call).startsWith(RT_CLOUD_FN + '(')) throw codedError('native-rt-builder', `ray hit shading: the cloud shadow function compiled as '${call}', not ${RT_CLOUD_FN}(...); another declaration took the name`);
}

// A statement-style node (a compute pass): includes, then one HLSL call line; makeCall runs after the includes so its argument builds land in order.
export function emitRTCall(builder, node, code, makeCall) {
  includeRTCode(builder, code);
  builder.addLineFlowCode(makeCall(), node);
  return '';
}

/** Shared compute pass node storing pass kind and arguments (not named p/r/s/t — those are TSL swizzles). */
export class RTPassNode extends Node {
  constructor(kind, args) {
    super('void');
    this.kind = kind;
    this.args = args;
  }
}

// HLSL expression building the _RTEmit struct (the emitter table and the emitNee switch) for the callers of _rtEmitNee.
export function rtEmitArg(builder) {
  const u = getRTUniforms();
  const b = (n, t) => n.build(builder, t);
  return `_rtMakeEmit( ${b(u.emitMeshIdx, 'uint')}, ${b(u.emitMeshAliasIdx, 'uint')}, ${b(u.emitMeshTotal, 'uint')}, ${b(u.emitTriAliasIdx, 'uint')}, ${b(u.emitXfIdx, 'uint')}, `
    + `${b(u.emitPowerTotal, 'float')}, ${b(u.emitNee, 'float')} )`;
}

// Ambient for rays that integrate indirect light themselves (rtGI, the path tracer): the sky reaches them through escaped rays, a fill would count it twice.
export const RT_NO_AMBIENT = vec3(0, 0, 0);

// HLSL expression building the _RTScene struct from the engine uniforms; callers that integrate indirect light pass RT_NO_AMBIENT.
// clouds false: the engine's cloud shadow stays off on this pass's hits (the light map baker: a bake would freeze one moment of drifting clouds).
export function rtSceneArg(builder, ambientNode = getRTUniforms().ambientColor, { clouds = true } = {}) {
  const u = getRTUniforms();
  const b = (n, t) => n.build(builder, t);
  return `_rtMakeScene( ${b(u.tlasIdx, 'uint')}, ${b(u.instIdx, 'uint')}, ${b(u.lightsIdx, 'uint')}, ${b(u.lightTotal, 'uint')}, ${b(u.dirCount, 'uint')}, ${b(u.exactMax, 'uint')}, ${b(u.aliasIdx, 'uint')}, `
    + `${b(u.regirIdx, 'uint')}, ${b(u.regirSlots, 'uint')}, ${b(u.regirStride, 'uint')}, ${b(u.regirOrigin, 'vec3')}, ${b(u.regirCell, 'float')}, ${b(u.sunDir, 'vec3')}, ${b(u.sunColor, 'vec3')}, ${b(u.skyIdx, 'uint')}, ${b(u.skySmp, 'uint')}, ${b(ambientNode, 'vec3')}, `
    + `${b(u.rcKeysIdx, 'uint')}, ${b(u.rcValsIdx, 'uint')}, ${b(u.rcCap, 'uint')}, ${b(u.rcScale, 'float')}, ${b(u.rcCam, 'vec3')}, `
    + (clouds ? `${b(u.cloudDrift, 'vec4')}, ${b(u.cloudDark, 'float')} )` : 'float4( 0.0, 0.0, 0.0, 0.0 ), 0.0 )');
}

class RTShadowNode extends Node {
  constructor(positionNode, lightDirNode) {
    super('float');
    this.isRTShadowNode = true;
    this.positionNode = positionNode;
    this.lightDirNode = lightDirNode;
  }
  generate(builder) {
    includeRTCode(builder, null, true);
    const u = getRTUniforms();
    const tlas = u.tlasIdx.build(builder, 'uint');
    const inst = u.instIdx.build(builder, 'uint');
    const pos = this.positionNode.build(builder, 'vec3');
    const dir = this.lightDirNode.build(builder, 'vec3');
    const tanHalf = u.sunTanHalfAngle.build(builder, 'float');
    const frame = u.frameIndex.build(builder, 'uint');
    const samples = u.sunShadowSamples.build(builder, 'uint');
    return `tsl_rtShadow( ${tlas}, ${inst}, ${pos}, ${dir}, ${tanHalf}, ${builder.getFragCoord()}, ${frame}, ${samples} )`;
  }
}

class RTSegmentShadowNode extends Node {
  constructor(fromNode, toNode) {
    super('float');
    this.isRTSegmentShadowNode = true;
    this.fromNode = fromNode;
    this.toNode = toNode;
  }
  generate(builder) {
    includeRTCode(builder, null, true);
    const u = getRTUniforms();
    const tlas = u.tlasIdx.build(builder, 'uint');
    const inst = u.instIdx.build(builder, 'uint');
    const from = this.fromNode.build(builder, 'vec3');
    const to = this.toNode.build(builder, 'vec3');
    return `tsl_rtSegmentShadow( ${tlas}, ${inst}, ${from}, ${to} )`;
  }
}

class RTSpecularNode extends Node {
  constructor(positionNode, normalNode, viewDirNode, roughnessNode, f0Node, f90Node) {
    super('vec3');
    this.isRTSpecularNode = true;
    this.positionNode = positionNode;
    this.normalNode = normalNode;
    this.viewDirNode = viewDirNode;
    this.roughnessNode = roughnessNode;
    this.f0Node = f0Node;
    this.f90Node = f90Node;
  }
  generate(builder) {
    includeRTCode(builder);
    const b = (n, t) => n.build(builder, t);
    const px = `${builder.getFragCoord()}, ${getRTUniforms().frameIndex.build(builder, 'uint')}`;
    // under per-pixel GI (wheels/rtGI.js) the hit takes its indirect light from the radiance cache or its own GI bounce (_rtSpecularIndirect), no fill on top;
    // without it the hemisphere stand-in (ambientColor) is all the indirect light it gets
    const perPixel = !!builder.renderer.engineGI?.perPixel;
    const ambient = perPixel ? RT_NO_AMBIENT : getRTUniforms().ambientColor;
    return `tsl_rtSpecular( ${rtSceneArg(builder, ambient)}, ${b(this.positionNode, 'vec3')}, ${b(this.normalNode, 'vec3')}, ${b(this.viewDirNode, 'vec3')}, `
      + `${b(this.roughnessNode, 'float')}, ${b(this.f0Node, 'vec3')}, ${b(this.f90Node, 'float')}, ${px}, ${rtEmitArg(builder)}, ${perPixel} )`;
  }
}

export const rtShadow = (position, lightDir) => nodeObject(new RTShadowNode(nodeObject(position), nodeObject(lightDir)));
export const rtSegmentShadow = (fromPos, toPos) => nodeObject(new RTSegmentShadowNode(nodeObject(fromPos), nodeObject(toPos)));
export const rtSpecular = (position, normal, viewDir, roughness, f0, f90) => nodeObject(new RTSpecularNode(...[position, normal, viewDir, roughness, f0, f90].map(n => nodeObject(n))));
