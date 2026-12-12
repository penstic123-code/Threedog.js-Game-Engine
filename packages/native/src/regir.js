// ReGIR grid (Boksansky, Jukarainen, Wyman, "Rendering Many Lights with Grid-Based Reservoirs", Ray Tracing Gems II ch. 23): a world-space grid of
// REGIR_DIMS cells around the camera, each holding `slots` light samples, every one a small RIS reservoir over light draws weighted by how much the
// light can give anywhere in (and half a cell around) that cell. Readers (ReSTIR's one-frame reservoir for pixels without history, hit shading's RIS) draw from the cell around a point
// instead of from the whole scene: candidates that already favour nearby lights (rtNodes.js _rtGridCandidate).
// Two compute passes, recorded by the owner right after the light list upload, before anything reads the grid:
//   regir.presample  RG_TILES tiles of RG_TILE_SIZE alias-table draws each, copied into compact 32-byte records (position, cutoff, luminance, decay, index, pdf)
//   regir.build      one thread per slot: RIS over `cand` draws from one tile (the same tile for a run of 64 cells), keeps one light
// Why tiles (RTXDI's presampled light tiles): drawing straight from the alias table costs two random reads per candidate across the whole light list, and
// with millions of candidates per frame the build was bound by that traffic (1.8 ms at 50,000 lights, high tier, before tiles). The build now reads
// 32 KB tiles that stay in cache. Each tile entry is an independent alias draw, so every candidate still has the alias pdf as its marginal pdf:
// the candidates of a slot are correlated, but RIS's contribution weight only needs each candidate's marginal pdf to stay unbiased.
// This file: the HLSL, the two compute nodes and the JS helpers. The owner is the ray scene sync (raytracing.js): it holds the buffers, decides each frame
// whether the grid is on and places it. Only point and spot lights go in (the alias table gives directional lights weight 0).
// shortcut: the grid is built from scratch every frame (no 8-frame temporal history as in the paper); add it if grid noise becomes the problem
// three/src paths, not 'three/tsl': raytracing.js imports this file statically, and bin/shot.mjs imports raytracing.js before register.js has mapped
// 'three/tsl' onto src (three-src-hooks.mjs), which would leave this file with the bundled copy and its own TSL stack.
import { Node, CodeNode } from 'three/src/nodes/Nodes.js';
import { nodeObject, Fn, If } from 'three/src/nodes/tsl/TSLCore.js';
import { uniform } from 'three/src/nodes/core/UniformNode.js';
import { instancedArray } from 'three/src/nodes/accessors/Arrays.js';
import { instanceIndex } from 'three/src/nodes/core/IndexNode.js';
import { emitRTCall, rtSceneArg, getRTUniforms, REGIR_DIMS } from './rtNodes.js';

export const REGIR_CELLS = REGIR_DIMS[0] * REGIR_DIMS[1] * REGIR_DIMS[2];
// Quality's 'auto' turns the grid on above this many local lights. Hit shading adds up to exactMax (8) local lights one by one and only past that draws
// candidates (the grid's readers), so with 8 or fewer nothing would read the grid. Above it the grid paid at every count measured (17 .. 16384 lights,
// manylights, high): single-frame relative MSE 2 to 6 times lower for about +0.45 ms of GPU, so the threshold is that boundary, not a cost / benefit crossing.
export const REGIR_MIN_LIGHTS = 8;
// light draws per slot when the grid is built (the paper's default)
export const REGIR_BUILD_CAND = 8;
// presampled tiles: count x size alias draws per frame (RTXDI's defaults); slots per cell must be a multiple of the build's 64-thread groups (128 / 256 / 512 are)
const TILES = 128, TILE_SIZE = 1024;
const SLOT_BYTES = 8;   // uint2: light index + 1 (0 = empty), asuint(W)
const NO_CUTOFF_REACH = 50;   // metres: a light without a cutoff distance counts as reaching this far when the cell size is chosen

// The HLSL statements of _rgCellFalloff are mirrored line by line in examples/regir-cell-check.mjs (CPU, 10^6 random lights / cells / points):
// keep the two in step.
const HLSL_REGIR_SRC = `static const uint RG_TILES = ${TILES}u, RG_TILE_SIZE = ${TILE_SIZE}u;

// How much a light can give anywhere in a grid cell, per unit luminance: window(d) / max(d, rmin)^decay, d = the light's distance to the cell's box
// [bmin, bmax]; the target function is luminance times this. The box is the cell grown by half a cell (+1e-4 m against rounding) on every side: a reader
// jitters its point by up to half a cell before picking the cell (_rtGridCandidate), so the point it shades lies inside this box with 1e-4 m to spare,
// d < |light - point|, and the window only falls with distance, so every light with _rtLightIn > 0 at the point (|light - point| < R) gets a target > 0 here:
// the grid's samples cover everything the pixel's own target can see (RIS stays unbiased). rmin (half a cell) keeps lights inside the box from dividing
// by 0; the spot cone is left out (a wider target, never a narrower one).
// The window is _rtLightIn's cutoff window (1 - (d/R)^4)^2, both 0 exactly from d = R on; worked on squared distances (invR2 = 1 / R^2, 0 = no cutoff;
// halfDecay = decay / 2) so the many out-of-reach candidates cost no square root, power or division.
float _rgCellFalloff( float3 y, float invR2, float halfDecay, float3 bmin, float3 bmax, float rmin2 ) {
\tfloat3 e = max( max( bmin - y, y - bmax ), 0.0 );
\tfloat d2 = dot( e, e );
\tfloat q = d2 * invR2;
\tif ( q >= 1.0 ) return 0.0;
\tfloat t = 1.0 - q * q;
\treturn t * t / pow( max( d2, rmin2 ), halfDecay );
}

// Pass 1: tile entry i = one alias draw, as two uint4: (position, 1 / cutoff^2) and (luminance, decay / 2, light index + 1, luminance / pdf);
// index 0 = no light (a weight-0 draw).
void tsl_rgPresample( _RTScene s, uint i, uint frame, RWStructuredBuffer<uint4> tiles ) {
\tuint seed = _rtPcg( _rtPcg( i + 0x68E31DA4u ) ^ _rtPcg( frame * 4u + 3u ) );
\tfloat u0 = _rtRand( seed );
\tfloat u1 = _rtRand( seed );
\tfloat pdf;
\tuint y = _rtPickAlias( s.aliasIdx, 0u, s.lightTotal, float2( u0, u1 ), pdf );
\tuint4 a = uint4( 0u, 0u, 0u, 0u ), b = uint4( 0u, 0u, 0u, 0u );
\tif ( pdf > 0.0 ) {
\t\tStructuredBuffer<_RTLight> lights = ResourceDescriptorHeap[s.lights];
\t\t_RTLight l = lights[y];
\t\tfloat R = l.colorDist.w, lum = _rtLum( l.colorDist.rgb );
\t\ta = uint4( asuint( l.posType.xyz ), asuint( R > 0.0 ? 1.0 / ( R * R ) : 0.0 ) );
\t\tb = uint4( asuint( lum ), asuint( 0.5 * l.misc.x ), y + 1u, asuint( lum / pdf ) );
\t}
\ttiles[i * 2u] = a;
\ttiles[i * 2u + 1u] = b;
}

// Pass 2: one thread per slot of the cells x slots in use this tier (thread i = cell i / slots, slot i % slots), written at cell * stride + slot.
// The tiles are read through their SRV (heap index tilesIdx), not the UAV the presample wrote: UAV reads skip the GPU's L1 cache, and the build reads
// each tile entry many times (through the UAV it measured 1.0 ms at high tier, 50,000 lights, 0.3 ms through the SRV). Each run of 64 neighbouring cells
// shares one tile, picked per run and frame, so the few tiles in use at a time stay in cache (one tile per 64-thread group measured 1.07 ms, one per
// cell's 64 slots 0.61 ms); RIS over cand uniform draws from it keeps one light.
// Stored W = wsum / (cand * target(kept)), the unbiased contribution weight readers use as 1 / pdf. No draw lit the cell (all out of reach): the slot is
// empty (0) and a reader that picks it gets no candidate, counted in its M like any miss.
void tsl_rgBuild( _RTScene s, uint i, uint cand, uint frame, uint tilesIdx, RWStructuredBuffer<uint2> grid ) {
	StructuredBuffer<uint4> tiles = ResourceDescriptorHeap[tilesIdx];
\tuint cell = i / s.gridSlots, k = i - cell * s.gridSlots;
\tuint3 c = uint3( cell % RT_GRID_DIMS.x, ( cell / RT_GRID_DIMS.x ) % RT_GRID_DIMS.y, cell / ( RT_GRID_DIMS.x * RT_GRID_DIMS.y ) );
\tfloat h = 0.5 * s.gridCell;
\tfloat3 bmin = s.gridOrigin + float3( c ) * s.gridCell - ( h + 1e-4 );
\tfloat3 bmax = s.gridOrigin + float3( c + 1u ) * s.gridCell + ( h + 1e-4 );
\tuint tile = _rtPcg( ( cell >> 6u ) ^ _rtPcg( frame + 0xB5297A4Du ) ) % RG_TILES;
\tuint seed = _rtPcg( i ^ _rtPcg( frame * 4u + 3u ) );
\tfloat wsum = 0.0, phatSel = 0.0;
\tuint ySel = 0u;
\tfor ( uint n = 0u; n < cand; n++ ) {
\t\tuint e = ( tile * RG_TILE_SIZE + min( uint( _rtRand( seed ) * float( RG_TILE_SIZE ) ), RG_TILE_SIZE - 1u ) ) * 2u;
\t\tuint4 b = tiles[e + 1u];
\t\tif ( b.z == 0u ) continue;
\t\tuint4 a = tiles[e];
\t\tfloat g = _rgCellFalloff( asfloat( a.xyz ), asfloat( a.w ), asfloat( b.y ), bmin, bmax, h * h );
\t\tif ( g <= 0.0 ) continue;   // out of reach: weight 0, still one of the cand draws in M
\t\tfloat w = asfloat( b.w ) * g;   // target / pdf
\t\twsum += w;
\t\tif ( _rtRand( seed ) * wsum < w ) { ySel = b.z; phatSel = asfloat( b.x ) * g; }
\t}
\tuint2 v = uint2( 0u, 0u );
\tif ( ySel != 0u && phatSel > 0.0 ) v = uint2( ySel, asuint( wsum / ( float( cand ) * phatSel ) ) );
\tgrid[cell * s.gridStride + k] = v;
}`;

const _code = new CodeNode(HLSL_REGIR_SRC);

class RegirPassNode extends Node {
  constructor(kind, args) {
    super('void');
    this.kind = kind;
    this.args = args;   // not called 'p' (nor r / s / t): on a TSL node those names are swizzles
  }
  generate(builder) {
    const a = this.args, b = (n, t) => n.build(builder, t);
    return emitRTCall(builder, this, _code, () => {
      const head = `${rtSceneArg(builder)}, ${b(instanceIndex, 'uint')}`, frame = b(getRTUniforms().frameIndex, 'uint');
      return this.kind === 'presample'
        ? `tsl_rgPresample( ${head}, ${frame}, ${b(a.tiles, 'property')} )`
        : `tsl_rgBuild( ${head}, ${b(a.cand, 'uint')}, ${frame}, ${b(a.tilesIdx, 'uint')}, ${b(a.grid, 'property')} )`;
    });
  }
}

/** The grid's GPU side for `maxSlots` slots per cell (the best tier's count, so a tier switch only changes how many are used): the slot buffer, the tile
 *  buffer, the compute nodes 'regir.presample' and 'regir.build' and their uniforms. The owner (raytracing.js) calls setSlots, then records `nodes` in order
 *  once the light list is uploaded. The buffers are three's storage attributes: the renderer's attribute cache frees them with the renderer
 *  (freeing them here as well would release them twice). */
export function createRegirGrid(maxSlots) {
  const grid = instancedArray(REGIR_CELLS * maxSlots, 'uvec2');
  const tiles = instancedArray(TILES * TILE_SIZE * 2, 'uvec4');
  const u = { cand: uniform(REGIR_BUILD_CAND, 'uint'), count: uniform(0, 'uint'), tilesIdx: uniform(0, 'uint') };
  const presample = Fn(() => { nodeObject(new RegirPassNode('presample', { tiles })).toStack(); })().compute(TILES * TILE_SIZE, [64]);
  presample.name = 'regir.presample';
  const build = Fn(() => {
    If(instanceIndex.lessThan(u.count), () => { nodeObject(new RegirPassNode('build', { cand: u.cand, tilesIdx: u.tilesIdx, grid })).toStack(); });
  })().compute(REGIR_CELLS * maxSlots, [64]);
  build.name = 'regir.build';   // describe().frame's pass names
  return {
    maxSlots, grid, nodes: [presample, build], u, heapIdx: 0,
    /** The bindless heap index readers load the slots through: an SRV view of the buffer the build writes through its UAV binding (the render graph puts
     *  the UAV -> SRV barrier in, addon graph.cpp rgIndirectRefs); the tiles get the same for the build. The buffers are made here on first use, so the views
     *  exist before the first pass ran. */
    heapIndex(backend, native) {
      if (!this.heapIdx) {
        const view = (attr, stride) => { backend.createStorageAttribute(attr); return native.getHeapIndex(backend._storageView(attr, { readOnly: true, elemStride: stride })); };
        this.heapIdx = view(grid.value, SLOT_BYTES);
        u.tilesIdx.value = view(tiles.value, 16);
      }
      return this.heapIdx;
    },
    /** Threads the build runs this frame (one per slot in use). */
    setSlots(slots) { u.count.value = REGIR_CELLS * slots; build.count = REGIR_CELLS * slots; },
  };
}

/** Cell size from the light list: half the median cutoff distance of the local lights (no cutoff = NO_CUTOFF_REACH), clamped to 0.5..8 m. Cells smaller than
 *  a light's reach are what lets a cell tell near lights from far ones; half the typical reach keeps a few cells inside each light's range.
 *  Initial rule, to be calibrated. `raw` = the store's 16-float records, `n` of them, `dirCount` directional ones first (lightStore.js). */
export function regirCellSize(raw, n, dirCount) {
  const k = n - dirCount;
  if (k <= 0) return 4;
  const r = new Float32Array(k);
  for (let i = 0; i < k; i++) { const v = raw[(dirCount + i) * 16 + 7]; r[i] = v > 0 ? v : NO_CUTOFF_REACH; }
  r.sort();
  const median = k % 2 ? r[(k - 1) / 2] : (r[k / 2 - 1] + r[k / 2]) / 2;
  return Math.min(8, Math.max(0.5, median / 2));
}

/** Grid corner for a camera at `cam` (Vector3): snapped to whole cells in world space, so the cells do not slide as the camera moves (paper 23.4.1),
 *  and centred on the camera's cell. Written into `out`. */
export function regirOrigin(cam, cell, out) {
  return out.set(
    Math.floor(cam.x / cell) * cell - REGIR_DIMS[0] / 2 * cell,
    Math.floor(cam.y / cell) * cell - REGIR_DIMS[1] / 2 * cell,
    Math.floor(cam.z / cell) * cell - REGIR_DIMS[2] / 2 * cell,
  );
}
