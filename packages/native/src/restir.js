// ReSTIR DI for many local lights (tiers high / ultra, where DLSS Ray Reconstruction cleans up the noise): the lights are not shaded in the scene pass.
// Four compute passes at render resolution run after the scene pass and read its G-buffer (depth + the RR guides + f0, all MRT outputs of the scene pass itself):
//   restir.init     8 candidates per pixel from the power alias table (raytracing.js), RIS keeps one, one visibility ray; also writes this frame's G-buffer copy
//   restir.temporal merge last frame's reservoir (reprojected with the velocity MRT output, rejected on position / normal), history weight capped at 20x.
//                   Where the ReGIR grid (regir.js) is on and a pixel has no history, also 8 grid candidates into a one-frame reservoir (see below)
//   restir.spatial  merge 5 random neighbours within 30 px; output = the history for next frame. spatial mode (runtime uniform):
//                   biased (default) normalises by every merged M, no ray per neighbour; unbiased weighs each member's light with its
//                   visibility from here and counts in the normalisation only the neighbours that see the kept light (at most 11 rays a pixel, tsl_rsSpatial)
//   restir.shade    one final visibility ray for the kept light, BRDF (the same _rtBrdfCos as hit shading) -> radiance texture, added to the beauty in the composite
// Only independent alias draws enter the reuse chain (work / final). Grid samples are correlated in space (every pixel of a cell draws from the same
// slots, and 64 cells share one presampled tile), so in the chain they pile up: spatial reuse adds the M of neighbours holding the same sample, the
// result is next frame's history, and the cell-sized patches outlive the frame that made them and survive DLSS-RR. A pixel with no usable history
// (first frame after a reset, disocclusion) has no chain to lean on, so it is shaded from its own grid reservoir instead ("fresh" buffer): low noise
// for that one frame, and nothing of it is reused. With history the picture is the same as with the grid off.
// The light list and alias table are the ones raytracing.js keeps for every ray effect (one owner); directional lights are not in the alias table (weight 0).
// Blended surfaces that write no depth are not in the G-buffer (lighting.js offGBuffer: their draws leave depth and guides to the surface behind): they keep the per-light and
// clustered roads, and the surface behind gets ReSTIR's light (added over the blend, not dimmed by the surface in front).
// shortcut: lights are shaded after the scene pass from the G-buffer, so a blended surface that writes depth (three's default) owns its pixel and is shaded as opaque
// (its opacity ignored, the surface behind gets no ReSTIR light; examples/restir-blend-check.mjs prints it), upgrade with material-side RIS
// shortcut: point samples only (no light radius / soft shadows), reservoir history resets whenever the light list changes (flickering lights = no temporal reuse), upgrade when a game needs soft area-light shadows (light radius into the sample) or flickering lights need temporal reuse (key the history per light instead of resetting it)
import * as THREE from 'three/webgpu';
import { Fn, uniform, instancedArray, instanceIndex, If, texture, storageTexture, screenCoordinate, ivec2 } from 'three/tsl';
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { NodeUpdateType } from 'three/src/nodes/core/constants.js';
import { nodeObject } from 'three/src/nodes/tsl/TSLCore.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { Vector4 } from 'three/src/math/Vector4.js';
import { emitRTCall, rtSceneArg, RTPassNode } from './rtNodes.js';
import { getLightTable } from './raytracing.js';
import { codedError } from '../../engine/core/base/errorHints.js';

const CANDIDATES = 8;
const PASSES = ['init', 'temporal', 'spatial', 'shade'];
const SPATIAL = ['biased', 'unbiased'];   // index = the HLSL f.spatial value

const HLSL_RESTIR_SRC = `struct _RSFrame {
\tuint frame; uint par; uint cap; uint mode;   // par: which half of the ping-pong buffers is this frame's; mode 0 ReSTIR, 1 brute force over every light (reference image)
\tuint hist; uint cand; uint spatial;   // spatial: 0 biased, 1 unbiased (tsl_rsSpatial)
\tuint2 dims;
\tfloat4 ip0; float4 ip1; float4 ip2; float4 ip3;   // rows of the inverse projection
\tfloat3 camPos; float3 camR; float3 camU; float3 camB;
};

_RSFrame _rsMakeFrame( uint frame, uint par, uint cap, uint mode, uint hist, uint cand, uint spatial, uint dimsX, uint dimsY,
\tfloat4 ip0, float4 ip1, float4 ip2, float4 ip3, float3 camPos, float3 camR, float3 camU, float3 camB ) {
\t_RSFrame f;
\tf.frame = frame; f.par = par; f.cap = cap; f.mode = mode; f.hist = hist; f.cand = cand; f.spatial = spatial;
\tf.dims = uint2( dimsX, dimsY );
\tf.ip0 = ip0; f.ip1 = ip1; f.ip2 = ip2; f.ip3 = ip3;
\tf.camPos = camPos; f.camR = camR; f.camU = camU; f.camB = camB;
\treturn f;
}

// One reservoir: kept light (index + 1, 0 = none), its unbiased contribution weight W, and how many samples it stands for (M).
struct _RSRes { uint y; float W; float M; };
_RSRes _rsLoadRes( uint4 v ) { _RSRes r; r.y = v.x; r.W = asfloat( v.y ); r.M = asfloat( v.z ); return r; }
uint4 _rsPackRes( _RSRes r ) { return uint4( r.y, asuint( r.W ), asuint( r.M ), 0u ); }

// The surface of a pixel as the passes need it; 4 float4 per pixel in the G-buffer copy: position + distance (0 = sky), normal + roughness, diffuse albedo, F0.
struct _RSPix { float3 P; float dist; float3 N; float rough; float3 albedo; float3 f0; };
_RSPix _rsLoadPix( RWStructuredBuffer<float4> g, uint slot ) {
\tuint b = slot * 4u;
\tfloat4 a = g[b], n = g[b + 1u], d = g[b + 2u], f = g[b + 3u];
\t_RSPix p;
\tp.P = a.xyz; p.dist = a.w; p.N = n.xyz; p.rough = n.w; p.albedo = d.xyz; p.f0 = f.xyz;
\treturn p;
}
_RTHit _rsHit( _RSFrame f, _RSPix p ) {
\t_RTHit h = (_RTHit)0;
\th.pos = p.P; h.N = p.N; h.V = normalize( f.camPos - p.P );
\th.albedo = p.albedo; h.F0 = p.f0; h.rough = max( p.rough, 0.0525 ); h.t = p.dist;
\treturn h;
}

// RIS target function: luminance of a light's unshadowed radiance (rtNodes.js _rtLightUnshadowed; rays are spent only on the winner)
float _rsPhat( StructuredBuffer<_RTLight> lights, uint y, _RTHit h ) { float3 t; float d; return _rtLum( _rtLightUnshadowed( lights[y], h, t, d ) ); }
float _rsVis( _RTScene s, _RTHit h, float3 toL, float dist ) {
\tif ( s.tlas == 0u ) return 1.0;   // no ray scene yet (rtNodes.js tsl_rtShadow)
\tRaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
\treturn _rtShadowRay( tlas, s.inst, h.pos + h.N * 0.01, toL, dist - 0.02 );
}

// Running RIS over reservoirs: every stream member is weighted phat(its light at THIS pixel) * W * M.
struct _RSMerge { uint y; float wsum; float M; float phat; };
void _rsAdd( inout _RSMerge m, _RSRes r, float phat, inout uint seed ) {
\tm.M += r.M;
\tfloat w = r.y != 0u ? phat * r.W * r.M : 0.0;
\tm.wsum += w;
\tif ( w > 0.0 && _rtRand( seed ) * m.wsum < w ) { m.y = r.y; m.phat = phat; }
}
_RSRes _rsResolve( _RSMerge m ) {
\t_RSRes r;
\tr.y = m.y; r.M = m.M;
\tr.W = ( m.y != 0u && m.phat > 0.0 ) ? m.wsum / ( m.M * m.phat ) : 0.0;
\treturn r;
}

// RIS over f.cand light candidates at one surface: _rtGridCandidate draws from the grid when s.gridSlots != 0, else from the alias table.
// vis: trace the visibility ray to the kept light now (a reservoir that is reused must carry it; one shaded at once gets its ray in the shade pass).
_RSRes _rsCandidates( _RTScene s, _RSFrame f, _RTHit h, StructuredBuffer<_RTLight> lights, uint seed, bool vis ) {
\tfloat wsum = 0.0, phatSel = 0.0;
\tuint ySel = 0u;
\tfor ( uint c = 0u; c < f.cand; c++ ) {
\t\tfloat invPdf;
\t\tuint y = _rtGridCandidate( s, h.pos, seed, invPdf );
\t\tif ( invPdf <= 0.0 ) continue;
\t\tfloat phat = _rsPhat( lights, y, h );
\t\tfloat w = phat * invPdf;
\t\twsum += w;
\t\tif ( w > 0.0 && _rtRand( seed ) * wsum < w ) { ySel = y + 1u; phatSel = phat; }
\t}
\t_RSRes res;
\tres.y = ySel; res.M = float( f.cand );
\tres.W = ( ySel != 0u && phatSel > 0.0 ) ? wsum / ( float( f.cand ) * phatSel ) : 0.0;
\tif ( vis && res.W > 0.0 ) {
\t\tfloat3 toL; float dist;
\t\t_rtLightUnshadowed( lights[ySel - 1u], h, toL, dist );
\t\tres.W *= _rsVis( s, h, toL, dist );
\t}
\treturn res;
}

// Pass 1: surface, candidates, initial visibility. Reservoir goes to the work buffer (the temporal pass refines it in place).
void tsl_rsInit( _RTScene s, _RSFrame f, uint i, bool revZ, Texture2D<float> dTex, Texture2D<float4> nrTex, Texture2D<float4> aTex, Texture2D<float4> fTex,
\tRWStructuredBuffer<float4> gbuf, RWStructuredBuffer<uint4> rwork ) {
\tif ( i >= f.dims.x * f.dims.y ) return;
\tint2 pix = int2( i % f.dims.x, i / f.dims.x );
\tuint slot = f.par * f.cap + i;
\t_RSRes res = (_RSRes)0;
\tfloat depth = dTex.Load( int3( pix, 0 ) );
\tif ( revZ ? depth <= 0.0 : depth >= 1.0 ) { gbuf[slot * 4u] = float4( 0.0, 0.0, 0.0, 0.0 ); rwork[i] = _rsPackRes( res ); return; }

\tfloat2 uv = ( float2( pix ) + 0.5 ) / float2( f.dims );
\tfloat4 clip = float4( uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0, depth, 1.0 );
\tfloat4 v = float4( dot( f.ip0, clip ), dot( f.ip1, clip ), dot( f.ip2, clip ), dot( f.ip3, clip ) );
\tfloat3 vp = v.xyz / v.w;
\tfloat3 P = f.camPos + f.camR * vp.x + f.camU * vp.y + f.camB * vp.z;
\tfloat4 nr = nrTex.Load( int3( pix, 0 ) );
\tfloat3 N = normalize( nr.xyz );
\tgbuf[slot * 4u] = float4( P, length( P - f.camPos ) );
\tgbuf[slot * 4u + 1u] = float4( N, nr.w );
\tgbuf[slot * 4u + 2u] = float4( aTex.Load( int3( pix, 0 ) ).rgb, 0.0 );
\tgbuf[slot * 4u + 3u] = float4( fTex.Load( int3( pix, 0 ) ).rgb, 0.0 );
\tif ( f.mode != 0u || s.lightTotal == 0u ) { rwork[i] = _rsPackRes( res ); return; }

\t_RSPix px = _rsLoadPix( gbuf, slot );
\t_RTHit h = _rsHit( f, px );
\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\t_RTScene sa = s;
\tsa.gridSlots = 0u;   // the chain takes alias draws only (header): with the grid off this is the same draw sequence as always
\trwork[i] = _rsPackRes( _rsCandidates( sa, f, h, lights, _rtPcg( i ^ _rtPcg( f.frame * 4u ) ), true ) );
}

// Pass 2: last frame's final reservoir at the pixel this surface was at (velocity MRT), if it is still the same surface.
// Grid on: fresh[i] = the one-frame grid reservoir where there is no such history, else empty (M 0); the shade pass picks by M. Grid off: fresh is not touched.
void tsl_rsTemporal( _RTScene s, _RSFrame f, uint i, Texture2D<float4> vTex,
\tRWStructuredBuffer<float4> gbuf, RWStructuredBuffer<uint4> rwork, RWStructuredBuffer<uint4> rfinal, RWStructuredBuffer<uint4> rfresh ) {
\tif ( i >= f.dims.x * f.dims.y || f.mode != 0u || s.lightTotal == 0u ) return;
\tint2 pix = int2( i % f.dims.x, i / f.dims.x );
\t_RSPix px = _rsLoadPix( gbuf, f.par * f.cap + i );
\tif ( px.dist <= 0.0 ) return;
\tbool ok = f.hist != 0u;
\tuint pi = 0u;
\tif ( ok ) {
\t\tfloat2 mv = vTex.Load( int3( pix, 0 ) ).xy;   // NDC delta current - previous; uv is y down
\t\tfloat2 prevUV = ( float2( pix ) + 0.5 ) / float2( f.dims ) - mv * float2( 0.5, -0.5 );
\t\tint2 pp = int2( floor( prevUV * float2( f.dims ) ) );
\t\tok = all( pp >= 0 ) && all( pp < int2( f.dims ) );
\t\tif ( ok ) {
\t\t\tpi = uint( pp.y ) * f.dims.x + uint( pp.x );
\t\t\t_RSPix pv = _rsLoadPix( gbuf, ( 1u - f.par ) * f.cap + pi );
\t\t\tok = !( pv.dist <= 0.0 || length( pv.P - px.P ) > 0.02 * px.dist + 0.02 || dot( pv.N, px.N ) < 0.9 );
\t\t}
\t}
\t_RTHit h = _rsHit( f, px );
\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\tif ( s.gridSlots != 0u ) {
\t\t_RSRes g = (_RSRes)0;
\t\tif ( !ok ) g = _rsCandidates( s, f, h, lights, _rtPcg( i ^ _rtPcg( f.frame * 4u + 3u ) ), false );
\t\trfresh[i] = _rsPackRes( g );
\t}
\tif ( !ok ) return;
\tuint seed = _rtPcg( i ^ _rtPcg( f.frame * 4u + 1u ) );
\t_RSRes cur = _rsLoadRes( rwork[i] );
\t_RSRes prev = _rsLoadRes( rfinal[( 1u - f.par ) * f.cap + pi] );
\tprev.M = min( prev.M, 20.0 * cur.M );
\t_RSMerge m = (_RSMerge)0;
\t_rsAdd( m, cur, cur.y != 0u ? _rsPhat( lights, cur.y - 1u, h ) : 0.0, seed );
\t_rsAdd( m, prev, prev.y != 0u ? _rsPhat( lights, prev.y - 1u, h ) : 0.0, seed );
\trwork[i] = _rsPackRes( _rsResolve( m ) );
}

// Pass 3: neighbours' reservoirs from the work buffer; the result is the final reservoir (next frame's temporal history).
// biased: merge weights phat (unshadowed) * W * M, W = wsum / (sum of every merged M * phat). A neighbour across a thin wall adds its M although
// no sample of its side can light this pixel, and lights of its side picked here are then shadowed by the shade ray: such pixels come out dark.
// unbiased (Bitterli et al. 2020, Alg. 6, the 1/Z form, with visibility in the target function, the paper's "unbiased" variant):
//   the target is phat * V everywhere: each stream member's light is weighted by phat at this pixel times one visibility ray from here (at most 6),
//   and once y is picked Z counts this pixel's M plus each merged neighbour q with phat_q(y) * V_q(y) > 0 (one ray from q's surface, at most 5);
//   W = wsum / (Z * phat(y)). This pixel counts unconditionally: a pick implies phat(y) * V(y) > 0.
//   Why visibility in the merge weights too: with unshadowed weights (the design's first form) the pick often lands on a light behind the wall,
//   and the W of the picks that do see their light is scaled up to pay for it; that measured 7x the biased error on scene/restir-leak.js.
//   With it no reservoir in the chain holds a light its own surface could not see, which is what the Z rule assumes of the neighbours.
// Stored M stays the clamped sum of every merged M in both modes, so next frame's temporal weights do not depend on the mode.
float _rsVisLight( _RTScene s, StructuredBuffer<_RTLight> lights, uint y, _RTHit h ) {
\tfloat3 toL; float dist;
\t_rtLightUnshadowed( lights[y], h, toL, dist );
\treturn _rsVis( s, h, toL, dist );
}
void tsl_rsSpatial( _RTScene s, _RSFrame f, uint i, RWStructuredBuffer<float4> gbuf, RWStructuredBuffer<uint4> rwork, RWStructuredBuffer<uint4> rfinal ) {
\tif ( i >= f.dims.x * f.dims.y ) return;
\tint2 pix = int2( i % f.dims.x, i / f.dims.x );
\t_RSPix px = _rsLoadPix( gbuf, f.par * f.cap + i );
\t_RSRes cur = _rsLoadRes( rwork[i] );
\tif ( px.dist <= 0.0 || f.mode != 0u || s.lightTotal == 0u ) { _RSRes none = (_RSRes)0; rfinal[f.par * f.cap + i] = _rsPackRes( none ); return; }
\t_RTHit h = _rsHit( f, px );
\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\tuint seed = _rtPcg( i ^ _rtPcg( f.frame * 4u + 2u ) );
\t_RSMerge m = (_RSMerge)0;
\tfloat pc = cur.y != 0u ? _rsPhat( lights, cur.y - 1u, h ) : 0.0;
\tif ( f.spatial != 0u && pc > 0.0 ) pc *= _rsVisLight( s, lights, cur.y - 1u, h );
\t_rsAdd( m, cur, pc, seed );
\tuint nIdx[5]; float nM[5]; uint nUsed = 0u;   // the merged neighbours, for the unbiased Z
\tfor ( uint n = 0u; n < 5u; n++ ) {
\t\t// Spread visibility tests around thin occluders to reduce variance in the normalization.
\t\tfloat angleSample = _rtRand( seed );
\t\tfloat ang = f.spatial != 0u ? ( float( n ) + angleSample ) * ( 6.28318531 / 5.0 ) : angleSample * 6.28318531;
\t\tfloat rad = sqrt( _rtRand( seed ) ) * 30.0;
\t\tint2 np = pix + int2( round( cos( ang ) * rad ), round( sin( ang ) * rad ) );
\t\tif ( all( np == pix ) || any( np < 0 ) || any( np >= int2( f.dims ) ) ) continue;
\t\tuint ni = uint( np.y ) * f.dims.x + uint( np.x );
\t\t_RSPix pn = _rsLoadPix( gbuf, f.par * f.cap + ni );
\t\tif ( pn.dist <= 0.0 || abs( pn.dist - px.dist ) > 0.1 * px.dist || dot( pn.N, px.N ) < 0.9 ) continue;
\t\t// an empty neighbour (none of its candidates lit its surface) still counts its M: it tried that many samples and found nothing.
\t\t// Skipping it divides by too few samples and brightens every pixel whose lights are sparse (1.65x at 8 candidates when about half
\t\t// the pixels find a light in reach, examples/regir-noise.mjs). The temporal pass counts empty reservoirs the same way
\t\t_RSRes r = _rsLoadRes( rwork[ni] );
\t\tfloat pr = r.y != 0u ? _rsPhat( lights, r.y - 1u, h ) : 0.0;
\t\tif ( f.spatial != 0u && pr > 0.0 ) pr *= _rsVisLight( s, lights, r.y - 1u, h );
\t\t_rsAdd( m, r, pr, seed );
\t\tnIdx[nUsed] = ni; nM[nUsed] = r.M; nUsed++;
\t}
\t_RSRes res = _rsResolve( m );
\tif ( f.spatial != 0u && m.y != 0u && m.phat > 0.0 ) {
\t\tfloat Z = cur.M;
\t\tfor ( uint q = 0u; q < nUsed; q++ ) {
\t\t\t_RTHit hq = _rsHit( f, _rsLoadPix( gbuf, f.par * f.cap + nIdx[q] ) );
\t\t\tif ( _rsPhat( lights, m.y - 1u, hq ) > 0.0 && _rsVisLight( s, lights, m.y - 1u, hq ) > 0.0 ) Z += nM[q];
\t\t}
\t\tres.W = m.wsum / ( Z * m.phat );
\t}
\tres.M = min( res.M, 20.0 * float( f.cand ) );
\trfinal[f.par * f.cap + i] = _rsPackRes( res );
}

// Pass 4: the kept light, its final visibility ray and the BRDF. mode 1 skips the reservoirs and loops over every local light with a shadow ray each.
void tsl_rsShade( _RTScene s, _RSFrame f, uint i, RWStructuredBuffer<float4> gbuf, RWStructuredBuffer<uint4> rfinal, RWStructuredBuffer<uint4> rfresh, RWTexture2D<float4> outTex ) {
\tif ( i >= f.dims.x * f.dims.y ) return;
\tint2 pix = int2( i % f.dims.x, i / f.dims.x );
\t_RSPix px = _rsLoadPix( gbuf, f.par * f.cap + i );
\tfloat3 E = float3( 0.0, 0.0, 0.0 );
\tif ( px.dist > 0.0 && s.lightTotal > 0u ) {
\t\t_RTHit h = _rsHit( f, px );
\t\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\t\tfloat3 toL; float dist;
\t\tif ( f.mode == 0u ) {
\t\t\t_RSRes r = _rsLoadRes( rfinal[f.par * f.cap + i] );
\t\t\tif ( s.gridSlots != 0u ) { _RSRes g = _rsLoadRes( rfresh[i] ); if ( g.M > 0.0 ) r = g; }   // no history: the one-frame grid reservoir (temporal pass)
\t\t\tif ( r.y != 0u && r.W > 0.0 ) {
\t\t\t\tfloat3 c = _rtLightUnshadowed( lights[r.y - 1u], h, toL, dist );
\t\t\t\tif ( _rtLum( c ) > 0.0 ) E = c * ( r.W * _rsVis( s, h, toL, dist ) );
\t\t\t}
\t\t} else {
\t\t\tfor ( uint k = 0u; k < s.lightTotal; k++ ) {
\t\t\t\tif ( lights[k].posType.w < 0.5 ) continue;
\t\t\t\tfloat3 c = _rtLightUnshadowed( lights[k], h, toL, dist );
\t\t\t\tif ( _rtLum( c ) > 0.0 ) E += c * _rsVis( s, h, toL, dist );
\t\t\t}
\t\t}
\t}
\toutTex[pix] = float4( E, 1.0 );
}`;

const _code = new CodeNode(HLSL_RESTIR_SRC);

/** One compute pass: kind picks the HLSL entry point and which buffers / textures it is handed (see the sources above). */
class RestirPassNode extends RTPassNode {
  generate(builder) {
    const p = this.args, u = p.u;
    const b = (n, t) => n.build(builder, t);
    const tex = n => `_tex_${n.build(builder, 'property')}()`;
    const buf = n => n.build(builder, 'property');
    return emitRTCall(builder, this, _code, () => {
      const frame = `_rsMakeFrame( ${b(u.frame, 'uint')}, ${b(u.par, 'uint')}, ${b(u.cap, 'uint')}, ${b(u.mode, 'uint')}, ${b(u.hist, 'uint')}, ${b(u.cand, 'uint')}, ${b(u.spatial, 'uint')}, ${b(u.dimsX, 'uint')}, ${b(u.dimsY, 'uint')}, `
        + `${b(u.ip[0], 'vec4')}, ${b(u.ip[1], 'vec4')}, ${b(u.ip[2], 'vec4')}, ${b(u.ip[3], 'vec4')}, ${b(u.camPos, 'vec3')}, ${b(u.camR, 'vec3')}, ${b(u.camU, 'vec3')}, ${b(u.camB, 'vec3')} )`;
      const i = b(instanceIndex, 'uint'), scene = rtSceneArg(builder);
      let call;
      if (this.kind === 'init') call = `tsl_rsInit( ${scene}, ${frame}, ${i}, ${builder.renderer.reversedDepthBuffer ? 'true' : 'false'}, ${tex(p.depth)}, ${tex(p.normalRough)}, ${tex(p.albedo)}, ${tex(p.f0)}, ${buf(p.gbuf)}, ${buf(p.work)} )`;
      else if (this.kind === 'temporal') call = `tsl_rsTemporal( ${scene}, ${frame}, ${i}, ${tex(p.velocity)}, ${buf(p.gbuf)}, ${buf(p.work)}, ${buf(p.final)}, ${buf(p.fresh)} )`;
      else if (this.kind === 'spatial') call = `tsl_rsSpatial( ${scene}, ${frame}, ${i}, ${buf(p.gbuf)}, ${buf(p.work)}, ${buf(p.final)} )`;
      else call = `tsl_rsShade( ${scene}, ${frame}, ${i}, ${buf(p.gbuf)}, ${buf(p.final)}, ${buf(p.fresh)}, _rw_${p.out.build(builder, 'property')} )`;
      return call;
    });
  }
}

class RestirNode extends Node {
  constructor(owner) {
    super('vec4');
    // plain closures and the texture only: three walks a node's properties to find child nodes, and the owner object leads back to this node
    this.radiance = owner.radiance;
    this.runPasses = renderer => owner.run(renderer);
    this.name = 'restir';   // frame.gate / describe().frame.culled name: the node that runs the four compute passes
    this.updateBeforeType = NodeUpdateType.FRAME;   // the compute passes run when the composite that reads the radiance is drawn: after the scene pass, before the upscaler
  }
  setup() {
    // the radiance texture holds the render-resolution frame in its top-left corner: read it at the pixel being composited
    return texture(this.radiance).load(ivec2(screenCoordinate));
  }
  updateBefore(frame) { this.runPasses(frame.renderer); }
}

/**
 * @param {object} o
 * @param {object} o.scenePass - the scene PassNode; its MRT must hold depth, velocity, normalRoughness, albedo (RR guides) and f0.
 * @param {THREE.Camera} o.camera
 * @param {[number, number]} o.maxSize - the largest render resolution this will see (buffers are sized for it).
 * @param {string} [o.mode] - 'restir' | 'reference' (brute force over every local light, for comparing images).
 * @param {string} [o.spatial] - spatial reuse: 'biased' (default) | 'unbiased' (see tsl_rsSpatial); setSpatial() changes it at runtime.
 */
export function createRestir({ scenePass, camera, maxSize, mode = 'restir', spatial = 'biased' }) {
  const [maxWidth, maxHeight] = maxSize, cap = maxWidth * maxHeight;
  const tex = n => scenePass.getTextureNode(n).value;   // the pass's own textures: the compute passes read them as plain SRVs
  const textures = { depth: texture(tex('depth')), normalRough: texture(tex('normalRoughness')), albedo: texture(tex('albedo')), f0: texture(tex('f0')), velocity: texture(tex('velocity')) };
  const u = {
    frame: uniform(0, 'uint'), par: uniform(0, 'uint'), cap: uniform(cap, 'uint'), mode: uniform(mode === 'reference' ? 1 : 0, 'uint'), hist: uniform(0, 'uint'), cand: uniform(CANDIDATES, 'uint'), spatial: uniform(0, 'uint'),
    dimsX: uniform(1, 'uint'), dimsY: uniform(1, 'uint'), count: uniform(0, 'uint'),
    ip: [0, 1, 2, 3].map(() => uniform(new Vector4())),
    camPos: uniform(new Vector3()), camR: uniform(new Vector3()), camU: uniform(new Vector3()), camB: uniform(new Vector3()),
  };
  // gbuf: 2 halves x cap x 4 float4 (this frame / last frame), work: cap, final: 2 halves x cap uint4 reservoirs (see the HLSL header for the layout),
  // fresh: cap uint4, the one-frame grid reservoirs of pixels without history (only written and read while the ReGIR grid is on)
  const radiance = new THREE.StorageTexture(maxWidth, maxHeight);
  radiance.type = THREE.HalfFloatType;
  radiance.minFilter = radiance.magFilter = THREE.NearestFilter;
  const p = {
    u, ...textures,
    gbuf: instancedArray(cap * 8, 'vec4'), work: instancedArray(cap, 'uvec4'), final: instancedArray(cap * 2, 'uvec4'), fresh: instancedArray(cap, 'uvec4'),
    out: storageTexture(radiance),
  };
  const nodes = PASSES.map(kind => {
    const n = Fn(() => {
      If(instanceIndex.lessThan(u.count), () => { nodeObject(new RestirPassNode(kind, p)).toStack(); });
    })().compute(cap, [64]);
    n.name = `restir.${kind}`;
    return n;
  });

  const state = { frame: 0, par: 0, size: [0, 0], version: -1, skipped: 0, lastLights: 0 };
  const dispatchCount = (w, h) => Math.max(1, w * h);

  const r = {
    radiance,
    mode,
    /** The passes did not run for a while (tier gate): the reservoirs and the G-buffer copy are stale, start the history over */
    reset() { state.version = -1; },
    describe() {
      return { mode, spatial: SPATIAL[u.spatial.value], candidates: u.cand.value, lights: state.lastLights, renderSize: state.size, bufferSize: [maxWidth, maxHeight], skipped: state.skipped, frames: state.frame, historyReset: state.version < 0 };
    },
    /** Candidates the init pass draws per pixel (default CANDIDATES). For measuring and calibration only (examples/regir-noise.mjs compares 8 against 64): a runtime uniform, no recompile */
    setCandidates(n) { u.cand.value = Math.max(1, n | 0); },
    /** Spatial reuse mode, 'biased' | 'unbiased': a runtime uniform, no recompile. The reservoirs carry over (both modes store the same M) */
    setSpatial(m) {
      const k = SPATIAL.indexOf(m);
      if (k < 0) throw codedError('native-quality-option', `restir: unknown spatial mode '${m}' (expected ${SPATIAL.join(' | ')})`);
      u.spatial.value = k;
    },
    /** Whether a render size fits the buffers made at prepare (they are sized for the finest preset of the window at that time). */
    fits(w, h) { return w <= maxWidth && h <= maxHeight; },
    /** Run the four passes; false = did not run (the render size outgrew the buffers). Quality turns the road off before that happens (it asks fits() first), so false is the guard. */
    run(renderer) {
      const dt = scenePass.getTexture('depth'), w = dt.width, h = dt.height;
      if (!r.fits(w, h)) { state.skipped++; return false; }
      const table = getLightTable(renderer.backend);
      const sameSize = state.size[0] === w && state.size[1] === h;
      const version = table ? table.version : 0;
      u.hist.value = state.frame > 0 && sameSize && version === state.version ? 1 : 0;
      state.size = [w, h]; state.version = version; state.lastLights = table ? table.count : 0;
      u.frame.value = state.frame; u.par.value = state.par = state.frame & 1;
      u.dimsX.value = w; u.dimsY.value = h; u.count.value = dispatchCount(w, h);
      const e = camera.projectionMatrixInverse.elements;   // jittered like the scene pass was drawn: the depth is reconstructed with the matrix it was rendered with
      for (let k = 0; k < 4; k++) u.ip[k].value.set(e[k], e[4 + k], e[8 + k], e[12 + k]);
      camera.matrixWorld.extractBasis(u.camR.value, u.camU.value, u.camB.value);
      u.camPos.value.setFromMatrixPosition(camera.matrixWorld);
      for (const n of nodes) { n.count = u.count.value; renderer.compute(n); }
      state.frame++;
      return true;
    },
    // Whoever allocates frees: the four compute passes (their pipelines) and the four instancedArray buffers (hundreds of MB at a few Mpx) are released here with the radiance texture
    dispose() { for (const n of nodes) n.dispose(); radiance.dispose(); for (const k of ['gbuf', 'work', 'final', 'fresh']) p[k].value.dispose(); },
  };
  r.setSpatial(spatial);
  r.node = new RestirNode(r);
  return r;
}
