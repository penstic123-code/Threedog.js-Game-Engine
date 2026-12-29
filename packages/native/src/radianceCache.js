// Surface-hashed radiance cache: the light past the bounces the per-pixel GI traces itself (rtGI's last hit: bounce 2 on; reflected hits whose lobe covers more than a cell, the second hit of the others), the same algorithm on
// every tier of the ray path. Follows NVIDIA SHaRC (RTXGI SDK, "Spatially Hashed Radiance Cache", github.com/NVIDIA-RTX/SHARC, SharcCommon.h / HashGridCommon.h):
//   rc.update   sparse camera paths, one per `down` x `down` pixel tile (a random pixel in it each frame). At every path vertex the hit is put in the hash grid
//               (rtNodes.js _rcCell: position at a voxel size that grows with the camera distance, plus normal sign bits) and the light the path finds later
//               is added to the vertices before it, weighted by the throughput between them (SharcUpdateHit / SharcSetThroughput, RC_DEPTH vertices back):
//               the vertex just before by cos / pdf (its irradiance), older ones through the BSDF of the vertices between.
//               A path ends in the cache (SHaRC's cache resampling): from a random depth in [1, RC_DEPTH] on, a vertex whose cell already holds samples adds the
//               cell's value and stops. That is what carries every bounce: a cell's value already holds the bounces behind it, so frame by frame the light of
//               bounce n + 1 flows in from bounce n (the feedback SHaRC relies on).
//   rc.resolve  one thread per table slot: this frame's sum and count blend into the resolved value by sample count, older samples scaled down past
//               framesMax accumulated frames, and a slot no path reached for staleMax frames is freed (SharcResolveEntry).
// The readers (_rtRadianceCacheFind, rtNodes.js) read the resolved value of the hit's cell. Order in a frame: update, resolve, then the scene pass reads.
// What differs from SHaRC, and why: the cell stores the indirect irradiance arriving at the surface, not its whole outgoing radiance. Emission and direct light
// are credited to the vertices before, never to the vertex itself, because every reader shades the direct light of its hit exactly. Glowing meshes in the
// emitter table are the exception the other way: they are light that arrives at a vertex, so with emitNee on each vertex gets their irradiance by one
// shadow ray (rtNodes.js _rtEmitNee, as rtGI's first hop) and the path's hits on them add nothing; counted by hits, a small bright panel reached a cell only
// now and then and its light flickered through every surface that read the cell. Irradiance and not reflected
// radiance because a cell is shared by every viewer and a glossy surface reflects differently to each: each reader (and a path ending in the cache) turns it
// into the light sent towards its own view direction (rtNodes.js _rcOutgoing). The key in the table is a 32-bit check value of SHaRC's 64-bit key
// (32-bit atomics, see rtNodes.js _rcCell).
// Tiers change only precision: the cell scale (finer cells) and the update density (paths per pixel area). The table is sized from the densest tier's capped
// paths count (radianceCacheCapacity, Quality passes that tier's down), not from the window: a resize or a tier switch keeps it.
// shortcut: the fixed-point scale follows the sun's luminance (RC_RADIANCE_SCALE / sun); a scene lit only by lamps far brighter than 1 clips samples at
// 2^24 / scale per path vertex. Upgrade with a scale from the brightest light in the store when such a scene shows it.
// three/src paths, not 'three/tsl', for the same reason as regir.js (raytracing.js imports this file before register.js maps 'three/tsl').
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { nodeObject, Fn, If } from 'three/src/nodes/tsl/TSLCore.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { instancedArray } from 'three/src/nodes/accessors/Arrays.js';
import { instanceIndex } from 'three/src/nodes/core/IndexNode.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { Vector3 } from 'three/src/math/Vector3.js';
import { emitRTCall, rtSceneArg, rtEmitArg, getRTUniforms } from './rtNodes.js';

// Sizing, from measurements (examples/radiance-cache-check.mjs: a camera sweeping ~170 degrees a second through cppscene, and flying low over the 500 m
// landscape; the most live cells over 240 frames). A cell is an angular size (1 / scale of its distance), so live cells do not follow the paths count:
// four times the paths gave 1.5 to 1.9 times the cells (cppscene high 960x540 > 1.05 M, 1920x1080 1.98 M, 3840x2160 3.05 M; low 0.30 / 0.58 / 0.92 M;
// landscape high 0.35 / 0.45 / 0.52 M). So:
//   * the update paths stop growing at the tier's 1920x1080 count (RC_PATHS_REF): above it a path covers more pixels (down grows), and since a cell
//     spans the same angle at any resolution it still gets as many samples a frame as at 1080p. Before, 4K ran 518,400 paths and the dispatch cut off
//     the lower half of the picture past 3840x2160.
//   * the table is sized from that capped count, at most RC_CELLS_PER_PATH cells a path (measured 15.3 on high, 18.0 on low at the cap with the
//     sweeping camera), so it never depends on the window: a resize keeps the table and its cache. It is sized for the densest tier (Quality's
//     tableDown), not per tier: a table per tier (low 106 MB, medium 189 MB, high 420 MB) rebuilt on every switch to a tier of another density, and
//     each rebuild compiled both passes again (8 compiles and a 0.7 s hitch over a high-medium-low-medium-high walk, regir-tier-check and
//     quality --walk count them); the video-memory cap below is what protects small cards.
//   * linear probing over RC_BUCKET slots (rtNodes.js) needs the table mostly empty: a full bucket drops the cell the GPU's thread order happens to leave
//     out (two runs differ). Measured: 31.8 % full dropped 28 cells, 19.3 % and below none; RC_FILL_MAX targets a fifth.
//   * bytes are capped at RC_VRAM_SHARE of the adapter's video memory (native.queryAdapter, the source Quality's tier probe and asset streaming read):
//     past the cap the table is fuller and may drop cells, which degrades smoothly (a reader that finds nothing traces a bounce more). describe() says so.
// 4 + 16 + 16 bytes a slot (key, sums, resolved value): GPU only, the CPU copies three's storage attributes start with are freed after the upload.
const RC_PATHS_REF = [1920, 1080], RC_CELLS_PER_PATH = 18, RC_FILL_MAX = 0.2, RC_CAPACITY_STEP = 1 << 16, RC_VRAM_SHARE = 1 / 16;
const RC_SLOT_BYTES = 36;
/** The most update paths a tier with one path per down x down pixels runs: its count at RC_PATHS_REF. */
const pathsCap = down => Math.ceil(RC_PATHS_REF[0] / down) * Math.ceil(RC_PATHS_REF[1] / down);
/** Seed the same world-space cells on small views during warmup. Keep the
 *  tier's 1080p cap and return to its usual pixel cost once history builds. */
function pathTile(w, h, down, age) {
  // An empty table cannot supply a bounce anywhere. Seed it up to the tier's
  // existing path cap, then use the lighter warmup and steady-state budgets.
  const ratio = age < FRAMES_MAX ? Math.min(1, Math.sqrt(w * h / (1280 * 720))) : 1;
  let d = age === 0 ? Math.max(1, Math.floor(Math.sqrt(w * h / pathsCap(down)))) : Math.max(1, Math.round(down * ratio));
  while (Math.ceil(w / d) * Math.ceil(h / d) > pathsCap(down)) d++;
  return d;
}
/** Table slots for a tier: pathsCap(down) * RC_CELLS_PER_PATH / RC_FILL_MAX in whole RC_CAPACITY_STEP blocks, at most vramMB * RC_VRAM_SHARE. */
function radianceCacheCapacity(down, vramMB) {
  const want = Math.ceil(pathsCap(down) * RC_CELLS_PER_PATH / RC_FILL_MAX / RC_CAPACITY_STEP);
  const most = Math.floor(vramMB * 1048576 * RC_VRAM_SHARE / RC_SLOT_BYTES / RC_CAPACITY_STEP);
  return Math.max(1, vramMB > 0 ? Math.min(want, most) : want) * RC_CAPACITY_STEP;
}
// Path vertices that receive the light found later (SHARC_PROPAGATION_DEPTH: 2 with cache resampling on), and the longest update path (a cold cache, before any cell has samples).
const DEPTH = 2, MAX_VERTICES = 4;
// Accumulation: samples from at most this many frames keep full weight (SHARC_ACCUMULATED_FRAME_NUM_MAX is the cap, SHaRC's samples pass a smaller value);
// a slot no path reached for this many frames is freed (SHARC_STALE_FRAME_NUM_MIN is 8; 64 keeps cells just off screen while the camera turns back).
const FRAMES_MAX = 32, STALE_MAX = 64;
// Fixed point of the atomic sums (SHaRC's radianceScale, suggested 1e3 for radiance near 1): per unit of the sun's luminance; samples are rounded stochastically, so the sum stays unbiased.
const RC_RADIANCE_SCALE = 1e5;

const HLSL_RC_SRC = `static const uint RC_DEPTH = ${DEPTH}u, RC_MAX_VERTICES = ${MAX_VERTICES}u, RC_NONE = 0xFFFFFFFFu;
// The reach of an update path's rays and of its NEE alike (_rtEmitNee's tMax): a hit on a table emitter adds nothing at any distance, so NEE must reach as far
static const float RC_REACH = 1e4;

struct _RCFrame {
\tuint frame; uint dimsX; uint dimsY; uint down; float radScale;
\tfloat3 camR; float3 camU; float3 camB; float3 projection;   // camR / camU already scaled by tan( fov / 2 ) ( and aspect ), as the path tracer's
};

_RCFrame _rcMakeFrame( uint frame, uint dimsX, uint dimsY, uint down, float radScale, float3 camR, float3 camU, float3 camB, float3 projection ) {
\t_RCFrame f;
\tf.frame = frame; f.dimsX = dimsX; f.dimsY = dimsY; f.down = down; f.radScale = radScale; f.camR = camR; f.camU = camU; f.camB = camB; f.projection = projection;
\treturn f;
}

// The slot of a cell, put in the table if it is not there yet (compare-exchange over the bucket); RC_NONE when the bucket is full.
// First a look over the whole bucket: resolve frees stale slots, so a hole can open before a key that is already further on; the compare-exchange alone
// (SHaRC's HashMapInsert) would stop at that hole and put the key in a second time. Which of the two copies a path then fed and a reader found depended on
// the order the GPU ran the threads in, so two runs of the same frames gave different pictures. With the look first a key has one slot: a key already
// in the table was there before this dispatch (slots are freed only in resolve), and a new one is claimed by the first empty slot in bucket order, which
// every thread inserting it reaches in the same order. Where a new key lands still follows thread order, but nothing reads the slot's position.
uint _rcInsert( RWStructuredBuffer<uint> keys, uint base, uint check ) {
\tfor ( uint j = 0u; j < RC_BUCKET; j++ ) if ( keys[base + j] == check ) return base + j;
\tfor ( uint i = 0u; i < RC_BUCKET; i++ ) {
\t\tuint prev;
\t\tInterlockedCompareExchange( keys[base + i], 0u, check, prev );
\t\tif ( prev == 0u || prev == check ) return base + i;
\t}
\treturn RC_NONE;
}

// Radiance L * weight into a slot's sum (fixed point, rounded stochastically; one channel per word, clamped below 2^24 per add).
void _rcAdd( RWStructuredBuffer<uint> accum, uint slot, float3 L, float scale, inout uint seed ) {
\tfloat3 x = min( max( L, 0.0 ) * scale, 16777215.0 ) + float3( _rtRand( seed ), _rtRand( seed ), _rtRand( seed ) );
\tuint3 v = uint3( x );
\tif ( v.x != 0u ) InterlockedAdd( accum[slot * 4u], v.x );
\tif ( v.y != 0u ) InterlockedAdd( accum[slot * 4u + 1u], v.y );
\tif ( v.z != 0u ) InterlockedAdd( accum[slot * 4u + 2u], v.z );
}

// The update path's next direction: half the time cosine-weighted, half the time the surface's BSDF (_rtBsdfSample), with the density of that mixture. Why
// both: the vertex's own entry estimates irradiance (cos / pdf), which needs a density over the whole hemisphere (a metal's BSDF draws only its specular lobe),
// and the vertices before it need the light this one reflects (brdf * cos / pdf), which a glossy lobe's own sampling keeps bounded. Either weight stays below
// twice what its own strategy alone gives; the expected values do not depend on the split.
bool _rcSampleDir( _RTHit h, float4 u, out float3 L, out float pdf ) {
\tpdf = 0.0;
\tif ( u.x < 0.5 ) L = _rtCosineDir( h.N, u.zw );
\telse if ( ! _rtBsdfSample( h, u.yzw, L ) ) return false;
\tfloat ndl = dot( h.N, L );
\tif ( ndl <= 0.0 ) return false;
\tpdf = 0.5 * ndl * 0.31830989 + 0.5 * _rtBsdfPdf( h, L );
\treturn pdf > 1e-8;
}

void tsl_rcUpdate( _RTScene s, _RTEmit emit, _RCFrame f, uint i, RWStructuredBuffer<uint> keys, RWStructuredBuffer<uint> accum, RWStructuredBuffer<uint> stats ) {
\tuint tx = ( f.dimsX + f.down - 1u ) / f.down, ty = ( f.dimsY + f.down - 1u ) / f.down;
\tif ( i >= tx * ty || s.rcCap <= RC_BUCKET ) return;
\tuint seed = _rtPcg( i ^ _rtPcg( f.frame * 2654435761u + 0x3C6EF372u ) );
\tfloat2 px = ( float2( float( i % tx ), float( i / tx ) ) + float2( _rtRand( seed ), _rtRand( seed ) ) ) * float( f.down );
\tfloat2 ndc = float2( px.x / float( f.dimsX ) * 2.0 - 1.0, 1.0 - px.y / float( f.dimsY ) * 2.0 );
\tfloat2 plane = ndc + f.projection.xy;
\tfloat3 delta = f.camR * plane.x + f.camU * plane.y;
\tbool ortho = f.projection.z != 0.0;
\tfloat3 dir = ortho ? -f.camB : normalize( delta - f.camB );
\tfloat3 org = ortho ? s.rcCam + delta : s.rcCam;
\tStructuredBuffer<uint4> vals = ResourceDescriptorHeap[s.rcVals];
\t// the vertices behind the current one, newest first: their slot and the throughput from each of them to the current vertex
\tuint slot[RC_DEPTH];
\tfloat3 w[RC_DEPTH];
\tfor ( uint k = 0u; k < RC_DEPTH; k++ ) { slot[k] = RC_NONE; w[k] = float3( 0.0, 0.0, 0.0 ); }
\tuint resampleAt = uint( round( lerp( 1.0, float( RC_DEPTH ), _rtRand( seed ) ) ) );
\tfor ( uint b = 0u; b < RC_MAX_VERTICES; b++ ) {
\t\t_RTHit h;
\t\tfloat3 L;
\t\tbool stop = false, endsInCache = false;
\t\tuint here = RC_NONE;
\t\tfloat3 Enee = float3( 0.0, 0.0, 0.0 );
\t\tif ( ! _rtTraceHit( s, org, dir, 0.001, RC_REACH, float2( 0.0, 0.0 ), h ) ) { L = _rtSky( s, dir ); stop = true; }
\t\telse {
\t\t\t// emitters in the table reach every vertex by next-event estimation below (as rtGI's first hop does), so a hit on one adds no emission
\t\t\tif ( emit.on && h.emitReg ) h.emissive = float3( 0.0, 0.0, 0.0 );
\t\t\tL = h.emissive + _rtDirectRadiance( s, h, seed );
\t\t\tuint base, check;
\t\t\t// a full bucket drops the cell (the picture degrades smoothly: a reader that finds nothing traces a bounce more), but which cell is dropped follows
\t\t\t// the GPU's thread order, so two runs of the same frames differ: stats[0] counts the drops, for the checks that hold it at 0
\t\t\tif ( _rcCell( s, h.pos, h.N, base, check ) ) { here = _rcInsert( keys, base, check ); if ( here == RC_NONE ) InterlockedAdd( stats[0], 1u ); }
\t\t\tbool lastVertex = b + 1u == RC_MAX_VERTICES;
\t\t\tif ( here != RC_NONE ) {
\t\t\t\tuint4 v = vals[here];
\t\t\t\tbool warm = ( v.w & 0xFFFFu ) != 0u;
\t\t\t\t// end the path in the cache: the cell's value stands for every bounce behind this vertex
\t\t\t\tif ( lastVertex || ( warm && b >= resampleAt ) ) { if ( warm ) L += _rcOutgoing( h, asfloat( v.xyz ) ); stop = true; endsInCache = warm; }
\t\t\t} else stop = lastVertex;
\t\t\t// the emitters' light at this vertex by one shadow ray (_rtEmitNee): its irradiance is this vertex's own sample (added once the vertex joins the
\t\t\t// history), and the light it reflects towards the vertices before goes into L. Not where the path ends in a warm cell: that cell already holds it.
\t\t\tif ( emit.on && ! endsInCache ) {
\t\t\t\tfloat3 wi;
\t\t\t\tEnee = _rtEmitNee( s, emit, h.pos + h.N * 0.01, h.N, RC_REACH, seed, wi );
\t\t\t\tfloat cosR = dot( h.N, wi );
\t\t\t\tif ( cosR > 0.0 ) L += _rtBrdfCos( h, wi ) * ( Enee / cosR );   // the same sample's Le G / pdf times the BSDF
\t\t\t}
\t\t}
\t\tfor ( uint k = 0u; k < RC_DEPTH; k++ ) if ( slot[k] != RC_NONE ) _rcAdd( accum, slot[k], L * w[k], f.radScale, seed );
\t\tif ( stop ) break;
\t\t// this vertex joins the history with one sample (the light credited to it from here on is the irradiance arriving from the rest of the scene)
\t\tfor ( uint k = RC_DEPTH - 1u; k > 0u; k-- ) { slot[k] = slot[k - 1u]; w[k] = w[k - 1u]; }
\t\tslot[0] = here; w[0] = float3( 1.0, 1.0, 1.0 );
\t\tif ( here != RC_NONE ) { InterlockedAdd( accum[here * 4u + 3u], 1u ); _rcAdd( accum, here, Enee, f.radScale, seed ); }
\t\tfloat3 nd;
\t\tfloat pdf;
\t\tif ( ! _rcSampleDir( h, float4( _rtRand( seed ), _rtRand( seed ), _rtRand( seed ), _rtRand( seed ) ), nd, pdf ) ) break;
\t\t// this vertex's own entry weighs what arrives by cos / pdf (irradiance); the vertices before it receive the light this one reflects towards them (brdf * cos / pdf)
\t\tw[0] *= saturate( dot( h.N, nd ) ) / pdf;
\t\tfloat3 T = _rtBrdfCos( h, nd ) / pdf;
\t\tfor ( uint k = 1u; k < RC_DEPTH; k++ ) w[k] *= T;
\t\torg = h.pos + h.N * 0.01;
\t\tdir = nd;
\t}
}

void tsl_rcResolve( uint i, uint cap, uint clear, float radScale, uint framesMax, uint staleMax,
\tRWStructuredBuffer<uint> keys, RWStructuredBuffer<uint> accum, RWStructuredBuffer<uint4> vals ) {
\tif ( i >= cap ) return;
\t// An empty slot has nothing to resolve: no update path wrote it (a path inserts the key before it adds to the sums). Most slots are empty, so this one
\t// 4-byte read is all most threads do; the sums are read and zeroed only where a path counted a sample this frame.
\tif ( keys[i] == 0u ) return;
\tuint a = i * 4u;
\tuint n = accum[a + 3u];
\tif ( clear != 0u ) {
\t\tkeys[i] = 0u; vals[i] = uint4( 0u, 0u, 0u, 0u );
\t\tif ( n != 0u ) { accum[a] = 0u; accum[a + 1u] = 0u; accum[a + 2u] = 0u; accum[a + 3u] = 0u; }
\t\treturn;
\t}
\tuint4 v = vals[i];
\tuint np = v.w & 0xFFFFu, frames = ( v.w >> 16u ) & 0xFFu, stale = v.w >> 24u;
\t// a slot gets sums only from a path vertex that also counted a sample in it (tsl_rcUpdate), so n == 0 means its sums are 0 too
\tif ( n == 0u ) {
\t\tstale++;
\t\tif ( stale >= staleMax ) { keys[i] = 0u; vals[i] = uint4( 0u, 0u, 0u, 0u ); return; }
\t\tvals[i].w = np | ( frames << 16u ) | ( stale << 24u );
\t\treturn;
\t}
\tfloat3 sum = float3( float( accum[a] ), float( accum[a + 1u] ), float( accum[a + 2u] ) ) / radScale;
\taccum[a] = 0u; accum[a + 1u] = 0u; accum[a + 2u] = 0u; accum[a + 3u] = 0u;
\tfloat prev = float( np );
\tframes++;
\tif ( frames > framesMax ) { prev *= float( framesMax ) / float( frames ); frames = framesMax; }
\tfloat total = prev + float( n );
\tfloat3 r = ( asfloat( v.xyz ) * prev + sum ) / total;
\tvals[i] = uint4( asuint( r ), uint( clamp( total, 1.0, 65535.0 ) ) | ( frames << 16u ) );
}`;

const _code = new CodeNode(HLSL_RC_SRC);

class RadianceCachePassNode extends Node {
  constructor(kind, args) {
    super('void');
    this.kind = kind;
    this.args = args;   // not 'p' / 'r' / 's' / 't': on a TSL node those names are swizzles
  }
  generate(builder) {
    const a = this.args, u = a.u, b = (n, t) => n.build(builder, t), buf = n => n.build(builder, 'property');
    return emitRTCall(builder, this, _code, () => {
      const i = b(instanceIndex, 'uint');
      if (this.kind === 'update') {
        const frame = `_rcMakeFrame( ${b(getRTUniforms().frameIndex, 'uint')}, ${b(u.dimsX, 'uint')}, ${b(u.dimsY, 'uint')}, ${b(u.down, 'uint')}, ${b(u.radScale, 'float')}, `
          + `${b(u.camR, 'vec3')}, ${b(u.camU, 'vec3')}, ${b(u.camB, 'vec3')}, ${b(u.projection, 'vec3')} )`;
        return `tsl_rcUpdate( ${rtSceneArg(builder)}, ${rtEmitArg(builder)}, ${frame}, ${i}, ${buf(a.keys)}, ${buf(a.accum)}, ${buf(a.stats)} )`;
      }
      return `tsl_rcResolve( ${i}, ${b(u.cap, 'uint')}, ${b(u.clear, 'uint')}, ${b(u.radScale, 'float')}, ${b(u.framesMax, 'uint')}, ${b(u.staleMax, 'uint')}, ${buf(a.keys)}, ${buf(a.accum)}, ${buf(a.vals)} )`;
    });
  }
}

const _size = new Vector2();

/** One table of the cache: key, sum and resolved buffers of capacity slots and their clear, update and resolve passes. */
function createTable(capacity, maxPaths, u) {
  const keys = instancedArray(capacity, 'uint');
  const accum = instancedArray(capacity * 4, 'uint');
  const vals = instancedArray(capacity, 'uvec4');
  const stats = instancedArray(4, 'uint');   // [0] cells dropped at a full bucket since the table was built (tsl_rcUpdate)
  const args = { u, keys, accum, vals, stats };
  const update = Fn(() => {
    If(instanceIndex.lessThan(u.count), () => { nodeObject(new RadianceCachePassNode('update', args)).toStack(); });
  })().compute(maxPaths, [64]);
  update.name = 'rc.update';   // describe().frame's pass names
  // Two dispatches can be recorded in one frame. Keep their uniform bindings distinct.
  const resolvePass = clear => {
    const passArgs = { ...args, u: { ...u, clear: uniform(clear, 'uint') } };
    const pass = Fn(() => { nodeObject(new RadianceCachePassNode('resolve', passArgs)).toStack(); })().compute(capacity, [64]);
    pass.name = clear ? 'rc.clear' : 'rc.resolve';
    return pass;
  };
  const clear = resolvePass(1), resolve = resolvePass(0);
  return {
    capacity, maxPaths, keys, accum, vals, stats, update, clear, resolve, heap: null,
    dispose() { update.dispose(); clear.dispose(); resolve.dispose(); for (const x of [keys, accum, vals, stats]) x.value.dispose(); },
  };
}

/** The cache's GPU side. The owner (the rtGI wheel, wheels/rtGI.js) hands it to Quality, which calls update() once a frame after the ray scene went up
 *  (raytracing.js updateRaytracingScene) and before the scene pass, and clear() when the lighting jumps. The table is sized once
 *  (radianceCacheCapacity: the densest tier's capped paths count, not the window, not the current tier). The buffers are three's storage attributes and the passes are compute nodes: dispose() frees both (the renderer outlives a Quality, so
 *  its attribute and pipeline caches would otherwise keep the buffers and the passes' bindings per Quality ever built).
 * @param {object} [_options] Registry context. The owner supplies cache settings at update time.
 */
export function createRadianceCache(_options = null) {
  const u = {
    cap: uniform(0, 'uint'), radScale: uniform(RC_RADIANCE_SCALE, 'float'), framesMax: uniform(FRAMES_MAX, 'uint'), staleMax: uniform(STALE_MAX, 'uint'),
    dimsX: uniform(1, 'uint'), dimsY: uniform(1, 'uint'), down: uniform(4, 'uint'), count: uniform(0, 'uint'),
    camR: uniform(new Vector3()), camU: uniform(new Vector3()), camB: uniform(new Vector3()), projection: uniform(new Vector3()),
  };
  let table = null, frames = 0, age = 0, pendingClear = false;
  const state = { scale: 0, down: 0, tile: 0, paths: 0, capped: false, clears: 0, rebuilds: 0 };

  return {
    /** Record this frame's update and resolve. levers: { scale, down } of the tier (cell scale: voxel = 2^level / scale; one path per down x down pixels).
     *  Above the tier's 1080p paths count a path covers a larger tile (pathTile). tableDown: the down of the densest tier the owner may switch to, which the
     *  table is sized for (a tier switch keeps the table and its compiled passes). */
    update(renderer, camera, { scale, down }, tableDown) {
      const backend = renderer.backend, native = backend.native;
      const rt = getRTUniforms();
      renderer.getDrawingBufferSize(_size);
      const w = Math.max(1, _size.x), h = Math.max(1, _size.y);
      const capacity = radianceCacheCapacity(tableDown, native.queryAdapter().vramMB);
      if (table?.capacity !== capacity || table.maxPaths < pathsCap(down)) {
        // Disable readers before freeing their slots, even if replacement allocation or view creation fails.
        if (table) this.dispose();
        table = createTable(capacity, pathsCap(tableDown), u);
        age = 0;
        state.capped = capacity < radianceCacheCapacity(tableDown, 0);
        u.cap.value = capacity; pendingClear = false;   // new buffers start zeroed: nothing to clear
        if (frames) state.rebuilds++;
      } else if (state.scale && state.scale !== scale && !pendingClear) {
        // Cell coordinates only identify a world-space location at the scale that wrote them.
        this.clear();
      }
      const tile = pathTile(w, h, down, age), paths = Math.ceil(w / tile) * Math.ceil(h / tile);
      if (!table.heap) {
        // SRV views for the readers (the scene pass, and the update pass reading the resolved values): the render graph puts the UAV -> SRV barriers in
        // (addon graph.cpp rgIndirectRefs), as for the ReGIR grid (regir.js heapIndex)
        table.heap = { keys: backend._storageReadIndex(table.keys.value, 4), vals: backend._storageReadIndex(table.vals.value, 16) };
      }
      rt.rcKeysIdx.value = table.heap.keys; rt.rcValsIdx.value = table.heap.vals; rt.rcCap.value = capacity; rt.rcScale.value = scale;
      rt.rcCam.value.setFromMatrixPosition(camera.matrixWorld);
      const sun = rt.sunColor.value, sunLum = 0.2126 * sun.x + 0.7152 * sun.y + 0.0722 * sun.z;
      u.radScale.value = RC_RADIANCE_SCALE / Math.max(1, sunLum);
      const p = camera.projectionMatrix.elements, ortho = camera.isOrthographicCamera;
      u.projection.value.set(ortho ? -p[12] : p[8], ortho ? -p[13] : p[9], ortho ? 1 : 0);
      camera.matrixWorld.extractBasis(u.camR.value, u.camU.value, u.camB.value);
      u.camR.value.normalize().multiplyScalar(1 / p[0]);
      u.camU.value.normalize().multiplyScalar(1 / p[5]);
      u.camB.value.normalize();
      u.dimsX.value = w; u.dimsY.value = h; u.down.value = tile;
      u.count.value = paths; table.update.count = paths;
      // Early cache entries have not seen the longer indirect paths yet.
      // Let new samples replace them quickly, then grow the history for stability.
      u.framesMax.value = Math.min(FRAMES_MAX, 1 + Math.max(0, age - FRAMES_MAX));
      // Retire invalid keys before tracing, so the scene reads fresh samples even on a lighting or tier change.
      if (pendingClear) renderer.compute(table.clear);
      renderer.compute(table.update);
      renderer.compute(table.resolve);
      if (!table.freed) {
        // the GPU buffers are the only copy (nothing writes the CPU side and readbacks name their byte count): three's storage attributes keep a CPU array as
        // large as the buffer, which doubled the table's memory. Freed once the first dispatch has uploaded them and built the passes; three's memory tally
        // keeps the size it counted at upload. The tiny stats buffer keeps its array (insertFailures reads it back by its own length).
        for (const x of [table.keys, table.accum, table.vals]) x.value.array = new Uint32Array(0);
        table.freed = true;
      }
      age++;
      pendingClear = false;
      Object.assign(state, { scale, down, tile, paths });
      frames++;
    },
    /** Empty every cell before the next update (the lighting jumped: the light in the cache belongs to the old lighting). */
    clear() { pendingClear = true; age = 0; state.clears++; },
    /** The readers see no cache (the hook returns 0) until the next update. */
    off() { getRTUniforms().rcCap.value = 0; },
    /** capacity and bytes (GPU; no CPU copy): the table built by the last update (0 before the first); capped: the video-memory cap made it smaller than its tier asks. */
    describe() { const capacity = table?.capacity ?? 0; return { capacity, bytes: capacity * RC_SLOT_BYTES, frames, ...state }; },
    /** The key buffer, for checks that read the table's fill (examples/radiance-cache-check.mjs); null before the first update. */
    keysAttribute() { return table?.keys.value ?? null; },
    /** Cells the update dropped at a full bucket since the table was built (a GPU readback, for checks: 0 keeps two runs of the same frames identical). */
    async insertFailures(renderer) { return table ? new Uint32Array(await renderer.getArrayBufferAsync(table.stats.value))[0] : 0; },
    /** Free the buffers (with their SRV views, NativeBackend.destroyAttribute via three's attribute dispose event) and the two passes' pipelines and bindings.
     *  The readers' hook is turned off first: their heap indices would point at freed slots. */
    dispose() {
      this.off();
      table?.dispose();
      table = null;
    },
  };
}
