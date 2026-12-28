// Reference path tracer: the "is the lighting physically right" standard the realtime picture is compared against (bin/lookcheck.mjs).
// Progressive and unbiased: one path per pixel per dispatch (SM 6.6 inline RayQuery, one TSL compute pass), summed into an rgba32float buffer
// while the camera stays still; the mean is the linear HDR image. Surfaces come from the same _rtTraceHit / _rtBrdfCos / _rtLightIn as every realtime ray
// effect (rtNodes.js), so a difference to the realtime picture is a difference in lighting method, not in material reading.
// Per path vertex: emissive, next-event estimation to the sun and to one scene light (alias table, as ReSTIR), then a BRDF sample (_rtBsdfSample: cosine
// lobe or GGX visible normals) for the next bounce. The sun is a disc (renderer.raytracing.sunAngularSize) sampled both by NEE and by BSDF rays, combined
// with the power heuristic (MIS); with angular size 0 it is a delta light and only NEE sees it. Russian roulette from bounce 3 ends paths; MAX_BOUNCES is only a safety cap.
// Environment: the sky the camera sees is the sky that lights. Escaped rays read the sky by direction (sky.js _rtSky), the same cube as every realtime ray effect and the GI probes.
// scene.environment and hemisphere / ambient lights are three's unoccluded stand-ins for that same distant light: they light a material only where the
// engine has no GI (raytracing.js drops them under a probe grid or ray GI), so they are not part of the reference either.
// shortcut: escaped rays take the sky from BSDF sampling alone (no environment NEE; a 32 px cube is smooth, but a bright small sky feature other than the sun is noisy); upgrade with an environment importance-sampling table once scenes use HDR sky maps
// shortcut: emissive surfaces light other surfaces only when a BSDF ray hits them (no emissive-triangle NEE): noisy for small bright emitters, unbiased; extra directional lights are sampled only while there are no local lights; transmissive meshes are not in the acceleration structure (as in the realtime rays)
import * as THREE from 'three/webgpu';
import RenderPipeline from 'three/src/renderers/common/RenderPipeline.js';
import { Fn, uniform, instancedArray, instanceIndex, If, texture } from 'three/tsl';
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { nodeObject } from 'three/src/nodes/tsl/TSLCore.js';
import { emitRTCall, rtSceneArg, getRTUniforms } from './rtNodes.js';
import { updateRaytracingScene } from './raytracing.js';

// Safety cap, not a path-length choice: Russian roulette already ends paths without bias, a hard cap cuts the multi-bounce tail and biases the reference dark.
// Why so high: in a bright interior (cream walls ~0.8) each bounce keeps most of the light, so the tail after 8 bounces was 13-19 % of the wall light in the
// bedroom (and warm, the colour of repeated wall/wood bounces), which made the realtime GI (all bounces through the probe feedback) look too bright.
// 64 leaves ~0.8^64 of it; the cap only stops a path trapped between mirrors from running away.
const MAX_BOUNCES = 64;

const HLSL_PT_SRC = `struct _PTParams {
\tuint frame; uint dimsX; uint dimsY; uint maxBounces;
\tuint diffuseOnly; uint muteEmission; float sunOmega;
\tfloat sunCosMax; float eps; float tMax;   // ray start offset along the normal and the longest ray: the reference path tracer uses 1 cm / 10 km, a texel bake scales both with the scene
\tfloat3 camPos; float3 camR; float3 camU; float3 camB;   // camR / camU already scaled by tan( fov / 2 ) ( and aspect )
};

_PTParams _ptMakeParams( uint frame, uint dimsX, uint dimsY, uint maxBounces, uint diffuseOnly, uint muteEmission, float sunOmega, float sunCosMax, float eps, float tMax,
\tfloat3 camPos, float3 camR, float3 camU, float3 camB ) {
\t_PTParams f;
\tf.frame = frame; f.dimsX = dimsX; f.dimsY = dimsY; f.maxBounces = maxBounces;
\tf.diffuseOnly = diffuseOnly; f.muteEmission = muteEmission; f.sunOmega = sunOmega; f.sunCosMax = sunCosMax; f.eps = eps; f.tMax = tMax;
\tf.camPos = camPos; f.camR = camR; f.camU = camU; f.camB = camB;
\treturn f;
}

// Uniform direction inside the cone of the sun disc (cos of its half angle = cosMax).
float3 _ptSunDir( float3 sd, float cosMax, float2 u ) {
\tfloat cosT = 1.0 - u.x * ( 1.0 - cosMax );
\tfloat sinT = sqrt( max( 0.0, 1.0 - cosT * cosT ) );
\tfloat phi = 6.28318531 * u.y;
\tfloat3 T, B;
\t_rtBasis( sd, T, B );
\treturn normalize( T * ( sinT * cos( phi ) ) + B * ( sinT * sin( phi ) ) + sd * cosT );
}

// Power heuristic (beta 2): weight of the strategy with density a against the one with density b.
float _ptMis( float a, float b ) { float a2 = a * a; return a2 / max( a2 + b * b, 1e-20 ); }

// cone0: the camera ray's cone (zero width, one pixel of spread). Bounced rays read mip 0: the path sums over every direction of the lobe, so the average of mip-0 reads
// is the exact filtered value and a coarser mip would only blur it (and bias the reference's detail).
// The path's light comes out in three parts, because indirect light is linear in its sources and a light map keeps each source on its own layer (lightmap baker design 2.2):
// Ls = the sun (NEE at every vertex + the disc met by a bounced ray), Lk = the sky (escaped rays), Ll = local lights (scene-light NEE + emissive surfaces hit).
// The image is their sum (_ptRadiance), so the reference and a texel bake are one integrator. front0 = the first segment met a front face (or nothing): a texel whose
// rays mostly meet back faces lies inside a solid. rays = rays traced (hit rays + shadow rays), for the bake's rays per second.
void _ptRadianceParts( _RTScene s, _PTParams f, float3 org, float3 dir, float2 cone0, inout uint seed, out float3 Ls, out float3 Lk, out float3 Ll, out bool front0, out uint rays ) {
\tRaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
\tfloat3 T = float3( 1.0, 1.0, 1.0 );
\tLs = float3( 0.0, 0.0, 0.0 ); Lk = Ls; Ll = Ls; front0 = true; rays = 0u;
\tfloat prevPdf = 0.0;
\tfloat prevCloud = 1.0;   // the engine's cloud shadow at the vertex the ray left (_rtCloud): the sun disc it meets is that vertex's sun, so it takes that factor
\tfor ( uint b = 0u; b <= f.maxBounces; b++ ) {
\t\t_RTHit h;
\t\trays++;
\t\tif ( ! _rtTraceHit( s, org, dir, 0.001, f.tMax, b == 0u ? cone0 : float2( 0.0, 0.0 ), h ) ) {
\t\t\tLk += T * _rtSky( s, dir );
\t\t\t// the sun disc seen by a bounced ray ( the camera ray never draws it, as in the realtime picture; for a texel the first segment is its direct sun, which stays realtime )
\t\t\tif ( b > 0u && f.sunOmega > 0.0 && dot( dir, s.sunDir ) >= f.sunCosMax ) Ls += T * ( s.sunColor / f.sunOmega ) * ( prevCloud * _ptMis( prevPdf, 1.0 / f.sunOmega ) );
\t\t\tbreak;
\t\t}
\t\tif ( b == 0u ) front0 = h.front;
\t\tif ( f.muteEmission == 0u ) Ll += T * h.emissive;
\t\tif ( f.diffuseOnly != 0u ) h.F0 = float3( 0.0, 0.0, 0.0 );
\t\tfloat3 o = h.pos + h.N * f.eps;
\t\tfloat cloud = _rtCloud( s, h );   // the engine's cloud shadow on this vertex's directional light, as in realtime hit shading
\t\tprevCloud = cloud;

\t\t// next-event estimation: sun
\t\tfloat2 us = float2( _rtRand( seed ), _rtRand( seed ) );
\t\tif ( _rtLum( s.sunColor ) > 0.0 ) {
\t\t\tfloat3 sd = f.sunOmega > 0.0 ? _ptSunDir( s.sunDir, f.sunCosMax, us ) : s.sunDir;
\t\t\tif ( dot( h.N, sd ) > 0.0 ) {
\t\t\t\tfloat w = f.sunOmega > 0.0 ? _ptMis( 1.0 / f.sunOmega, _rtBsdfPdf( h, sd ) ) : 1.0;
\t\t\t\trays++;
\t\t\t\tLs += T * s.sunColor * _rtBrdfCos( h, sd ) * ( w * cloud * _rtShadowRay( tlas, s.inst, o, sd, f.tMax ) );
\t\t\t}
\t\t}
\t\t// next-event estimation: one scene light drawn from the power alias table
\t\tfloat2 ul = float2( _rtRand( seed ), _rtRand( seed ) );
\t\tif ( s.lightTotal > 0u ) {
\t\t\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\t\t\tfloat pdf;
\t\t\tuint y = _rtPickAlias( s.aliasIdx, 0u, s.lightTotal, ul, pdf );
\t\t\tif ( pdf > 0.0 ) {
\t\t\t\tfloat3 toL; float dist;
\t\t\t\t_RTLight l = lights[y];
\t\t\t\tfloat atten = _rtLightIn( l, h.pos, toL, dist );
\t\t\t\tif ( y < s.dirCount ) atten *= cloud;   // directional records come first in the list
\t\t\t\tif ( atten > 0.0 && dot( h.N, toL ) > 0.0 ) { rays++; Ll += T * l.colorDist.rgb * _rtBrdfCos( h, toL ) * ( atten * _rtShadowRay( tlas, s.inst, o, toL, dist - 0.02 ) / pdf ); }
\t\t\t}
\t\t}

\t\tif ( b == f.maxBounces ) break;
\t\t// BSDF sample: next direction, throughput *= brdf * cos / pdf
\t\tfloat3 nd;
\t\tfloat3 ub = float3( _rtRand( seed ), _rtRand( seed ), _rtRand( seed ) );
\t\tif ( ! _rtBsdfSample( h, ub, nd ) ) break;
\t\tfloat pdf = _rtBsdfPdf( h, nd );
\t\tfloat3 wgt = _rtBrdfCos( h, nd );
\t\tif ( pdf <= 1e-8 || _rtLum( wgt ) <= 0.0 ) break;
\t\tT *= wgt / pdf;
\t\tprevPdf = pdf;
\t\tif ( b >= 3u ) {   // Russian roulette
\t\t\tfloat q = clamp( max( T.x, max( T.y, T.z ) ), 0.05, 0.95 );
\t\t\tif ( _rtRand( seed ) > q ) break;
\t\t\tT /= q;
\t\t}
\t\torg = o;
\t\tdir = nd;
\t}
}

float3 _ptRadiance( _RTScene s, _PTParams f, float3 org, float3 dir, float2 cone0, inout uint seed ) {
\tfloat3 Ls, Lk, Ll; bool front0; uint rays;
\t_ptRadianceParts( s, f, org, dir, cone0, seed, Ls, Lk, Ll, front0, rays );
\treturn Ls + Lk + Ll;
}

void tsl_ptSample( _RTScene s, _PTParams f, uint i, RWStructuredBuffer<float4> accum ) {
\tif ( i >= f.dimsX * f.dimsY ) return;
\tuint px = i % f.dimsX, py = i / f.dimsX;   // row 0 = top of the image
\tuint seed = _rtPcg( i ^ _rtPcg( f.frame * 2654435761u + 7u ) );
\tfloat2 jit = float2( _rtRand( seed ), _rtRand( seed ) );
\tfloat2 ndc = float2( ( float( px ) + jit.x ) / float( f.dimsX ) * 2.0 - 1.0, 1.0 - ( float( py ) + jit.y ) / float( f.dimsY ) * 2.0 );
\tfloat3 dir = normalize( f.camR * ndc.x + f.camU * ndc.y - f.camB );
\tfloat2 cone0 = float2( 0.0, 2.0 * length( f.camU ) / ( length( f.camB ) * float( f.dimsY ) ) );   // one pixel of angle
	float3 c = _ptRadiance( s, f, f.camPos, dir, cone0, seed );
\tif ( any( isnan( c ) ) || any( isinf( c ) ) ) c = float3( 0.0, 0.0, 0.0 );
\taccum[i] += float4( c, 1.0 );
}

// Texel mode (light map bake): one cosine-weighted ray per texel per pass from the texel's surface point, so E = PI * mean incoming radiance.
// g: two float4 per texel, [surface position, valid 0|1], [geometric normal, 0]. The texel itself is not a path vertex: its direct sun / lamp light (realtime) never
// enters, while the first surface the ray meets does its sun / lamp NEE (that is the texel's one-bounce indirect light). dimsX * dimsY = texel count.
// acc: three float4 per texel, [sun, count], [sky, back faces met by the first segment], [local, rays traced].
void tsl_ptTexel( _RTScene s, _PTParams f, uint i, RWStructuredBuffer<float4> g, RWStructuredBuffer<float4> acc ) {
\tif ( i >= f.dimsX * f.dimsY ) return;
\tfloat4 p = g[i * 2u];
\tif ( p.w < 0.5 ) return;
\tfloat3 n = g[i * 2u + 1u].xyz;
\tuint seed = _rtPcg( i ^ _rtPcg( f.frame * 2654435761u + 7u ) );
\tfloat3 dir = _rtCosineDir( n, float2( _rtRand( seed ), _rtRand( seed ) ) );
\tfloat3 Ls, Lk, Ll; bool front0; uint rays;
\t// shortcut: the start offset is the path tracer's fixed 1 cm (as at every path vertex); lightmap baker design B7 makes it a per-page parameter, needed far from the origin
\t_ptRadianceParts( s, f, p.xyz + n * f.eps, dir, float2( 0.0, 0.0 ), seed, Ls, Lk, Ll, front0, rays );
\tif ( any( isnan( Ls + Lk + Ll ) ) || any( isinf( Ls + Lk + Ll ) ) ) { Ls = float3( 0.0, 0.0, 0.0 ); Lk = Ls; Ll = Ls; }
\tacc[i * 3u] += float4( Ls, 1.0 );
\tacc[i * 3u + 1u] += float4( Lk, front0 ? 0.0 : 1.0 );
\tacc[i * 3u + 2u] += float4( Ll, float( rays ) );
}

// Geometry of the picture, three float4 per pixel (pixel centre, no jitter): [pos, hit], [normal facing the ray, sun visibility 0|1], [distance straight up to the next surface (1e4 = none within 200 m), 0, 0, 0].
// What a gate needs to name regions (floor, ceiling, sky, under furniture, sunlit) from the scene itself instead of hand-placed pixel boxes.
void tsl_ptAov( _RTScene s, _PTParams f, uint i, RWStructuredBuffer<float4> o ) {
\tif ( i >= f.dimsX * f.dimsY ) return;
\tuint px = i % f.dimsX, py = i / f.dimsX;
\tfloat2 ndc = float2( ( float( px ) + 0.5 ) / float( f.dimsX ) * 2.0 - 1.0, 1.0 - ( float( py ) + 0.5 ) / float( f.dimsY ) * 2.0 );
\tfloat3 dir = normalize( f.camR * ndc.x + f.camU * ndc.y - f.camB );
\tRaytracingAccelerationStructure tlas = ResourceDescriptorHeap[s.tlas];
\t_RTHit h;
\tfloat4 a = float4( 0.0, 0.0, 0.0, 0.0 ), b = a, c = float4( 1e4, 0.0, 0.0, 0.0 );
\tif ( _rtTraceHit( s, f.camPos, dir, 0.001, 1e4, float2( 0.0, 0.0 ), h ) ) {
\t\tfloat3 org = h.pos + h.N * 0.01;
\t\ta = float4( h.pos, 1.0 );
\t\tb = float4( h.N, dot( h.N, s.sunDir ) > 0.0 ? _rtShadowRay( tlas, s.inst, org, s.sunDir, 1e4 ) : 0.0 );
\t\t_RTHit u;
\t\tif ( _rtTraceHit( s, org, float3( 0.0, 1.0, 0.0 ), 0.001, 200.0, float2( 0.0, 0.0 ), u ) ) c.x = u.t;
\t}
\to[i * 3u] = a; o[i * 3u + 1u] = b; o[i * 3u + 2u] = c;
}`;

const _code = new CodeNode(HLSL_PT_SRC);

class PathTracePassNode extends Node {
  constructor(args) {
    super('void');
    this.args = args;   // { u, bufs, fn, clouds }; not 'p' / 'r' / 's' / 't': on a TSL node those names are swizzles
  }
  generate(builder) {
    const a = this.args, u = a.u;
    const b = (n, t) => n.build(builder, t);
    return emitRTCall(builder, this, _code, () => {
      const params = `_ptMakeParams( ${b(u.frame, 'uint')}, ${b(u.dimsX, 'uint')}, ${b(u.dimsY, 'uint')}, ${b(u.maxBounces, 'uint')}, ${b(u.diffuseOnly, 'uint')}, ${b(u.muteEmission, 'uint')}, ${b(u.sunOmega, 'float')}, ${b(u.sunCosMax, 'float')}, ${b(u.eps, 'float')}, ${b(u.tMax, 'float')}, `
        + `${b(u.camPos, 'vec3')}, ${b(u.camR, 'vec3')}, ${b(u.camU, 'vec3')}, ${b(u.camB, 'vec3')} )`;
      return `${a.fn}( ${rtSceneArg(builder, undefined, { clouds: a.clouds })}, ${params}, ${b(instanceIndex.add(u.base), 'uint')}, ${a.bufs.map(x => x.build(builder, 'property')).join(', ')} )`;
    });
  }
}

function makeUniforms(width, height, maxBounces) {
  return {
    frame: uniform(0, 'uint'), base: uniform(0, 'uint'), dimsX: uniform(width, 'uint'), dimsY: uniform(height, 'uint'), maxBounces: uniform(maxBounces, 'uint'),
    diffuseOnly: uniform(0, 'uint'), muteEmission: uniform(0, 'uint'), sunOmega: uniform(0, 'float'), sunCosMax: uniform(1, 'float'), eps: uniform(0.01, 'float'), tMax: uniform(1e4, 'float'),
    camPos: uniform(new THREE.Vector3()), camR: uniform(new THREE.Vector3()), camU: uniform(new THREE.Vector3()), camB: uniform(new THREE.Vector3()),
  };
}

/** One compute pass of the HLSL function fn over size items (the function itself drops items past the picture: base + index >= dimsX * dimsY). */
function makePass(u, fn, bufs, name, size, { clouds = true } = {}) {
  const n = Fn(() => {
    If(instanceIndex.lessThan(size), () => { nodeObject(new PathTracePassNode({ u, bufs, fn, clouds })).toStack(); });
  })().compute(size, [64]);
  n.name = name;
  return n;
}

/** Scene-side uniforms of every pass: the ray structure and the sun disc. */
function prepareScene(renderer, scene, u) {
  scene.updateMatrixWorld();
  updateRaytracingScene(renderer, scene);
  const rt = getRTUniforms();
  // sun disc: solid angle and the cosine of its half angle from the tangent updateRaytracingScene keeps (0 = delta light)
  const t = rt.sunTanHalfAngle.value;
  u.sunCosMax.value = 1 / Math.sqrt(1 + t * t);
  u.sunOmega.value = t > 0 ? 2 * Math.PI * (1 - u.sunCosMax.value) : 0;
  u.diffuseOnly.value = scene.userData.ptDiffuseOnly ? 1 : 0;   // test hook (scene/furnace.js): drop the specular lobe, so a white furnace measures the albedo exactly
}

/**
 * @param {THREE.Renderer} renderer a NativeRenderer with ray tracing set (renderer.raytracing = { shadows: true, sunAngularSize }).
 * @param {{ width: number, height: number, maxBounces?: number, tiles?: number }} o
 * @returns {{ render(spp: number): Promise<Float32Array>, aov(): Promise<Float32Array>, present(rgba: Float32Array): Uint8Array, dispose(): void }}
 *   render: linear HDR mean radiance, rgba32float, width*height*4, row 0 = top. present: the same image through the renderer's tone mapping + sRGB output (what the realtime path draws), RGBA8.
 */
export function createPathTracer(renderer, scene, camera, { width, height, maxBounces = MAX_BOUNCES, tiles = 1 }) {
  const count = width * height;
  const tileCount = Math.ceil(count / tiles);   // pixels per dispatch
  const u = makeUniforms(width, height, maxBounces);
  const accum = instancedArray(count, 'vec4');
  const node = makePass(u, 'tsl_ptSample', [accum], 'pathtrace', tileCount);
  let aovBuf = null, aovNode = null;
  let pipeline = null, presentTex = null;

  /** Scene, ray structure and camera uniforms for the dispatches below (the same for the path pass and the AOV pass). */
  function prepare() {
    u.base.value = 0;   // a prior tiled dispatch may have thrown
    camera.updateMatrixWorld();
    prepareScene(renderer, scene, u);
    const tanY = 1 / camera.projectionMatrix.elements[5], tanX = 1 / camera.projectionMatrix.elements[0];
    const R = u.camR.value, U = u.camU.value, B = u.camB.value;
    camera.matrixWorld.extractBasis(R, U, B);
    R.multiplyScalar(tanX); U.multiplyScalar(tanY);
    u.camPos.value.setFromMatrixPosition(camera.matrixWorld);
  }

  return {
    async render(spp) {
      prepare();
      // CPU storage stays zeroed. Re-upload it for a new independent estimate, including retries.
      accum.value.needsUpdate = true;
      for (let f = 0; f < spp; f++) {
        renderer.beginFrame();   // submits the previous dispatch: long runs must not pile up in one command list (TDR)
        u.frame.value = f;
        for (let t = 0; t < tiles; t++) {   // one dispatch per tile: a single full-picture dispatch of a heavy scene outlasts the GPU watchdog (DXGI_ERROR_DEVICE_HUNG)
          if (t) renderer.beginFrame();
          u.base.value = t * tileCount;
          renderer.compute(node);
        }
      }
      u.base.value = 0;
      const sum = new Float32Array(await renderer.getArrayBufferAsync(accum.value));
      const mean = new Float32Array(count * 4);
      for (let i = 0; i < count; i++) {
        const n = sum[i * 4 + 3];
        if (n !== spp) throw new Error(`pathtrace: pixel ${i} accumulated ${n} of ${spp} samples (a dispatch was dropped)`);   // every sample adds exactly 1 (a NaN radiance adds 0 + 1), so any other count is a lost dispatch, not a dark pixel
        mean[i * 4] = sum[i * 4] / n; mean[i * 4 + 1] = sum[i * 4 + 1] / n; mean[i * 4 + 2] = sum[i * 4 + 2] / n; mean[i * 4 + 3] = 1;
      }
      return mean;
    },
    /** Geometry of the camera's picture for region analysis: Float32Array width*height*12, row 0 = top, per pixel [pos.xyz, hit], [normal.xyz, sun visibility], [up distance, 0, 0, 0] (see tsl_ptAov). */
    async aov() {
      prepare();
      aovBuf ||= instancedArray(count * 3, 'vec4');
      aovNode ||= makePass(u, 'tsl_ptAov', [aovBuf], 'pathtrace-aov', count);
      renderer.beginFrame();
      renderer.compute(aovNode);
      return new Float32Array(await renderer.getArrayBufferAsync(aovBuf.value));
    },
    present(rgba) {
      // the image goes through a plain RenderPipeline: its output transform applies renderer.toneMapping / exposure and the sRGB encode, exactly like the realtime pipeline's last step
      const data = new Float32Array(rgba);   // the pipeline's full-screen sample puts texture row 0 at the top of the picture
      presentTex?.dispose();
      presentTex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.FloatType);
      presentTex.minFilter = presentTex.magFilter = THREE.NearestFilter;
      presentTex.generateMipmaps = false;
      presentTex.needsUpdate = true;
      pipeline ||= new RenderPipeline(renderer);
      pipeline.outputNode = texture(presentTex);
      pipeline.needsUpdate = true;
      renderer.beginFrame();
      pipeline.render();
      return renderer.readPixels();
    },
    dispose() {
      node.dispose(); accum.value.dispose();
      aovNode?.dispose(); aovBuf?.value.dispose();
      pipeline?.dispose(); presentTex?.dispose();
    },
  };
}

/**
 * Texel mode of the same integrator (tsl_ptTexel): the indirect irradiance arriving at given surface points, split by source, for a light map bake.
 * @param {THREE.Renderer} renderer a NativeRenderer with ray tracing set (as createPathTracer).
 * @param {{ gbuffer: Float32Array, maxBounces?: number, eps?: number, tMax?: number, tile?: number }} o tile: texels per dispatch; eps: ray start offset along the normal (m), tMax: longest ray (m); gbuffer: two vec4 per texel, [position, valid 0|1], [geometric normal, 0] (texel count = length / 8).
 * @returns {{ render(spp: number, muteEmission?: boolean): Promise<{ sun: Float32Array, sky: Float32Array, local: Float32Array, back: Float32Array, rays: number }>, load(gbuffer: Float32Array): void, dispose(): void }}
 *   render starts its sums at 0 each time. load swaps in another G-buffer of the same page (another jitter: the same valid texels, other sample points), so a bake keeps one
 *   tracer (two storage buffers and one compute pass) per page for all its passes. dispose frees the buffers and the pass: native storage buffers are only released through it.
 *   sun / sky / local: irradiance E (W/m^2 in the scene's light units, PI * mean incoming radiance), rgb per texel (0 on invalid texels); back: share of first segments that met a
 *   back face; rays: rays traced in all (hit + shadow rays).
 */
export function createTexelTracer(renderer, scene, { gbuffer, maxBounces = MAX_BOUNCES, eps = 0.01, tMax = 1e4, tile = 65536 }) {
  const total = gbuffer.length / 8;
  // Only the valid texels are dispatched: a page is mostly padding between charts and the gutter, and an empty thread still costs its dispatch (a sparse page ran at a tenth of the rays per second)
  const slot = [];   // page texel of every dispatched texel
  for (let i = 0; i < total; i++) if (gbuffer[i * 8 + 3] > 0.5) slot.push(i);
  const count = Math.max(1, slot.length), packed = new Float32Array(count * 8);
  const pack = gb => slot.forEach((t, k) => packed.set(gb.subarray(t * 8, t * 8 + 8), k * 8));
  pack(gbuffer);
  const TILE = tile;   // texels per dispatch: a whole 2048^2 page in one dispatch would outlast the GPU watchdog (DXGI_ERROR_DEVICE_HUNG), as the path tracer's tiles; a heavy scene (a villa's textures and triangles) needs fewer
  const tiles = Math.ceil(count / TILE), tileCount = Math.min(count, TILE);
  const u = makeUniforms(count, 1, maxBounces);
  u.eps.value = eps; u.tMax.value = tMax;   // a bake far from the origin or over a big world scales both with the scene (design B7)
  const g = instancedArray(packed, 'vec4'), acc = instancedArray(count * 3, 'vec4');
  // no cloud shadow in a bake: the clouds drift, a light map would keep one moment of them; the texel's direct sun stays realtime, with the patch on screen
  const node = makePass(u, 'tsl_ptTexel', [g, acc], 'pathtrace-texel', tileCount, { clouds: false });
  return {
    load(gb) {
      // the dispatch list and the pass size were made from the first G-buffer's valid texels: validity is the texel centre's (rasterTexels), so every jitter of a page has the same
      if (gb.length !== gbuffer.length) throw new Error('texel tracer: load() takes a G-buffer of the same page');
      let n = 0; for (let i = 0; i < total; i++) if (gb[i * 8 + 3] > 0.5 && slot[n++] !== i) throw new Error('texel tracer: load() takes a G-buffer with the same valid texels');
      if (n !== slot.length) throw new Error('texel tracer: load() takes a G-buffer with the same valid texels');
      pack(gb); g.value.needsUpdate = true;
    },
    async render(spp, muteEmission = false) {
      u.muteEmission.value = muteEmission ? 1 : 0;
      const t0 = performance.now();
      acc.value.needsUpdate = true;   // its CPU copy is never written: uploading it again starts the sums at 0
      prepareScene(renderer, scene, u);
      for (let f = 0; f < spp; f++) {
        u.frame.value = f;
        for (let t = 0; t < tiles; t++) {
          renderer.beginFrame();   // one submit per dispatch (TDR, as createPathTracer)
          u.base.value = t * TILE;
          renderer.compute(node);
        }
      }
      u.base.value = 0;
      const sum = new Float32Array(await renderer.getArrayBufferAsync(acc.value));
      const seconds = (performance.now() - t0) / 1000;   // dispatches and the read-back that waits for them: the GPU's time, none of the page's CPU work
      const sun = new Float32Array(total * 3), sky = new Float32Array(total * 3), local = new Float32Array(total * 3), back = new Float32Array(total);
      let rays = 0;
      for (let k = 0; k < slot.length; k++) {
        const o = k * 12, n = sum[o + 3], i = slot[k];
        if (n !== spp) throw new Error(`texel tracer: texel ${i} accumulated ${n} of ${spp} samples (a dispatch was dropped)`);
        const w = Math.PI / n;   // cosine-weighted sampling: E = PI * mean L_in
        for (let c = 0; c < 3; c++) { sun[i * 3 + c] = sum[o + c] * w; sky[i * 3 + c] = sum[o + 4 + c] * w; local[i * 3 + c] = sum[o + 8 + c] * w; }
        back[i] = sum[o + 7] / n;
        rays += sum[o + 11];
      }
      return { sun, sky, local, back, rays, seconds };
    },
    dispose() { node.dispose(); g.value.dispose(); acc.value.dispose(); },
  };
}
