// TSL raytracing nodes (rtShadow, rtSpecular) and the shared HLSL hit-shading library for SM 6.6 inline RayQuery on HLSLNodeBuilder.
// Throws on any non-HLSL backend (WGSL / GLSL).
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { renderGroup } from 'three/src/nodes/core/UniformGroupNode.js';
import { nodeObject, vec3, vec4, float, Fn } from 'three/src/nodes/tsl/TSLCore.js';
import DFGLUT from 'three/src/nodes/functions/BSDF/DFGLUT.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { cloudFactor } from '../../engine/render/fx/cloudShadow.tsl.js';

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

// Instance record, index loader and the alpha test live here (the shadow source is always included first), so shadow, reflection and GI rays share one any-hit logic.
// three's DFG table (DFGLUT keeps it private; its shader function builds the DataTexture on first call) as an HLSL constant array of float2( scale, bias ), half floats decoded.
function halfToFloat(h) {
  const e = (h >> 10) & 31, f = h & 1023, sign = h >> 15 ? -1 : 1;
  return sign * (e === 0 ? f / 1024 * 2 ** -14 : (1 + f / 1024) * 2 ** (e - 15));
}
function dfgTableHlsl() {
  const data = DFGLUT.shaderNode.jsFunc({ roughness: float(0), dotNV: float(0) }).node.value.image.data;
  const rows = [];
  for (let i = 0; i < data.length; i += 2) rows.push(`float2( ${halfToFloat(data[i])}, ${halfToFloat(data[i + 1])} )`);
  return `static const float2 _rtDfg[${rows.length}] = { ${rows.join(', ')} };`;
}

const HLSL_RT_SHADOW_SRC = `struct _RTInstance {
	uint4 bufs;         // position, normal, index buffer heap indices, flags (1 index, 2 u16, 4 normal, 8 uv + maps, 16 alpha test, 32 mesh is in the emitter table)
	uint4 extra;        // uv buffer heap index, material index, material table heap index, unused
};

// One record per distinct material (raytracing.js materialRecord): the parameters of MeshStandardMaterial / MeshPhysicalMaterial that hit shading reads.
struct _RTMaterial {
	float4 baseColor;   // rgb color, w alphaTest threshold
	float4 emissive;    // rgb emissive * intensity, w metalness
	float4 params;      // x roughness, yz normalScale, w opacity
	float4 uvTransform; // map repeat (xy) and offset (zw)
	uint4  tex0;        // map, roughnessMap, metalnessMap, normalMap heap indices
	uint4  tex1;        // emissiveMap heap index, sampler heap index, flags (1 map, 2 normal, 4 roughness, 8 metalness, 16 emissive, 32 alphaMap, 64 DoubleSide, 128 BackSide, 256 engine cloud shadow), alphaMap heap index
};

// The one rule for which side of a triangle glows, read by every hit (_rtTraceHit) and by the emitter sampler (_rtEmitNee): the side three draws, so
// FrontSide glows only from the front, BackSide only from the back, DoubleSide from both. front: the ray meets the triangle's front side (three's winding).
// Why it matters: if both sides glowed, the inner faces of a closed emitter (a box, a tube) would be drawn by NEE and hidden only by the mesh's own shadow
// ray, which a castShadow = false mesh or one thinner than the shadow ray's 2 cm end gap never casts, so that emitter's light was counted twice.
static const uint RT_MAT_DOUBLE = 64u, RT_MAT_BACK = 128u;
// The material draws the engine's cloud shadow (its built-in 'clouds' patch; raytracing.js refreshMaterial): its hits take the same factor on their
// directional light (_rtCloud) as its pixels on screen do
static const uint RT_MAT_CLOUDS = 256u;
bool _rtEmitsFrom( uint matFlags, bool front ) { return ( matFlags & RT_MAT_DOUBLE ) != 0u || front != ( ( matFlags & RT_MAT_BACK ) != 0u ); }

uint3 _rtLoadIndices( uint idxBufIdx, uint flags, uint tri ) {
\tuint base = tri * 3u;
\tif ( ( flags & 1u ) == 0u ) return uint3( base, base + 1u, base + 2u );
\tByteAddressBuffer ib = ResourceDescriptorHeap[NonUniformResourceIndex( idxBufIdx )];
\tif ( ( flags & 2u ) != 0u ) {
\t\tuint b0 = base * 2u, b1 = ( base + 1u ) * 2u, b2 = ( base + 2u ) * 2u;
\t\tuint i0 = ( ib.Load( b0 & ~3u ) >> ( ( b0 & 2u ) * 8u ) ) & 0xFFFFu;
\t\tuint i1 = ( ib.Load( b1 & ~3u ) >> ( ( b1 & 2u ) * 8u ) ) & 0xFFFFu;
\t\tuint i2 = ( ib.Load( b2 & ~3u ) >> ( ( b2 & 2u ) * 8u ) ) & 0xFFFFu;
\t\treturn uint3( i0, i1, i2 );
\t}
\treturn uint3( ib.Load( base * 4u ), ib.Load( ( base + 1u ) * 4u ), ib.Load( ( base + 2u ) * 4u ) );
}

_RTMaterial _rtLoadMaterial( _RTInstance inst ) {
	StructuredBuffer<_RTMaterial> mats = ResourceDescriptorHeap[inst.extra.z];
	return mats[inst.extra.y];
}

float2 _rtHitUV( _RTInstance inst, _RTMaterial m, uint3 idx, float3 w ) {
	ByteAddressBuffer uvb = ResourceDescriptorHeap[NonUniformResourceIndex( inst.extra.x )];
	return ( uvb.Load<float2>( idx.x * 8u ) * w.x + uvb.Load<float2>( idx.y * 8u ) * w.y + uvb.Load<float2>( idx.z * 8u ) * w.z ) * m.uvTransform.xy + m.uvTransform.zw;
}

// foot = the ray's footprint at the hit in uv units (0 = mip 0): the mip is where one texel of that map is as wide as the footprint.
float4 _rtSampleMap( uint texIdx, uint smpIdx, float2 uv, float foot ) {
	Texture2D<float4> tex = ResourceDescriptorHeap[NonUniformResourceIndex( texIdx )];
	SamplerState smp = SamplerDescriptorHeap[NonUniformResourceIndex( smpIdx )];
	float lod = 0.0;
	if ( foot > 0.0 ) {
		uint tw, th;
		tex.GetDimensions( tw, th );
		lod = max( log2( foot * float( max( tw, th ) ) ), 0.0 );
	}
	return tex.SampleLevel( smp, uv, lod );
}

// Which parts of a surface _rtSurfaceAt reads (each costs map reads, so a caller asks only for what it uses)
static const uint RT_SURF_BASE = 1u, RT_SURF_ROUGH = 2u, RT_SURF_METAL = 4u, RT_SURF_EMISSIVE = 8u, RT_SURF_ALPHA = 16u;
static const uint RT_SURF_SHADE = RT_SURF_BASE | RT_SURF_ROUGH | RT_SURF_METAL | RT_SURF_EMISSIVE;   // what hit shading needs: everything but alpha, which the candidate test already settled

struct _RTSurf { float3 base; float3 emissive; float metal; float rough; float alpha; };

// The material at a point of a triangle, the one place that reads the material's maps at a hit (hit shading, the alpha test and any other caller go through here).
// Without a mask bit the field keeps the material record's plain value (alpha: 1). Base, roughness, metalness and emissive maps are read at the mip of footprint foot (uv units, see _rtSampleMap), and only for an instance
// that has uv (inst.bufs.w & 8) and a material with maps; alpha is three's diffuse alpha, opacity * map.a * alphaMap.g (mip 0), and only for an alpha-test instance (inst.bufs.w & 16): a cut-out
// point is where alpha < m.baseColor.w (the record keeps the alphaTest threshold there).
// shortcut: no alphaHash and no blended transparency (see-through surfaces are not in the ray scene), upgrade when a scene needs them
_RTSurf _rtSurfaceAt( _RTInstance inst, _RTMaterial m, uint3 idx, float3 w, float foot, uint mask ) {
	_RTSurf r;
	r.base = m.baseColor.rgb;
	r.emissive = m.emissive.rgb;
	r.metal = m.emissive.w;
	r.rough = m.params.x;
	r.alpha = 1.0;
	bool shade = ( inst.bufs.w & 8u ) != 0u && ( m.tex1.z & 31u ) != 0u && ( mask & RT_SURF_SHADE ) != 0u;
	bool cut = ( mask & RT_SURF_ALPHA ) != 0u && ( inst.bufs.w & 16u ) != 0u;
	if ( cut ) r.alpha = m.params.w;
	if ( shade || ( cut && ( inst.bufs.w & 8u ) != 0u && ( m.tex1.z & 33u ) != 0u ) ) {
		float2 uv = _rtHitUV( inst, m, idx, w );
		uint smp = m.tex1.y;
		if ( shade ) {
			if ( ( mask & RT_SURF_BASE ) != 0u && ( m.tex1.z & 1u ) != 0u ) r.base *= _rtSampleMap( m.tex0.x, smp, uv, foot ).rgb;
			if ( ( mask & RT_SURF_ROUGH ) != 0u && ( m.tex1.z & 4u ) != 0u ) r.rough *= _rtSampleMap( m.tex0.y, smp, uv, foot ).g;
			if ( ( mask & RT_SURF_METAL ) != 0u && ( m.tex1.z & 8u ) != 0u ) r.metal *= _rtSampleMap( m.tex0.z, smp, uv, foot ).b;
			if ( ( mask & RT_SURF_EMISSIVE ) != 0u && ( m.tex1.z & 16u ) != 0u ) r.emissive *= _rtSampleMap( m.tex1.x, smp, uv, foot ).rgb;
		}
		if ( cut && ( m.tex1.z & 1u ) != 0u ) r.alpha *= _rtSampleMap( m.tex0.x, smp, uv, 0.0 ).a;
		if ( cut && ( m.tex1.z & 32u ) != 0u ) r.alpha *= _rtSampleMap( m.tex1.w, smp, uv, 0.0 ).g;
	}
	return r;
}

// Alpha test for a non-opaque candidate triangle: true = solid (commit the hit), false = cut out (skip it).
// Only alpha-test instances are non-opaque in the acceleration structure; opaque ones never reach this.
bool _rtAlphaSolid( uint instBuf, uint instanceID, uint tri, float2 bary ) {
	StructuredBuffer<_RTInstance> insts = ResourceDescriptorHeap[instBuf];
	_RTInstance inst = insts[instanceID];
	if ( ( inst.bufs.w & 16u ) == 0u ) return true;
	_RTMaterial m = _rtLoadMaterial( inst );
	uint3 idx = _rtLoadIndices( inst.bufs.z, inst.bufs.w, tri );
	return _rtSurfaceAt( inst, m, idx, float3( 1.0 - bary.x - bary.y, bary.x, bary.y ), 0.0, RT_SURF_ALPHA ).alpha >= m.baseColor.w;
}

float _rtShadowRay( RaytracingAccelerationStructure tlas, uint instBuf, float3 origin, float3 dir, float tMax ) {   // instance mask 2 = casts shadow (raySceneRules.js)
\tRayDesc ray;
\tray.Origin = origin;
\tray.Direction = dir;
\tray.TMin = 0.005;
\tray.TMax = tMax;
\tRayQuery<RAY_FLAG_ACCEPT_FIRST_HIT_AND_END_SEARCH | RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
\tq.TraceRayInline( tlas, RAY_FLAG_NONE, 0x02, ray );
\twhile ( q.Proceed() ) {
\t\tif ( q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE && _rtAlphaSolid( instBuf, q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics() ) ) q.CommitNonOpaqueTriangleHit();
\t}
\treturn q.CommittedStatus() == COMMITTED_TRIANGLE_HIT ? 0.0 : 1.0;
}

// The spiral of 8 sun-disc samples is turned by a per-pixel angle (interleaved gradient noise, stepped by the golden ratio each frame): one shared pattern would
// put 8 copies of every shadow edge, each shifted by one sample's offset, into the picture as stairs that a wide penumbra (a 3.5 degree sun) never has; turned per
// pixel, the 8 levels become noise the upscaler's temporal pass (or DLSS-RR) averages out over frames.
// tlasIdx 0 = no ray scene yet (the heap's null descriptor, not an acceleration structure: tracing against it is undefined): lit / no hit
float tsl_rtShadow( uint tlasIdx, uint instIdx, float3 pos, float3 lightDir, float tanHalfAngle, float2 fragCoord, uint frame ) {
\tif ( tlasIdx == 0u ) return 1.0;
\tRaytracingAccelerationStructure tlas = ResourceDescriptorHeap[tlasIdx];
\tfloat3 dir = normalize( lightDir );
\tfloat3 origin = pos + dir * 0.005;
\tif ( tanHalfAngle <= 0.0 ) return _rtShadowRay( tlas, instIdx, origin, dir, 1e4 );
\tfloat3 up = abs( dir.y ) < 0.999 ? float3( 0.0, 1.0, 0.0 ) : float3( 1.0, 0.0, 0.0 );
\tfloat3 T = normalize( cross( up, dir ) );
\tfloat3 B = cross( dir, T );
\tfloat ign = frac( 52.9829189 * frac( dot( floor( fragCoord ), float2( 0.06711056, 0.00583715 ) ) ) );
\tfloat spin = 6.2831853 * frac( ign + 0.61803399 * float( frame & 1023u ) );
\tfloat sum = 0.0;
\tfor ( int i = 0; i < 8; i++ ) {
\t\tfloat r = sqrt( ( float( i ) + 0.5 ) / 8.0 ) * tanHalfAngle;
\t\tfloat theta = float( i ) * 2.39996323 + spin;
\t\tfloat3 d = normalize( dir + T * ( cos( theta ) * r ) + B * ( sin( theta ) * r ) );
\t\tsum += _rtShadowRay( tlas, instIdx, origin, d, 1e4 );
\t}
\treturn sum * 0.125;
}

float tsl_rtSegmentShadow( uint tlasIdx, uint instIdx, float3 fromPos, float3 toPos ) {
\tfloat3 delta = toPos - fromPos;
\tfloat dist = length( delta );
\tif ( dist <= 0.02 || tlasIdx == 0u ) return 1.0;
\tRaytracingAccelerationStructure tlas = ResourceDescriptorHeap[tlasIdx];
\tfloat3 dir = delta / dist;
\treturn _rtShadowRay( tlas, instIdx, fromPos + dir * 0.005, dir, dist - 0.01 );
}`;

// One shared hit-shading library for rtSpecular, rtGI and the path tracer: scene struct, closest-hit fetch (normal in world space
// through the inverse transpose, so non-uniform scale is right), direct light from the sun and the scene light list.
// ReGIR grid size in cells (x, y, z): fewer cells vertically, where scenes are flat (Boksansky et al. 2021). Here because hit shading's grid reader is in this
// file's HLSL; regir.js (the builder) and raytracing.js (origin, buffer size) import it.
export const REGIR_DIMS = [32, 8, 32];

// The engine's cloud shadow shape (render/fx/cloudShadow.tsl.js cloudFactor) as one shader function under this name: _rtCloud below calls it, includeRTCode
// compiles it into every shader that takes the hit library, in front of it. The same TSL the 'clouds' patch draws on screen, so the two cannot drift apart.
const RT_CLOUD_FN = 'tdRtCloudFactor';
const rtCloudFactor = Fn(([p, drift, dark]) => cloudFactor(p, drift, dark)).setLayout({
  name: RT_CLOUD_FN, type: 'float', inputs: [{ name: 'p', type: 'vec3' }, { name: 'drift', type: 'vec4' }, { name: 'dark', type: 'float' }] });

const HLSL_RT_HIT_SRC = `${dfgTableHlsl()}
struct _RTLight {
\tfloat4 posType;     // xyz point position / direction towards a directional light, w 0 directional 1 point
\tfloat4 colorDist;   // rgb color * intensity, w cutoff distance (0 = none)
	float4 spotDir;     // xyz direction a spot light shines along, w cos(outer angle)
\tfloat4 misc;        // x decay exponent, y cos(inner angle), z shadow radius, w castShadow flag
};

struct _RTScene {
\tuint tlas; uint inst; uint lights; uint lightTotal; uint dirCount; uint exactMax; uint aliasIdx;
\tuint gridIdx; uint gridSlots; uint gridStride; float3 gridOrigin; float gridCell;   // ReGIR grid (_rtGridCandidate); gridSlots 0 = off
\tfloat3 sunDir; float3 sunColor; uint skyIdx; uint skySmp; float3 ambient;
\tuint rcKeys; uint rcVals; uint rcCap; float rcScale; float3 rcCam;   // radiance cache (_rtRadianceCacheFind); rcCap 0 = none
\tfloat4 cloud; float cloudDark;   // the engine's cloud shadow (_rtCloud): drift (phase xy, scale, cover) and darkest; cloudDark 0 = off
};

// Alias table over the light list (lightStore.js buildAliasTable): pick k uniformly, take k if rand < prob else alias; pdf = the chance light k comes out,
// aliasPdf = the chance its alias comes out (a copy, so a draw needs one random read, not a second one at the alias).
struct _RTAlias { float prob; uint alias; float pdf; float aliasPdf; };

// ReGIR grid cells along x, y, z (REGIR_DIMS in this file's JS, the same numbers)
static const uint3 RT_GRID_DIMS = uint3( ${REGIR_DIMS[0]}u, ${REGIR_DIMS[1]}u, ${REGIR_DIMS[2]}u );

struct _RTHit {
	float3 pos; float3 N; float3 V;   // V points from the hit back along the ray
	float3 albedo;                    // diffuse albedo: base color * map * (1 - metalness)
	float3 F0; float rough;           // specular reflectance at normal incidence, perceptual roughness
	float3 emissive; float t;
	bool emitReg;                     // the instance's mesh is in the emitter table (instance flag 32): rtGI counts its light by next-event estimation, not by hit
	bool front;                       // the ray met the triangle's front side (geometric winding, before any flip): probe relocation counts backfaces
	bool cloud;                       // the material draws the engine's cloud shadow (RT_MAT_CLOUDS)
};

_RTScene _rtMakeScene( uint tlas, uint inst, uint lights, uint lightTotal, uint dirCount, uint exactMax, uint aliasIdx,
\tuint gridIdx, uint gridSlots, uint gridStride, float3 gridOrigin, float gridCell, float3 sunDir, float3 sunColor, uint skyIdx, uint skySmp, float3 ambient,
\tuint rcKeys, uint rcVals, uint rcCap, float rcScale, float3 rcCam, float4 cloud, float cloudDark ) {
\t_RTScene s;
\ts.tlas = tlas; s.inst = inst; s.lights = lights; s.lightTotal = lightTotal; s.dirCount = dirCount; s.exactMax = exactMax; s.aliasIdx = aliasIdx;
\ts.gridIdx = gridIdx; s.gridSlots = gridSlots; s.gridStride = gridStride; s.gridOrigin = gridOrigin; s.gridCell = gridCell;
\ts.sunDir = sunDir; s.sunColor = sunColor; s.skyIdx = skyIdx; s.skySmp = skySmp; s.ambient = ambient;
\ts.rcKeys = rcKeys; s.rcVals = rcVals; s.rcCap = rcCap; s.rcScale = rcScale; s.rcCam = rcCam;
\ts.cloud = cloud; s.cloudDark = cloudDark;
\treturn s;
}

// What a ray that escaped sees: the sky cube (sky.js) by direction. Every ray effect and the path tracer come through here, so they all see the same sky.
float3 _rtSky( _RTScene s, float3 dir ) {
	TextureCube<float4> sky = ResourceDescriptorHeap[s.skyIdx];
	SamplerState smp = SamplerDescriptorHeap[s.skySmp];
	return sky.SampleLevel( smp, float3( -dir.x, dir.y, dir.z ), 0.0 ).rgb;   // the cube is drawn by three's CubeCamera: a D3D cube is mirrored in x against it
}

// Closest hit along a ray, the one place that turns a hit into a surface (rtSpecular, rtGI and the path tracer all come through here).
// Reads the same parameters as MeshStandardMaterial: color * map, roughness * roughnessMap.g, metalness * metalnessMap.b, normalMap, emissive * emissiveMap.
// Normal faces the ray. Map mip: the ray cone (Akenine-Moller et al. 2019, "Texture Level of Detail Strategies for Real-Time Ray Tracing"): cone = ( width at origin,
// spread per unit length ), so the footprint at the hit is cone.x + cone.y * t, stretched by 1 / |N.dir| on the surface; (0, 0) reads mip 0.
// The normal-map tangent frame is per triangle from position and uv derivatives, the same frame three's NormalMapNode derives in the raster when a geometry has no tangents.
bool _rtTraceHit( _RTScene s, float3 origin, float3 dir, float tMin, float tMax, float2 cone, out _RTHit h ) {
	h = (_RTHit)0;
	if ( s.tlas == 0u ) return false;   // no ray scene yet (tsl_rtShadow says why)
	RaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
	RayDesc ray;
	ray.Origin = origin;
	ray.Direction = dir;
	ray.TMin = tMin;
	ray.TMax = tMax;
	RayQuery<RAY_FLAG_SKIP_PROCEDURAL_PRIMITIVES> q;
	q.TraceRayInline( tlas, RAY_FLAG_NONE, 0xFF, ray );
	while ( q.Proceed() ) {
		if ( q.CandidateType() == CANDIDATE_NON_OPAQUE_TRIANGLE && _rtAlphaSolid( s.inst, q.CandidateInstanceID(), q.CandidatePrimitiveIndex(), q.CandidateTriangleBarycentrics() ) ) q.CommitNonOpaqueTriangleHit();
	}
	if ( q.CommittedStatus() != COMMITTED_TRIANGLE_HIT ) return false;

	StructuredBuffer<_RTInstance> insts = ResourceDescriptorHeap[s.inst];
	_RTInstance inst = insts[q.CommittedInstanceID()];
	_RTMaterial m = _rtLoadMaterial( inst );
	uint3 idx = _rtLoadIndices( inst.bufs.z, inst.bufs.w, q.CommittedPrimitiveIndex() );
	float2 bary = q.CommittedTriangleBarycentrics();
	float3 w = float3( 1.0 - bary.x - bary.y, bary.x, bary.y );
	float t = q.CommittedRayT();
	float3x3 o2w = (float3x3)q.CommittedObjectToWorld3x4();

	ByteAddressBuffer pb = ResourceDescriptorHeap[NonUniformResourceIndex( inst.bufs.x )];
	float3 p0 = pb.Load<float3>( idx.x * 12u ), p1 = pb.Load<float3>( idx.y * 12u ), p2 = pb.Load<float3>( idx.z * 12u );
	float3 n;
	if ( ( inst.bufs.w & 4u ) != 0u ) {
		ByteAddressBuffer nb = ResourceDescriptorHeap[NonUniformResourceIndex( inst.bufs.y )];
		n = nb.Load<float3>( idx.x * 12u ) * w.x + nb.Load<float3>( idx.y * 12u ) * w.y + nb.Load<float3>( idx.z * 12u ) * w.z;
	} else {
		n = cross( p1 - p0, p2 - p0 );
	}
	// object normal -> world: inverse transpose of the object-to-world 3x3 = row vector times WorldToObject
	n = normalize( mul( n, (float3x3)q.CommittedWorldToObject3x4() ) );

	// footprint in uv units: world footprint / sqrt( world area per unit uv area ) (uv scaled by the map repeat, as sampled)
	float foot = 0.0;
	float width = cone.x + cone.y * t;
	if ( width > 0.0 && ( inst.bufs.w & 8u ) != 0u ) {
		ByteAddressBuffer fuv = ResourceDescriptorHeap[NonUniformResourceIndex( inst.extra.x )];
		float2 f1 = ( fuv.Load<float2>( idx.y * 8u ) - fuv.Load<float2>( idx.x * 8u ) ) * m.uvTransform.xy, f2 = ( fuv.Load<float2>( idx.z * 8u ) - fuv.Load<float2>( idx.x * 8u ) ) * m.uvTransform.xy;
		float uvArea = abs( f1.x * f2.y - f2.x * f1.y );
		float3 gn = cross( mul( o2w, p1 - p0 ), mul( o2w, p2 - p0 ) );
		float worldArea = length( gn );
		float cosT = max( abs( dot( normalize( gn ), dir ) ), 0.1 );
		if ( uvArea > 0.0 && worldArea > 0.0 ) foot = width / cosT * sqrt( uvArea / worldArea );
	}
	_RTSurf sf = _rtSurfaceAt( inst, m, idx, w, foot, RT_SURF_SHADE );
	float3 base = sf.base;
	float3 emissive = sf.emissive;
	float metal = sf.metal;
	float rough = sf.rough;
	if ( ( inst.bufs.w & 8u ) != 0u && ( m.tex1.z & 2u ) != 0u ) {
		float2 uv = _rtHitUV( inst, m, idx, w );
		uint smp = m.tex1.y;
		// tangent frame from the triangle's position and uv derivatives (uv scaled by the map repeat, as sampled)
		ByteAddressBuffer uvb = ResourceDescriptorHeap[NonUniformResourceIndex( inst.extra.x )];
		float2 uv0 = uvb.Load<float2>( idx.x * 8u ), uv1 = uvb.Load<float2>( idx.y * 8u ), uv2 = uvb.Load<float2>( idx.z * 8u );
		float2 d1 = ( uv1 - uv0 ) * m.uvTransform.xy, d2 = ( uv2 - uv0 ) * m.uvTransform.xy;
		float det = d1.x * d2.y - d2.x * d1.y;
		if ( abs( det ) > 1e-12 ) {
			float3 e1 = p1 - p0, e2 = p2 - p0;
			float3 T = mul( o2w, ( e1 * d2.y - e2 * d1.y ) / det );
			float3 B = mul( o2w, ( e2 * d1.x - e1 * d2.x ) / det );
			T = normalize( T - n * dot( n, T ) );
			float3 Bn = cross( n, T );
			if ( dot( Bn, B ) < 0.0 ) Bn = -Bn;
			float3 nm = _rtSampleMap( m.tex0.w, smp, uv, foot ).xyz * 2.0 - 1.0;
			nm.xy *= m.params.yz;
			n = normalize( T * nm.x + Bn * nm.y + n * nm.z );
		}
	}
	// Facing from the geometric normal (object-space winding through the inverse transpose, as three's front side), not the shading normal above:
	// a normal map or smoothed normals can tilt n past the ray on a front face. Not RayQuery's CommittedTriangleFrontFace: the TLAS instances carry no
	// TRIANGLE_FRONT_COUNTERCLOCKWISE flag, so D3D's "front" is three's back side (and a mirrored transform would flip it again).
	h.front = dot( mul( cross( p1 - p0, p2 - p0 ), (float3x3)q.CommittedWorldToObject3x4() ), dir ) < 0.0;
	if ( dot( n, dir ) > 0.0 ) n = -n;

	metal = saturate( metal );
	h.t = t;
	h.pos = origin + dir * t;
	h.N = n;
	h.V = -dir;
	h.albedo = base * ( 1.0 - metal );
	h.F0 = lerp( float3( 0.04, 0.04, 0.04 ), base, metal );
	h.rough = max( saturate( rough ), 0.0525 );
	h.emissive = _rtEmitsFrom( m.tex1.z, h.front ) ? emissive : float3( 0.0, 0.0, 0.0 );
	h.emitReg = ( inst.bufs.w & 32u ) != 0u;
	h.cloud = ( m.tex1.z & RT_MAT_CLOUDS ) != 0u;
	return true;
}

// PCG hash: the one integer hash of the ray effects (rtGI sample rotation, ReSTIR random numbers).
uint _rtPcg( uint v ) {
	uint state = v * 747796405u + 2891336453u;
	uint word = ( ( state >> ( ( state >> 28u ) + 4u ) ) ^ state ) * 277803737u;
	return ( word >> 22u ) ^ word;
}

// three's DFG table ( DFGLUT: 16 x 16, roughness across, N.V down, linear filter, clamp ), emitted below as a constant array: float2( scale on F0, bias ), so the
// specular lobe's directional albedo is F0 * x + F90 * y, the same split-sum terms three's PhysicalLightingModel reads.
float2 _rtDfgAt( float rough, float ndv ) {
	float2 p = clamp( float2( rough, ndv ) * 16.0 - 0.5, 0.0, 15.0 );
	int2 i0 = int2( floor( p ) ), i1 = min( i0 + 1, 15 );
	float2 f = p - float2( i0 );
	float2 a = lerp( _rtDfg[i0.y * 16 + i0.x], _rtDfg[i0.y * 16 + i1.x], f.x ), b = lerp( _rtDfg[i1.y * 16 + i0.x], _rtDfg[i1.y * 16 + i1.x], f.x );
	return lerp( a, b, f.y );
}

// Directional albedo of a white-furnace GGX lobe ( F0 = F90 = 1 ), the Ess of three's multiple-scattering compensation.
float _rtSpecEss( float rough, float ndv ) { float2 d = _rtDfgAt( rough, ndv ); return saturate( d.x + d.y ); }

// Share of the light left to the diffuse layer under a dielectric specular layer: 1 - the layer's directional albedo at the view angle (single + multiple scattering,
// three's computeMultiscattering with F0 0.04, F90 1). Why the view angle and not F( V.H ) per light: albedo scaling is what Blender Cycles' Principled BSDF does
// (closure_layering_weight: the base is weighted by 1 - the specular closure's albedo estimate at the incoming view direction), and it is what keeps a white
// rough dielectric at albedo 1 in a white furnace (specular E + diffuse 1 - E); glTF's fresnel_mix ( 1 - F( V.H ) ) loses 5-12 % of the light on a rough
// surface (measured: box room 0.88-0.99 of Cycles). three already scales its indirect diffuse this way; the realtime direct lights use the same weight
// (raytracing.js NativePhysicalLightingModel.direct), so the reference, the ray hits and the raster surface share one energy split.
// f0: the dielectric layer's F0 (0.04 for every surface _rtTraceHit reads; 0 under the path tracer's diffuse-only hook, which then has no layer at all).
float _rtDiffuseWeight( float rough, float ndv, float f0 ) {
	if ( f0 <= 0.0 ) return 1.0;
	float2 d = _rtDfgAt( rough, ndv );
	float fssEss = f0 * d.x + d.y, ems = 1.0 - d.x - d.y;
	float favg = f0 + ( 1.0 - f0 ) * 0.047619;   // hemispherical mean of Schlick's Fresnel, F0 + ( 1 - F0 ) / 21
	return 1.0 - fssEss - fssEss * favg / ( 1.0 - ems * favg ) * ems;
}

// BRDF times cos: Lambert scaled by the diffuse weight above and GGX ( Smith-correlated visibility, Schlick Fresnel ) times the multiple-scattering
// compensation ( 1 + F0 * ( 1 / Ess - 1 ) ) of three's PhysicalLightingModel.direct, so a rough dielectric reflects its albedo plus the specular share, no more.
float3 _rtBrdfCos( _RTHit h, float3 L ) {
	float ndl = saturate( dot( h.N, L ) );
	float3 H = normalize( L + h.V );
	float ndv = max( dot( h.N, h.V ), 1e-4 ), ndh = saturate( dot( h.N, H ) ), vdh = saturate( dot( h.V, H ) );
	float a2 = pow( h.rough, 4.0 );
	float gv = ndl * sqrt( a2 + ( 1.0 - a2 ) * ndv * ndv );
	float gl = ndv * sqrt( a2 + ( 1.0 - a2 ) * ndl * ndl );
	float vis = 0.5 / max( gv + gl, 1e-5 );
	float dn = ndh * ndh * ( a2 - 1.0 ) + 1.0;
	float D = a2 / ( 3.14159265 * dn * dn );
	// no specular layer at all when F0 is 0 (the diffuse-only hook; a black metal has no diffuse to weigh either)
	bool layer = any( h.F0 > 0.0 );
	float3 F = layer ? h.F0 + ( 1.0 - h.F0 ) * pow( 1.0 - vdh, 5.0 ) : float3( 0.0, 0.0, 0.0 );
	return ( h.albedo * ( 0.31830989 * _rtDiffuseWeight( h.rough, ndv, layer ? 0.04 : 0.0 ) ) + F * ( vis * D ) * ( 1.0 + h.F0 * ( 1.0 / max( _rtSpecEss( h.rough, ndv ), 1e-3 ) - 1.0 ) ) ) * ndl;
}

// Directional albedo of _rtBrdfCos at the hit's view direction: what the surface reflects towards V of light arriving evenly from the whole hemisphere
// (its integral over L: the diffuse share albedo * _rtDiffuseWeight plus the specular lobe's split-sum albedo F0 * A + B with the same multiple-scattering
// compensation). The radiance cache stores irradiance, which carries no direction; this turns it into the light the surface sends back towards one viewer
// (_rcOutgoing), so a glossy floor sends the light of its own view angle, not the angle the cache's update paths happened to see it from.
float3 _rtAlbedoV( _RTHit h ) {
	float ndv = max( dot( h.N, h.V ), 1e-4 );
	if ( ! any( h.F0 > 0.0 ) ) return h.albedo;
	float2 d = _rtDfgAt( h.rough, ndv );
	return h.albedo * _rtDiffuseWeight( h.rough, ndv, 0.04 ) + ( h.F0 * d.x + d.y ) * ( 1.0 + h.F0 * ( 1.0 / max( _rtSpecEss( h.rough, ndv ), 1e-3 ) - 1.0 ) );
}

// Random numbers and direction sampling shared by rtGI, ReSTIR and the reference path tracer (pathtrace.js).
float _rtRand( inout uint s ) { s = _rtPcg( s ); return float( s >> 8u ) * ( 1.0 / 16777216.0 ); }

// Orthonormal basis around a unit normal (Duff et al.).
void _rtBasis( float3 N, out float3 T, out float3 B ) {
\tfloat sgn = N.z >= 0.0 ? 1.0 : -1.0;
\tfloat a = -1.0 / ( sgn + N.z );
\tfloat b = N.x * N.y * a;
\tT = float3( 1.0 + sgn * N.x * N.x * a, sgn * b, -sgn * N.x );
\tB = float3( b, sgn + N.y * N.y * a, -N.y );
}

float3 _rtCosineDir( float3 N, float2 u ) {
\tfloat r = sqrt( u.x );
\tfloat phi = 6.28318531 * u.y;
\tfloat3 local = float3( r * cos( phi ), r * sin( phi ), sqrt( max( 0.0, 1.0 - u.x ) ) );
\tfloat3 T, B;
\t_rtBasis( N, T, B );
\treturn normalize( T * local.x + B * local.y + N * local.z );
}

// Sampling the BRDF of _rtBrdfCos: a mixture of the cosine lobe (Lambert) and GGX visible-normal sampling (Heitz 2018, isotropic), chosen by
// the share of Fresnel reflectance in diffuse + specular. _rtBsdfPdf is the density (per solid angle) of exactly what _rtBsdfSample draws,
// so brdfCos / pdf is the unbiased path weight.
float _rtLum( float3 c ) { return dot( c, float3( 0.2126, 0.7152, 0.0722 ) ); }

float _rtSpecProb( _RTHit h ) {
\tfloat ndv = max( dot( h.N, h.V ), 1e-4 );
\tfloat ls = _rtLum( h.F0 + ( 1.0 - h.F0 ) * pow( 1.0 - ndv, 5.0 ) ), ld = _rtLum( h.albedo );
\treturn ls / max( ls + ld, 1e-4 );
}

float _rtSpecPdf( _RTHit h, float3 L ) {
\tfloat3 H = normalize( L + h.V );
\tfloat ndv = max( dot( h.N, h.V ), 1e-4 ), ndh = saturate( dot( h.N, H ) );
\tfloat a2 = pow( h.rough, 4.0 );
\tfloat dn = ndh * ndh * ( a2 - 1.0 ) + 1.0;
\tfloat D = a2 / ( 3.14159265 * dn * dn );
\tfloat G1 = 2.0 * ndv / ( ndv + sqrt( a2 + ( 1.0 - a2 ) * ndv * ndv ) );
\treturn G1 * D / ( 4.0 * ndv );   // D_visible( H ) / ( 4 V.H )
}

float _rtBsdfPdf( _RTHit h, float3 L ) {
\treturn lerp( saturate( dot( h.N, L ) ) * 0.31830989, _rtSpecPdf( h, L ), _rtSpecProb( h ) );
}

// Half vector drawn from the GGX distribution of visible normals (Heitz 2018, isotropic) around N for the view V, u in [0, 1)^2:
// reflect( -V, H ) is distributed as D_visible( H ) / ( 4 V.H ) (_rtSpecPdf). Shared by the BSDF sample below and the ray path's specular ray (tsl_rtSpecular).
float3 _rtGgxVndf( float3 N, float3 V, float rough, float2 u ) {
	float alpha = rough * rough;
	float3 T, B;
	_rtBasis( N, T, B );
	float3 Ve = float3( dot( V, T ), dot( V, B ), dot( V, N ) );
	float3 Vh = normalize( float3( alpha * Ve.x, alpha * Ve.y, Ve.z ) );
	float lensq = Vh.x * Vh.x + Vh.y * Vh.y;
	float3 T1 = lensq > 0.0 ? float3( -Vh.y, Vh.x, 0.0 ) * rsqrt( lensq ) : float3( 1.0, 0.0, 0.0 );
	float3 T2 = cross( Vh, T1 );
	float rr = sqrt( u.x ), phi = 6.28318531 * u.y;
	float t1 = rr * cos( phi ), t2 = rr * sin( phi );
	float k = 0.5 * ( 1.0 + Vh.z );
	t2 = ( 1.0 - k ) * sqrt( max( 0.0, 1.0 - t1 * t1 ) ) + k * t2;
	float3 Nh = t1 * T1 + t2 * T2 + sqrt( max( 0.0, 1.0 - t1 * t1 - t2 * t2 ) ) * Vh;
	float3 Ne = normalize( float3( alpha * Nh.x, alpha * Nh.y, max( 0.0, Nh.z ) ) );
	return normalize( T * Ne.x + B * Ne.y + N * Ne.z );
}

// u.x picks the lobe, u.yz the direction. False when the direction ends below the surface (the sample is lost).
bool _rtBsdfSample( _RTHit h, float3 u, out float3 L ) {
	if ( u.x >= _rtSpecProb( h ) ) { L = _rtCosineDir( h.N, u.yz ); return true; }
	L = reflect( -h.V, _rtGgxVndf( h.N, h.V, h.rough, u.yz ) );
	return dot( L, h.N ) > 0.0;
}

// A light seen from a point: unit direction towards it, distance, and how much of its colour arrives (distance falloff, cutoff, spot cone; directional lights: 1).
// The one place the light-list attenuation lives: hit shading below and ReSTIR (restir.js) both call it.
float _rtLightIn( _RTLight l, float3 pos, out float3 toL, out float dist ) {
	toL = l.posType.xyz;
	dist = 1e4;
	float atten = 1.0;
	if ( l.posType.w > 0.5 ) {
		float3 d = l.posType.xyz - pos;
		dist = max( length( d ), 1e-3 );
		toL = d / dist;
		atten = 1.0 / max( pow( dist, l.misc.x ), 0.01 );
		if ( l.posType.w > 1.5 ) atten *= smoothstep( l.spotDir.w, max( l.misc.y, l.spotDir.w + 1e-4 ), dot( -toL, l.spotDir.xyz ) );
		if ( l.colorDist.w > 0.0 ) atten *= pow( saturate( 1.0 - pow( dist / l.colorDist.w, 4.0 ) ), 2.0 );
	}
	return atten;
}

// Unshadowed radiance one light adds at a surface: colour * attenuation * BRDF * cos (0 when it is behind the surface or out of reach).
// Its luminance is the RIS target function wherever lights are resampled (hit shading below, ReSTIR in restir.js): visibility is left out, the ray goes to the winner only.
float3 _rtLightUnshadowed( _RTLight l, _RTHit h, out float3 toL, out float dist ) {
	float atten = _rtLightIn( l, h.pos, toL, dist );
	if ( atten <= 0.0 || dot( h.N, toL ) <= 0.0 ) return float3( 0.0, 0.0, 0.0 );
	return l.colorDist.rgb * _rtBrdfCos( h, toL ) * atten;
}

// One light drawn from the alias table (lightStore.js buildAliasTable) with two uniform numbers: u.x picks a cell, u.y accepts it or takes its alias.
// The table's cells [base, base + count) are drawn from (the whole light table is base 0, count lightTotal); the entries hold global indices. Returns the light index; pdf = its chance to come out (0 for directional lights, which the table gives weight 0). The one alias reader: hit shading,
// ReSTIR's initial candidates and the path tracer's next-event estimation all call it.
uint _rtPickAlias( uint aliasIdx, uint base, uint count, float2 u, out float pdf ) {
	StructuredBuffer<_RTAlias> alias = ResourceDescriptorHeap[aliasIdx];
	uint k = base + min( uint( u.x * float( count ) ), count - 1u );
	_RTAlias a = alias[k];
	bool keep = u.y < a.prob;
	pdf = keep ? a.pdf : a.aliasPdf;
	uint y = keep ? k : a.alias;
	return y;
}

// Next-event estimation of the glowing meshes in the emitter table (emitters.js): one point on one of them, drawn by power (mesh) then by object-space area
// (triangle), one shadow ray to it. Returns the irradiance at O (area measure Le * cos * cos / d^2 / pdf_A) and the unit direction wi to the point (0 when
// nothing was drawn or it is hidden). Whoever uses it counts each glowing mesh once: the rays it covers add no emission where they hit a table mesh
// (_RTHit.emitReg). The one emitter sampler: rtGI's first hop (wheels/rtGI.js) and the radiance cache's update paths (radianceCache.js) both call it.
// tMax: the reach, the length of the caller's own rays (rtGI's cosine ray 100 m, the cache's update paths 1e4 m). It has to be the same: the caller's
// rays drop the emission of every table mesh they hit at any distance, so a shorter reach here would lose the emitters in between.
// seed: the caller's own hash stream (six numbers are drawn from it).
struct _RTEmit { uint recs; uint meshAlias; uint meshTotal; uint triAlias; uint xf; bool on; };   // on: emitNee is set and the table has power
_RTEmit _rtMakeEmit( uint recs, uint meshAlias, uint meshTotal, uint triAlias, uint xf, float power, float nee ) {
	_RTEmit e;
	e.recs = recs; e.meshAlias = meshAlias; e.meshTotal = meshTotal; e.triAlias = triAlias; e.xf = xf; e.on = nee > 0.5 && power > 0.0;
	return e;
}
struct _RTXf { float4 r0; float4 r1; float4 r2; };   // one emitter transform slot: the mesh's world matrix, 3x4 row-major (emitters.js XF_STRIDE 48)
float3 _rtXfPoint( _RTXf x, float3 p ) { return float3( dot( x.r0.xyz, p ) + x.r0.w, dot( x.r1.xyz, p ) + x.r1.w, dot( x.r2.xyz, p ) + x.r2.w ); }

float3 _rtEmitNee( _RTScene s, _RTEmit e, float3 O, float3 N, float tMax, inout uint seed, out float3 wi ) {
	float u1 = _rtRand( seed ), u2 = _rtRand( seed ), u3 = _rtRand( seed ), u4 = _rtRand( seed ), u5 = _rtRand( seed ), u6 = _rtRand( seed );
	float3 none = float3( 0.0, 0.0, 0.0 );
	wi = none;
	float pdfM, pdfT;
	uint m = _rtPickAlias( e.meshAlias, 0u, e.meshTotal, float2( u1, u2 ), pdfM );
	StructuredBuffer<_RTLight> recs = ResourceDescriptorHeap[e.recs];
	_RTLight rec = recs[m];   // packEmitterMesh: float4 0 = instance, first triangle cell, triangle count; float4 1 x = transform slot (all stored as floats)
	StructuredBuffer<_RTInstance> insts = ResourceDescriptorHeap[s.inst];
	_RTInstance inst = insts[uint( rec.posType.x + 0.5 )];
	uint triBase = uint( rec.posType.y + 0.5 );
	uint g = _rtPickAlias( e.triAlias, triBase, uint( rec.posType.z + 0.5 ), float2( u3, u4 ), pdfT );
	uint3 idx = _rtLoadIndices( inst.bufs.z, inst.bufs.w, g - triBase );
	StructuredBuffer<_RTXf> xfs = ResourceDescriptorHeap[e.xf];
	_RTXf xf = xfs[uint( rec.colorDist.x + 0.5 )];
	ByteAddressBuffer pb = ResourceDescriptorHeap[NonUniformResourceIndex( inst.bufs.x )];
	float3 v0 = _rtXfPoint( xf, pb.Load<float3>( idx.x * 12u ) );
	float3 e1 = _rtXfPoint( xf, pb.Load<float3>( idx.y * 12u ) ) - v0, e2 = _rtXfPoint( xf, pb.Load<float3>( idx.z * 12u ) ) - v0;
	float3 cr = cross( e1, e2 );
	float area = 0.5 * length( cr );
	float pdfA = pdfM * pdfT / area;
	if ( area <= 0.0 || pdfA <= 0.0 ) return none;
	float3 ny = cr / ( 2.0 * area );
	float su = sqrt( u5 ), b1 = 1.0 - su, b2 = u6 * su;
	float3 toX = v0 + b1 * e1 + b2 * e2 - O;
	float d = length( toX );
	float3 dir = toX / d;
	float cosR = dot( N, dir );
	if ( d >= tMax || cosR <= 0.0 ) return none;
	_RTMaterial mat = _rtLoadMaterial( inst );
	// the side of the triangle O sees, by the hits' rule (_rtEmitsFrom): the world cross of transformed vertices is det(M) times the inverse-transpose normal
	// _rtTraceHit faces by, so a mirrored transform (det < 0) flips it back
	if ( ! _rtEmitsFrom( mat.tex1.z, dot( cr, dir ) * dot( xf.r0.xyz, cross( xf.r1.xyz, xf.r2.xyz ) ) < 0.0 ) ) return none;
	_RTSurf sf = _rtSurfaceAt( inst, mat, idx, float3( 1.0 - b1 - b2, b1, b2 ), 0.0, RT_SURF_EMISSIVE | RT_SURF_ALPHA );
	if ( sf.alpha < mat.baseColor.w || _rtLum( sf.emissive ) <= 0.0 ) return none;   // a cut-out point of an alpha-test emitter emits nothing
	float3 E = sf.emissive * ( cosR * abs( dot( ny, dir ) ) / ( d * d * pdfA ) );
	RaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
	wi = dir;
	return E * _rtShadowRay( tlas, s.inst, O, dir, d - 0.02 );
}

// One light candidate for a surface point P, from the ReGIR grid when it is on (regir.js builds it), else from the alias table. Returns the light index;
// invPdf = the weight RIS multiplies the candidate's target by (w = phat * invPdf): 1 / pdf for an alias draw, the slot's stored W for a grid draw. W is an
// unbiased estimate of 1 / pdf (each slot is a RIS reservoir over alias draws, regir.js), so mixing it into RIS is GRIS, as RTXDI uses ReGIR samples.
// invPdf 0 = no candidate (an empty slot, or a light the alias table gives weight 0): the caller skips it but still counts it in M.
// The query point is jittered by up to half a cell on each axis (random trilinear lookup, no hard cell edges in the picture); a jittered point outside the
// grid draws from the alias table instead. The grid cell's target function is built so that every light that can reach P (_rtLightIn > 0) has weight > 0
// in whichever cell the jitter lands in (regir.js _rgCellTarget), so the grid never drops a light the pixel could see.
// Random numbers: the alias path draws exactly two, as before the grid existed, so a scene with the grid off shades the same as without it.
uint _rtGridCandidate( _RTScene s, float3 P, inout uint seed, out float invPdf ) {
	invPdf = 0.0;
	if ( s.gridSlots != 0u ) {
		float3 j = float3( _rtRand( seed ), _rtRand( seed ), _rtRand( seed ) ) * 2.0 - 1.0;
		float3 g = floor( ( P + j * ( 0.5 * s.gridCell ) - s.gridOrigin ) / s.gridCell );
		if ( all( g >= 0.0 ) && all( g < float3( RT_GRID_DIMS ) ) ) {
			uint3 c = uint3( g );
			uint cell = ( c.z * RT_GRID_DIMS.y + c.y ) * RT_GRID_DIMS.x + c.x;
			uint k = min( uint( _rtRand( seed ) * float( s.gridSlots ) ), s.gridSlots - 1u );
			StructuredBuffer<uint2> slots = ResourceDescriptorHeap[s.gridIdx];
			uint2 v = slots[cell * s.gridStride + k];
			if ( v.x == 0u ) return 0u;
			invPdf = asfloat( v.y );
			return v.x - 1u;
		}
	}
	float u0 = _rtRand( seed );
	float u1 = _rtRand( seed );
	float pdf;
	uint y = _rtPickAlias( s.aliasIdx, 0u, s.lightTotal, float2( u0, u1 ), pdf );
	invPdf = pdf > 0.0 ? 1.0 / pdf : 0.0;
	return y;
}

// The engine's cloud shadow on a hit's directional light (the sun and the list's directional records), as the 'clouds' patch puts it on the same
// material's pixels on screen (engine render/effects.js): 1 off a cloud, on a material without the patch, or with cloud shadows off (uCloudShadow 0).
// ${RT_CLOUD_FN} is the engine's own cloudFactor (render/fx/cloudShadow.tsl.js) compiled into the same shader (includeRTCode), so the cloud's shape has one definition.
float _rtCloud( _RTScene s, _RTHit h ) {
	if ( ! h.cloud || s.cloudDark <= 0.0 ) return 1.0;
	return ${RT_CLOUD_FN}( h.pos, s.cloud, s.cloudDark );
}

// Candidates per hit when hit shading resamples the local lights (RIS keeps one and traces one shadow ray to it).
static const uint RT_HIT_CANDIDATES = 4u;

// Outgoing radiance of a hit from the sun and the scene light list (BRDF * irradiance, shadow rays).
// The list keeps its directional lights in front ([0, dirCount), lightStore.js _fixDirFront): they are added one by one, like the sun. The local lights after them
// are added one by one too while there are at most exactMax; past that, RIS over RT_HIT_CANDIDATES draws (_rtGridCandidate: the ReGIR grid or the alias table;
// target: unshadowed luminance) keeps one,
// and its radiance * W goes through one shadow ray: an unbiased estimate of the full sum at a fixed cost per hit, whatever the light count.
// seed: the caller's random stream (only the RIS branch draws from it, so a scene with few lights shades exactly as without it).
float3 _rtDirectRadiance( _RTScene s, _RTHit h, inout uint seed ) {
	RaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
	float3 o = h.pos + h.N * 0.01;
	float3 E = float3( 0.0, 0.0, 0.0 );
	float cloud = _rtCloud( s, h );
	float ndl = dot( h.N, s.sunDir );
	if ( ndl > 0.0 ) E += s.sunColor * _rtBrdfCos( h, s.sunDir ) * ( cloud * _rtShadowRay( tlas, s.inst, o, s.sunDir, 1e4 ) );
	if ( s.lightTotal == 0u ) return E;
	StructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
	uint exactEnd = s.lightTotal - s.dirCount <= s.exactMax ? s.lightTotal : s.dirCount;
	for ( uint i = 0u; i < exactEnd; i++ ) {
		_RTLight l = lights[i];
		float3 toL; float dist;
		float atten = _rtLightIn( l, h.pos, toL, dist );
		if ( i < s.dirCount ) atten *= cloud;   // the list's directional lights come first ([0, dirCount)); the 'clouds' patch shades every directional light
		if ( dot( h.N, toL ) > 0.0 && atten > 0.0 ) E += l.colorDist.rgb * _rtBrdfCos( h, toL ) * ( atten * _rtShadowRay( tlas, s.inst, o, toL, dist - 0.02 ) );
	}
	if ( exactEnd == s.lightTotal ) return E;
	float wsum = 0.0, phatSel = 0.0;
	uint ySel = 0u;
	for ( uint c = 0u; c < RT_HIT_CANDIDATES; c++ ) {
		float invPdf;
		uint y = _rtGridCandidate( s, h.pos, seed, invPdf );
		float u2 = _rtRand( seed );
		if ( invPdf <= 0.0 ) continue;
		float3 toL; float dist;
		float phat = _rtLum( _rtLightUnshadowed( lights[y], h, toL, dist ) );
		float w = phat * invPdf;
		wsum += w;
		if ( w > 0.0 && u2 * wsum < w ) { ySel = y + 1u; phatSel = phat; }
	}
	if ( ySel == 0u ) return E;
	float3 toL; float dist;
	float3 c = _rtLightUnshadowed( lights[ySel - 1u], h, toL, dist );
	float W = wsum / ( float( RT_HIT_CANDIDATES ) * phatSel );
	return E + c * ( W * _rtShadowRay( tlas, s.inst, o, toL, dist - 0.02 ) );
}

// Outgoing radiance of a hit: emissive + direct lights + the indirect light it sends back (under per-pixel GI the caller's: the radiance cache or one more
// bounce, else 0) + the ambient fill. The radiance cache (below) is the one source of the light past the bounces a caller traces itself (_rtIrradiance's last
// hit, a reflected hit's _rtSpecularIndirect).
// seed: the caller's random stream for the light pick (see _rtDirectRadiance).
float3 _rtShade( _RTScene s, _RTHit h, float3 indirect, inout uint seed ) {
	return h.emissive + _rtDirectRadiance( s, h, seed ) + indirect + ( h.albedo + h.F0 ) * s.ambient;
}

// Surface-hashed radiance cache, the lookup half (the update and resolve passes are in radianceCache.js). Follows NVIDIA SHaRC (RTXGI SDK, "Spatially Hashed
// Radiance Cache", github.com/NVIDIA-RTX/SHARC, HashGridCommon.h): a hash-grid cell = the hit position quantised to a voxel whose size grows with the distance to the
// camera (level = log2 distance clamped to [1, 31], voxel = 2^level / rcScale: SHaRC's logarithm base 2, level bias 0), plus one sign bit per normal axis, so the
// two sides of a wall are two cells and nothing leaks through. The 64-bit key (17 bits per axis, level, normal bits: SHaRC's layout) picks the first slot with SHaRC's
// hash (Jenkins32 of both halves, xor) and is probed linearly over RC_BUCKET slots. The table stores a 32-bit check value of the key (never 0; 0 = empty slot):
// SHaRC compares the whole 64-bit key with a 64-bit compare-exchange, a 32-bit check needs only 32-bit atomics (AMD GI-1.0, Boisse 2023, checks its hash cells the
// same way); a false match needs the same bucket and a 1 in 2^32 coincidence.
static const uint RC_BUCKET = 16u;

uint _rcJenkins( uint a ) {
	a = ( a + 0x7ed55d16u ) + ( a << 12u );
	a = ( a ^ 0xc761c23cu ) ^ ( a >> 19u );
	a = ( a + 0x165667b1u ) + ( a << 5u );
	a = ( a + 0xd3a2646cu ) ^ ( a << 9u );
	a = ( a + 0xfd7046c5u ) + ( a << 3u );
	a = ( a ^ 0xb55a4f09u ) ^ ( a >> 16u );
	return a;
}

// The grid level of a point (log2 of its camera distance) and the edge of its voxel.
uint _rcLevel( _RTScene s, float3 P ) { float3 d = P - s.rcCam; return uint( clamp( 0.5 * log2( max( dot( d, d ), 1e-10 ) ), 1.0, 31.0 ) ); }
float _rcVoxel( _RTScene s, uint level ) { return exp2( float( level ) ) / s.rcScale; }

// First slot of the cell's bucket and its check value; false when there is no cache.
bool _rcCell( _RTScene s, float3 P, float3 N, out uint base, out uint check ) {
	base = 0u; check = 0u;
	if ( s.rcCap <= RC_BUCKET ) return false;
	uint level = _rcLevel( s, P );
	float voxel = _rcVoxel( s, level );
	int3 g = int3( floor( ( P + 1e-4 ) / voxel ) );
	uint nb = ( N.x + 1e-3 < 0.0 ? 1u : 0u ) | ( N.y + 1e-3 < 0.0 ? 2u : 0u ) | ( N.z + 1e-3 < 0.0 ? 4u : 0u );
	uint3 q = uint3( g ) & 0x1FFFFu;
	uint lo = q.x | ( q.y << 17u );
	uint hi = ( q.y >> 15u ) | ( q.z << 2u ) | ( level << 19u ) | ( nb << 28u );
	base = ( _rcJenkins( lo ) ^ _rcJenkins( hi ) ) % ( s.rcCap - RC_BUCKET + 1u );
	check = max( _rtPcg( lo ^ _rtPcg( hi + 0x632BE5ABu ) ), 1u );
	return true;
}

// The indirect light a hit sends back towards its viewer (h.V) from a cell's irradiance E: E / PI is the radiance of light arriving evenly, reflected by the
// surface's directional albedo at that view angle (_rtAlbedoV). The readers below and the cache's own update paths (where a path ends in the cache) both use it.
float3 _rcOutgoing( _RTHit h, float3 E ) { return _rtAlbedoV( h ) * ( E * 0.31830989 ); }

// The light a ray hit sends back towards its viewer from beyond the bounces its caller traced. A resolved entry is a uint4: xyz = the cell's mean indirect
// irradiance (asfloat: cosine-weighted light arriving from the rest of the scene), w = samples (16 bits) | frames accumulated (8) | frames without a new sample (8).
// The hit's own emission and direct light are left out, every reader shades those exactly itself (_rtShade). SHaRC stores the whole outgoing radiance because its
// query ends the path there; here the direct light at the read point stays per-pixel, only the multi-bounce tail comes from the cell average.
// Why irradiance and not the outgoing radiance: a cell is shared by every viewer of the surface, but a glossy surface sends different light to different viewers.
// Stored as outgoing radiance, a glossy floor kept what the update paths (mostly from the camera, at grazing angles where Fresnel is strongest) saw it reflect of
// the bright windows, and every GI ray from the ceiling read that sheen back (villa interiors 13-19 % over the path tracer, all-diffuse "clay" materials 0-3 %).
// Irradiance carries no view direction: _rcOutgoing turns it into the light reflected towards this reader's own view angle.
// False (and L = 0) when the cell holds no sample yet: a caller that can afford it traces on instead (rtGI, as SHaRC's path tracer does on a miss).
bool _rtRadianceCacheFind( _RTScene s, _RTHit h, out float3 L ) {
	L = float3( 0.0, 0.0, 0.0 );
	uint base, check;
	if ( ! _rcCell( s, h.pos, h.N, base, check ) ) return false;
	StructuredBuffer<uint> keys = ResourceDescriptorHeap[s.rcKeys];
	for ( uint i = 0u; i < RC_BUCKET; i++ ) {
		if ( keys[base + i] != check ) continue;
		StructuredBuffer<uint4> vals = ResourceDescriptorHeap[s.rcVals];
		uint4 v = vals[base + i];
		if ( ( v.w & 0xFFFFu ) == 0u ) return false;
		L = _rcOutgoing( h, asfloat( v.xyz ) );
		return true;
	}
	return false;
}

// Sample sequence of _rtIrradiance: per pixel, a Cranley-Patterson rotation (integer hash of pixel, bounce and stream) of the R3 low-discrepancy sequence
// indexed by frame (x picks the BSDF lobe after the first bounce, yz the direction). Fully deterministic, no random source. stream: which of a pixel's
// irradiance estimates draws (0 its own surface's, rtGI; 1 its reflected hit's, tsl_rtSpecular), so the two do not share directions.
float3 _rtSample3( uint2 pix, uint frame, uint bounce, uint stream ) {
	uint h = _rtPcg( pix.x + _rtPcg( pix.y + _rtPcg( bounce + 1u + stream * 0x100u ) ) );
	float3 offset = float3( float( h & 0x7FFu ), float( ( h >> 11u ) & 0x7FFu ), float( h >> 22u ) ) * float3( 1.0 / 2048.0, 1.0 / 2048.0, 1.0 / 1024.0 );
	float n = float( ( frame * 2u + bounce ) % 4096u + 1u );
	return frac( frac( float3( 0.8191725134, 0.6710436067, 0.5497004779 ) * n ) + offset );
}

// The reach of every GI ray, NEE's included (_rtEmitNee's tMax: its emitters and the hits that skip them cover the same distances)
static const float RT_GI_REACH = 100.0;

// Irradiance (PI * mean incoming radiance) at a surface point, the ray path's one estimate of it (rtGI per pixel, tsl_rtSpecular at a reflected hit):
// a cosine ray off the surface, then up to 'bounces' - 1 more bounces drawn from each hit's full BSDF (_rtBsdfSample: diffuse + GGX specular,
// throughput *= brdf * cos / pdf, as the reference path tracer), the radiance cache at the last hit (_rtRadianceCacheFind; one bounce more where it has nothing).
// Following the specular lobe is what lets a metal pass light on: its diffuse albedo is 0, so a diffuse-only throughput ended every path that met one.
float3 _rtIrradiance( _RTScene scene, float3 pos, float3 N, uint2 pix, uint frame, uint bounces, uint stream, _RTEmit emit ) {
	// Mirror createRTGI's range on the GPU. A bad uniform must never set the
	// ray loop's trip count beyond two bounces plus the cache-miss fallback.
	bounces = clamp( bounces, 1u, 2u );
	float3 L = float3( 0.0, 0.0, 0.0 );
	float3 throughput = float3( 1.0, 1.0, 1.0 );
	float3 origin = pos + N * 0.01;
	float3 dir = _rtCosineDir( N, _rtSample3( pix, frame, 0u, stream ).yz );
	// emitters in the table: lit by one shadow ray each pixel (_rtEmitNee, its own hash stream: the R3 directions of a scene without emitters stay as they were);
	// the cosine ray's first hit on one of them then adds no emission
	bool nee = emit.on;
	float3 Enee = float3( 0.0, 0.0, 0.0 );
	if ( nee ) { uint neeSeed = _rtPcg( pix.x + _rtPcg( pix.y + _rtPcg( frame * 4u + 0x68E31DA4u + stream ) ) ); float3 wi; Enee = _rtEmitNee( scene, emit, origin, N, RT_GI_REACH, neeSeed, wi ); }
	// the hits' light picks (_rtShade, many-light scenes only) draw from a hash stream of their own, apart from the R3 directions above
	uint seed = _rtPcg( pix.x + _rtPcg( pix.y + _rtPcg( frame * 4u + 0x9E3779B9u + stream ) ) );
	// the last bounce's hit takes the light behind it from the radiance cache; where its cell has no sample yet the path goes one bounce further
	// (the extra hit gets its direct light and the sky, nothing after it), so a cache that has not reached a surface yet costs a ray there, not its light
	for ( uint b = 0u; b <= bounces; b++ ) {
		_RTHit h;
		if ( ! _rtTraceHit( scene, origin, dir, 0.001, RT_GI_REACH, float2( 0.0, 0.5 ), h ) ) { L += throughput * _rtSky( scene, dir ); break; }
		if ( b == 0u && nee && h.emitReg ) h.emissive = float3( 0.0, 0.0, 0.0 );
		float3 cached = float3( 0.0, 0.0, 0.0 );
		bool onward = b + 1u < bounces || ( b + 1u == bounces && ! _rtRadianceCacheFind( scene, h, cached ) );
		L += throughput * _rtShade( scene, h, cached, seed );
		if ( ! onward ) break;
		float3 next;
		if ( ! _rtBsdfSample( h, _rtSample3( pix, frame, b + 1u, stream ), next ) ) break;
		float pdf = _rtBsdfPdf( h, next );
		if ( pdf <= 0.0 ) break;
		throughput *= _rtBrdfCos( h, next ) / pdf;
		origin = h.pos + h.N * 0.01;
		dir = next;
	}
	return L * 3.14159265 + Enee;
}`;

const HLSL_RT_SPECULAR_SRC = `// Random stream for the specular ray: pixel and frame (its two direction numbers and its hit's light pick; nothing else in the pixel draws from it).
uint _rtSpecularSeed( float2 fragCoord, uint frame ) { uint2 p = uint2( fragCoord ); return _rtPcg( p.x + _rtPcg( p.y + _rtPcg( frame * 2u + 0x2545F491u ) ) ); }

// The indirect specular of the ray path, every roughness: one ray per pixel per frame drawn from the GGX visible normals (_rtGgxVndf), its hit shaded like every
// ray hit (_rtShade: direct lights and the radiance cache behind it), the sky where it escapes. What it returns is the "radiance" of three's split-sum indirect
// specular (PhysicalLightingModel.indirectSpecular multiplies it by F0 * A + F90 * B from the DFG table): the sample's radiance times its single-scattering weight
// F( V.H ) G2 / G1 (brdf * cos / pdf of the visible-normal sample) over the expectation of that weight, F0 * A + F90 * B. So radiance * ( F0 * A + F90 * B ) is
// an unbiased estimate of the reflected light (the integral of L f cos), at a smooth mirror (H = N) exactly the mirror ray, and on a rough floor seen at a grazing angle it is
// the bright window or sky its lobe really points at (the cosine-weighted mean E / PI that stood here before was 5-20 % low there; villa floors 0.83-0.87 of
// the path tracer). The multiple-scattering part stays three's (Fms * Ems times the irradiance).
// The hit's indirect light (giBounce: under per-pixel GI): the radiance cache's cell where the lobe's footprint at the hit (distance * GGX alpha, the lobe's
// spread) covers more than a voxel, so neighbouring pixels land in different cells and the cells' Monte Carlo noise stays per pixel for the denoiser.
// Below a voxel (a mirror, glossy metal) a whole block of pixels would read the one cell and show its noise as a flat block of colour (the bedroom mirror: a
// mosaic of cells with 16-255 samples each, fading with more frames, so noise and not a wrong key); there, and where the cell has no sample yet, the hit
// gets its own one-bounce irradiance estimate (_rtIrradiance, rtGI's, its own sample stream) with the cache at that bounce's hit, whose footprint is the
// whole cosine lobe. SHaRC's sample path tracer queries the cache under the same footprint-against-voxel test.
float3 _rtSpecularIndirect( _RTScene s, _RTHit h, float rough, uint2 pix, uint frame, _RTEmit emit ) {
	float3 L;
	if ( rough * rough * h.t > _rcVoxel( s, _rcLevel( s, h.pos ) ) && _rtRadianceCacheFind( s, h, L ) ) return L;
	return _rcOutgoing( h, _rtIrradiance( s, h.pos, h.N, pix, frame, 1u, 1u, emit ) );
}

float3 tsl_rtSpecular( _RTScene s, float3 pos, float3 normal, float3 viewDir, float rough, float3 f0, float f90, float2 fragCoord, uint frame, _RTEmit emit, bool giBounce ) {
	float3 N = normalize( normal ), V = normalize( viewDir );
	if ( dot( N, V ) < 1e-4 ) N = normalize( N + V * ( 1e-4 - dot( N, V ) ) );   // a normal-mapped pixel facing away: lift V into the hemisphere
	rough = max( saturate( rough ), 0.0525 );
	uint seed = _rtSpecularSeed( fragCoord, frame );
	float2 u = float2( _rtRand( seed ), _rtRand( seed ) );
	float3 H = _rtGgxVndf( N, V, rough, u );
	float3 L = reflect( -V, H );
	float ndl = dot( N, L );
	if ( ndl <= 0.0 ) return float3( 0.0, 0.0, 0.0 );   // a visible normal whose reflection goes under the surface: G2 is 0 there
	float ndv = max( dot( N, V ), 1e-4 ), vdh = saturate( dot( V, H ) );
	float a2 = pow( rough, 4.0 );
	float lv = sqrt( a2 + ( 1.0 - a2 ) * ndv * ndv ), ll = sqrt( a2 + ( 1.0 - a2 ) * ndl * ndl );
	float g2OverG1 = ndl * ( ndv + lv ) / ( ndl * lv + ndv * ll );   // height-correlated Smith G2 over G1( V ), the visibility three's BRDF_GGX uses
	float3 F = f0 + ( f90 - f0 ) * pow( 1.0 - vdh, 5.0 );
	float2 dfg = _rtDfgAt( rough, ndv );
	float3 w = F * g2OverG1 / max( f0 * dfg.x + f90 * dfg.y, 1e-4 );
	_RTHit h;
	if ( ! _rtTraceHit( s, pos + N * 0.005, L, 0.001, 1e4, float2( 0.0, 0.02 ), h ) ) return w * _rtSky( s, L );
	return w * _rtShade( s, h, giBounce ? _rtSpecularIndirect( s, h, rough, uint2( fragCoord ), frame, emit ) : float3( 0.0, 0.0, 0.0 ), seed );
}

`;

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
    return `tsl_rtShadow( ${tlas}, ${inst}, ${pos}, ${dir}, ${tanHalf}, ${builder.getFragCoord()}, ${frame} )`;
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
