// GI volume visibility capture (the no-ray-tracing path, called from render/gi.js): fills the distance-moment atlas and offset map that the Chebyshev weights in probeGridRead.tsl.js read.
// Two steps: 1) per probe, draw a six-face small cube of "line-of-sight distance" (face orientations as in three bake; one ArrayCamera draws 8 probes); 2) one full-screen fragment pass spreads the cube texels
// into each probe's octahedral distance tile with DDGI weights, writing (mean, mean of squares) (RG16F render target; a border texel reads the octahedral direction across the edge). Geometry only, so it runs before the SH capture; redone once after the grid moves.
// Why fragment instead of compute: WebGPU, WebGL2 and native can all draw render targets and readRenderTargetPixelsAsync, so one TSL source runs the same algorithm on all three
// (compute would need storage textures, which the WebGL2 backend lacks; there the volume could only use trilinear x backface reads and would leak through thin walls). One fragment per distance texel (border included), like three LightProbeGrid's SH projection pass.
// Backface rule (as in DDGI): a direction that sees the back of a face counts its distance at 1/5, so a probe inside a wall is suppressed by Chebyshev against every outside point, i.e. effectively disabled.
// Probe relocation (Majercik 2021 §5.1; a "ray" is a cube texel, so there are more directions than per-ray casting):
// first capture the cube at the grid centre; a fragment pass (one fragment per probe) computes a new offset from the backface ratio, nearest backface, nearest/farthest front face, and writes it to the offset map; read back to CPU, then capture at the new position;
// the positions after RELOCATE_PASSES passes are used for the distance moments, and the caller's SH capture reads the same positions (relocatedPosition). A probe that cannot leave solid is classified disabled (offset w = 1) and readers skip it; the last pass only classifies, it does not move
// (a position it moved to has no capture to verify it), and a probe still inside solid in that pass is disabled too.
// The offset map is RGBA32F: read-back must also work with readPixels on WebGL2 (RGBA/FLOAT is guaranteed with EXT_color_buffer_float; the half-float read format is implementation-defined),
// and the CPU positions (used by the SH capture) must be bit-identical to what readers see. Readers only use load on it; with Nearest filtering three gives it no sampler (WGSLNodeBuilder.isUnfilterable).
import * as THREE from 'three/webgpu';
import { Fn, If, Loop, Discard, int, ivec2, vec2, vec3, vec4, float, uniform, texture, screenCoordinate, positionView, frontFacing, length, normalize, dot, pow, min, max, select } from 'three/tsl';
import { BATCH, FACE_FORWARD, FACE_RIGHT, FACE_UP, makeCaptureCameras, placeCameras, setCaptureRange } from './probeCapture.js';
import { borrowRenderer, readLayer, maxTextureSize, copyRegion, stagedRow } from './backend.js';
import { borrowCaptureContext } from './passCompile.js';
import { DEPTH_N, DEPTH_TILE, DEPTH_SHARPNESS, probeMaxDist, octDecode } from './probeGridRead.tsl.js';
import { encodeWNode, decodeWNode, encodeW } from './giCover.js';
import { FREE_DIRS, FREE_N } from './giClassify.js';
import { SNAP_ROUNDS } from './giSnap.js';
import { staticSets } from './staticGeometry.js';
import { chunkProbeBox, visIndexOf } from './probeVisIndex.js';

// Cube pixels per face: 6 x 16 x 16 = 1536 directions. A 14x14 distance tile with a cos^50 lobe (half-width about 10°) needs several cube texels per tile texel; 8x8 (11° per cell) cannot feed it
/** Visibility cube pixels per face, same for all tiers (feeds the Chebyshev moments, independent of opening area; the SH capture uses probes.js SH_FACE). At 4 or 8 px the distance tile is under-fed; 16 px is smooth */
export const FACE = 16;
// The camera array, face basis (FACE_*) and probes per batch (BATCH) live only in probeCapture.js: visibility passes the identity rotation (Chebyshev moments do not depend on opening area, gi-opening design §8.2 (c))
const NN = DEPTH_N * DEPTH_N;
// Relocation: a few capture-compute passes (starting at the grid centre: one step through a backface, one or two steps to clear a too-close face; 3 passes suffice).
/** Minimum probe distance to a front face (fraction of spacing): the "too close" test of relocation, and also the distance δ left from the face by face snapping (giSnap.js). A single constant, design §11.5 R7;
 * 0.1 rather than 0.15: snapping must make the window-side floor reading match the true value (at 0.15 the low tier gives 1.37 at the window, failing the 1.25 limit) */
export const RELOCATE_MIN_FRONTFACE = 0.1;
const RELOCATE_PASSES = 3;
// The capture's near plane clips whatever lies closer to the camera than this. A wall face exactly on a probe (walls on whole metres meet the lattice exactly, so this is the
// usual case, not a rare one) is at distance 0: clipped, so the probe saw only the wall's far face from behind, called itself "inside" and was pushed through the wall (0.15 m
// wall, face at 0 or +0.2 cm from the probe: out on the far side). Fix at the root: the cube is captured from the probe moved by CAPTURE_BIAS along each axis, so a face on the
// lattice plane is 3 mm from the camera (seen: a front face, the probe steps away; or a back face, the probe leaves through it), and the near plane is 10x closer (0.5 mm), so the
// only faces clipped are those within 0.5 mm of the biased point: a 1 mm band at 2.5-3.5 mm off the lattice plane instead of the lattice plane itself. The bias moves every
// distance read by under 5 mm; the offsets the pass writes are still measured from the lattice point's own position.
const CAPTURE_NEAR = 0.0005, CAPTURE_BIAS = 0.003;

/** Position of brick probe (ix, iy, iz) after relocation: grid point origin + (ix, iy, iz)·s plus its offset from offsets. The SH capture and the visibility capture both take positions from here.
 *  @param {{ origin: number[], s: number, offsets: Float32Array }} b offsets holds 4 numbers per probe (x, y, z, disabled) in capture order (x, then z, then y) @param {number} n probes per axis
 *  @param {number} ix @param {number} iy @param {number} iz @param {THREE.Vector3} target */
export function relocatedPosition(b, n, ix, iy, iz, target) {
  const k = (ix + iz * n + iy * n * n) * 4, o = b.offsets;
  return target.set(b.origin[0] + ix * b.s + o[k], b.origin[1] + iy * b.s + o[k + 1], b.origin[2] + iz * b.s + o[k + 2]);
}

/**
 * Visibility render targets for one grid: distance moments depth (nx * ny * DEPTH_TILE) x (nz * DEPTH_TILE), RG16F storing (mean, mean of squares), linear filtering (readers filter bilinearly inside a tile);
 * offset (nx * ny) x nz, RGBA32F, one texel per probe (x, y, z in metres, disabled), Nearest. Both are drawn by bakeProbeVisibility.
 * @param {{ x: number, y: number, z: number }} res probes per axis of the grid
 */
export function makeVisibilityTargets(res) {
  const target = (w, h, o) => new THREE.RenderTarget(w, h, { depthBuffer: false, generateMipmaps: false, ...o });
  return {
    depth: target(res.x * res.y * DEPTH_TILE, res.z * DEPTH_TILE, { format: THREE.RGFormat, type: THREE.HalfFloatType, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter }),
    offset: target(res.x * res.y, res.z, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }),
  };
}

/** Both renderers check the original group material before applying the distance override.
 * Hide each shared material once, keeping opaque siblings and child meshes in the draw. */
function hideGlass(o, seeThrough, hidden) {
  if (!o.isMesh) return;   // an automatic LOD may show a previously hidden level during projection
  const materials = o.material;
  if (Array.isArray(materials)) {
    for (const m of materials) if (m?.visible && seeThrough(m)) { hidden.push(m); m.visible = false; }
  } else if (materials?.visible && seeThrough(materials)) { hidden.push(materials); materials.visible = false; }
}

/**
 * Draw the scene once with the visibility override material, behind the loading screen, so the first bake builds none of its programs. three picks an
 * override pass's program per drawn object inside the draw (it copies each object's material state onto the override), which compileAsync cannot queue
 * (render/passCompile.js shortcut): a hidden draw is the one way, as for the startup's warm-up frame. Same target kind (half float with depth), camera array,
 * cleared MRT and hidden see-through meshes as capture() below, then each per-probe pass once; the cameras sit at at, frustum culling is off so every
 * object is drawn.
 * @param {any} renderer @param {any} scene @param {THREE.Vector3} at @param {(m: any) => boolean} seeThrough
 */
export function warmVisibility(renderer, scene, at, seeThrough) {
  const target = new THREE.RenderTarget(6 * FACE, BATCH * FACE, { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
  const u = passesFor(renderer, target.texture, target.texture), small = makeVisibilityTargets({ x: 1, y: 1, z: 1 }), changed = [];
  placeCameras(u.cams, BATCH, (slot, out) => out.copy(at), null, FACE);
  const hidden = [], restoreLevels = visIndexOf(scene).saveLevels();
  try {
    scene.traverse(o => {
      hideGlass(o, seeThrough, hidden);
      if (o.frustumCulled) { changed.push(o); o.frustumCulled = false; }
    });
    borrowRenderer(renderer, () => {
      scene.background = null; scene.backgroundNode = null; scene.overrideMaterial = u.mat;
      if (renderer.lighting) renderer.lighting.enabled = false;   // as the bake's passes below: the same render-object keys
      renderer.setMRT(null); renderer.setRenderTarget(target);
      borrowCaptureContext(renderer, u.cams, () => renderer.render(scene, u.cams));
      // the per-probe passes into throwaway targets of the kinds a bake writes (offsets and free distances: float RGBA, depth moments: half RG)
      renderer.autoClear = false; u.first.value = 0; u.count.value = 0;   // count 0: every fragment discards, only the programs are built
      for (const [m, dst] of [[u.relocate, small.offset], [u.depth, small.depth], [u.free, small.offset]]) {
        renderer.setRenderTarget(dst); u.quad.material = m;
        borrowCaptureContext(renderer, u.quad.camera, () => u.quad.render(renderer));
      }
    }, { scene });
  } finally {
    restoreLevels?.();
    for (const o of changed) o.frustumCulled = true;
    for (const m of hidden) m.visible = true;
    target.dispose(); small.depth.dispose(); small.offset.dispose();
  }
  visIndexOf(scene).warm();
}

/**
 * Relocates the grid's probes and fills its distance-moment atlas. Final offsets go to offsets (CPU, read by relocatedPosition) and targets.offset (read by readers); disabled probes get w = 1.
 * Scene state is restored before and after every capture, and normal frames keep drawing during the read-back (await).
 * At the final positions it also captures each probe's free distance (the 10 FREE_DIRS directions: cube-texel hit distance along the direction, maxDist if nothing hit) into free: read by the eave test (giClassify.js eaveOpen),
 * and shared later by face snapping (design §11.5). It comes from the same capture and cube batch as the distance moments, so the scene is not drawn again.
 * @param {any} renderer @param {THREE.Scene} scene @param {{ counts: number[], spacing: number, origin: number[], allow: { lo: number[], hi: number[] },
 *   position: (ix: number, iy: number, iz: number, offsets: Float32Array, out: THREE.Vector3) => void }} grid
 *   probes per axis, spacing (metres), grid point of probe (0,0,0), allowed box (world coordinates, ±Infinity = open on that side) and "position under current offsets" (gi.js passes relocatedPosition wrapped: capture and visibility use the same positions).
 *   Allowed box: a relocation step that would put a probe outside the box is rejected (like the 0.45 s ellipsoid, no clamping) and the probe stays; in the relocation passes a rejected probe is marked disabled (snapping then puts it back using indoor neighbours), while a rejected post-snap clearance step just stays at the snapped position
 * Face snapping (giSnap.js): when snap is given, after relocation a free-distance capture is taken at those positions and handed to snap (CPU), which edits offsets round by round; each newly snapped probe runs the relocation rules at its new position (clearance only,
 * the offset cap is computed for that step, without the snap distance), and free distances are recaptured in the same capture for the next round; the distance moments and free distances are captured last at the final positions. Without snapping the first capture is final, no extra draw.
 * @param {{ targets: { depth: THREE.RenderTarget, offset: THREE.RenderTarget }, offsets: Float32Array, free: Float32Array, seeThrough: (material: any) => boolean,
 *   snap?: { round: (offsets: Float32Array, free: Float32Array) => Uint8Array }, full?: boolean, cpu?: (ms: number) => void, pause?: () => Promise<void> | false | null }} o
 *   targets = the set made by makeVisibilityTargets; offsets = 4 numbers per probe, recomputed from 0 here; free = FREE_N numbers per probe (same order as offsets), fully written here;
 *   seeThrough = which materials do not block sight (glass: a probe sees the sky through a window, like a ray through transmissive glass);
 *   snap = face snapper (giSnap.js makeSnapper, maxDist given by the caller from probeMaxDist): round edits offsets from the current offsets and the free distances at those positions, returning the probes newly snapped this round (same order as offsets, 1 = snapped);
 *   full = redraw all probes on every capture (test hook: redrawing only the moved probes must be bit-identical, tests/gi-volume/visSubsetCheck.js);
 *   cpu = told the main-thread ms of each synchronous stretch as it ends (setup, each capture, each snapping round), so the caller's budget sees work that runs
 *   between frames (render/giBake.js Pace); the CPU copy loops of the read-backs (a few hundred floats) are left out
 * @returns {Promise<{ maxDist: number, split: any, cancelled?: boolean }>} the value (metres) in free where nothing was hit
 */
export async function bakeProbeVisibility(renderer, scene, grid, { targets, offsets, free, seeThrough, snap, full = false, cpu, pause }) {
  const t0 = performance.now();   // measure
  const res = { x: grid.counts[0], y: grid.counts[1], z: grid.counts[2] }, total = res.x * res.y * res.z;
  // Max probes per capture target (each takes FACE rows), set by the device's max texture size (WebGL2 may have only 4096); larger grids use several rounds of capture + fragment pass
  const rows = Math.min(total, Math.floor(maxTextureSize(renderer) / FACE));
  const spacing = new THREE.Vector3().setScalar(grid.spacing);
  const maxDist = probeMaxDist(spacing.length());
  const faces = new THREE.RenderTarget(6 * FACE, rows * FACE, { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
  // Second offset target for relocation: each pass reads the previous and writes the other (one target cannot be read and written at once); the last pass ends in targets.offset
  const spare = new THREE.RenderTarget(res.x * res.y, res.z, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false });
  // Free-distance target: 3 RGBA32F texels per probe (10 directions + 2 spare), column = 3 · (px + py · nx) + texel index, row = pz, laid out like the offset map
  const freeTarget = new THREE.RenderTarget(3 * res.x * res.y, res.z, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false, generateMipmaps: false });
  const u = passesFor(renderer, faces.texture, spare.texture), mat = u.mat, arrayCam = u.cams;
  /** Scratch target for redrawing only some probes (created on first need in capture) @type {THREE.RenderTarget | null} */ let scratch = null;
  // Grid points on the box edge count as inside: tolerance is 1e-4 of the spacing (float32 grid coordinate error is far smaller); an open side uses ±1e30 (no infinity in uniforms)
  const tol = 1e-4 * grid.spacing, big = 1e30;
  // Uniforms and textures for this call: the materials and camera array exist once per renderer and are shared by all bricks, and several bricks' visibility runs at once (gi.js runs a batch in parallel, read-back waits overlap),
  // so each capture (a synchronous stretch) writes its own set at its start, not once at the start of the call
  const st = { src: spare.texture, firstPass: 1, lastPass: 0, snapPass: 0 };
  const apply = () => {
    u.nx.value = res.x; u.nz.value = res.z; u.spacing.value.copy(spacing); u.maxDist.value = maxDist;
    u.minFront.value = RELOCATE_MIN_FRONTFACE * Math.min(spacing.x, spacing.y, spacing.z);
    u.origin.value.fromArray(grid.origin);
    u.allowLo.value.set(...grid.allow.lo.map(v => Math.max(v - tol, -big)));
    u.allowHi.value.set(...grid.allow.hi.map(v => Math.min(v + tol, big)));
    u.faces.value = faces.texture; u.src.value = st.src; u.firstPass.value = st.firstPass; u.lastPass.value = st.lastPass; u.snapPass.value = st.snapPass;
    // far only needs to exceed maxDist: farther distances count as maxDist anyway, so distant objects need not be drawn. The farthest distance seen by relocation is also capped here (beyond it counts as a miss, like the "infinitely far front face" of the ray grid)
    setCaptureRange(arrayCam, CAPTURE_NEAR, maxDist * 1.05);
  };
  offsets.fill(0);
  const split = { setupMs: 0, captureMs: 0, readMs: 0, captures: 0, probes: 0 };   // measure
  split.setupMs = performance.now() - t0;   // measure
  cpu?.(split.setupMs);
  // One capture pass: draws the cubes of the probes at their current offsets; when each batch fills a target, draws once per [material, dst] in passes (writing only this round's probes). Done synchronously, restoring the scene.
  // only = redraw only these probes (capture-order indices): the others did not move, their rows in the capture target are still right from last time, and the fragment pass reads the whole target so the result equals a full redraw
  // (a relocation pass is the identity for an unmoved probe: same position, same cube, same result). The redrawn rows must clear both colour and depth: if only depth is cleared, texels with no fragment at the new position
  // (sky, faces beyond far) keep the old position's values, so a probe moved out of a wall still sees "near backface" toward the open side, keeps moving, and ends classified disabled (reproduced by visSubsetCheck.js).
  // Clearing by rows cannot use scissor + clear: in WebGPU clear is the render pass loadOp and clears the whole target. So redrawn probes draw into a fully cleared scratch target (same rows),
  // then those rows are copied into the capture target (copyRegion, row numbering identical on all three backends); other rows are untouched. The cost of a visibility pass is mostly the number of scene draws (6 faces per probe); relocation passes 2 and 3 and the final distance moments
  // redraw only the small moved subset. Used only when one target holds all probes (a brick has 125, far below rows); with an empty only, the scene is not drawn and only the fragment pass runs
  const at = k => [k % res.x, Math.floor(k / (res.x * res.z)), Math.floor(k / res.x) % res.z];   // capture order (x, then z, then y)
  const capture = async (passes, only = null) => {
    split.captures++;   // measure
    const visIndex = visIndexOf(scene);
    const drawWithHidden = (fn, cullBox = null) => {
      // shortcut: cut-out cards (alpha test) are drawn solid here (the override material has no alpha test); switch to an alpha-tested override material when the scene shows the problem
      const autoMat = scene.matrixWorldAutoUpdate;
      const nearList = cullBox ? visIndex.query(cullBox, seeThrough) : null;
      const savedChildren = nearList ? scene.children : null;
      const restoreLevels = nearList ? null : visIndex.saveLevels();
      const hidden = [];
      try {
        if (nearList) {
          for (const o of nearList) if (Array.isArray(o.material)) hideGlass(o, seeThrough, hidden);
          scene.children = nearList;
          scene.matrixWorldAutoUpdate = false;
        } else {
          // Fall back to tracked renderables for clipping groups, custom layers or a dirty scene root.
          if (autoMat) { scene.updateMatrixWorld(); scene.matrixWorldAutoUpdate = false; }
          const { statics, others } = staticSets(scene);
          for (const set of [statics, others]) for (const o of set) hideGlass(o, seeThrough, hidden);
        }
        borrowRenderer(renderer, () => {
          scene.background = null; scene.backgroundNode = null;
          scene.overrideMaterial = mat;
          // the distance material is unlit: three's Lighting switch keeps the scene's light set out of these render objects' keys, so a lamp swapped in or out
          // does not rebuild the render object of every drawn mesh (heightField.js drawStatic, the same switch)
          if (renderer.lighting) renderer.lighting.enabled = false;
          renderer.setMRT(null);
          renderer.setClearColor(0x000000, 0);   // alpha 0 = nothing drawn (sky outside a window): counts as a miss
          fn();
        }, { scene });
      } finally {
        if (savedChildren) scene.children = savedChildren;
        restoreLevels?.();
        for (const o of hidden) o.visible = true;
        scene.matrixWorldAutoUpdate = autoMat;
      }
    };
    const runChunk = (fn, cullBox = null) => {
      const tc = performance.now();
      apply();
      try { drawWithHidden(fn, cullBox); } finally {
        const ms = performance.now() - tc;   // measure
        split.captureMs += ms; cpu?.(ms);
      }
    };
    const farPad = maxDist * 1.05 + 0.05;
    // Yield between BATCH-probe chunks when pause is given so a full 125-probe pass 0
    // does not block one frame with 16 synchronous ArrayCamera draws of a large scene.
    // Inline the while loop (no async wrapper!) so pause() returning null and runChunk()'s
    // synchronous spend() happen in the same microtask, preventing all 8 bricks from firing together.
    const runPasses = (first, count) => {
      // every texel is written by some round (autoClear is off, other rounds' Discard keeps the old value), so no clear is needed first
      u.first.value = first; u.count.value = count;
      for (const [material, dst] of passes) {
        renderer.setRenderTarget(dst);
        u.quad.material = material;
        borrowCaptureContext(renderer, u.quad.camera, () => u.quad.render(renderer));
      }
    };
    for (let first = 0; first < total; first += rows) {
      const count = Math.min(rows, total - first);
      const dstTarget = only ? (scratch ??= new THREE.RenderTarget(faces.width, faces.height, { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false })) : faces;
      const chunkTotal = only ? only.length : count;
      if (chunkTotal === 0) {
        runChunk(() => {
          renderer.setRenderTarget(dstTarget);
          renderer.clear();
          renderer.autoClear = false;
          runPasses(first, count);
        });
        continue;
      }
      for (let start = 0; start < chunkTotal; start += BATCH) {
        if (start > 0 && pause) { let w; while ((w = pause())) await w; if (w === false) return false; }
        const isLast = start + BATCH >= chunkTotal;
        const n = Math.min(BATCH, chunkTotal - start);
        const readPos = only
          ? (slot, out) => { const [ix, iy, iz] = at(only[start + slot]); grid.position(ix, iy, iz, offsets, out); out.addScalar(CAPTURE_BIAS); }
          : (slot, out) => { const [ix, iy, iz] = at(first + start + slot); grid.position(ix, iy, iz, offsets, out); out.addScalar(CAPTURE_BIAS); };
        const cullBox = chunkProbeBox(n, readPos, farPad);
        runChunk(() => {
          renderer.setRenderTarget(dstTarget);
          if (start === 0) renderer.clear();
          renderer.autoClear = false;   // each batch draws its own rows of the same target, viewports do not overlap
          if (only) {
            placeCameras(arrayCam, n, readPos, null, FACE, slot => only[start + slot]);
            borrowCaptureContext(renderer, arrayCam, () => renderer.render(scene, arrayCam)); split.probes += n;   // measure
            if (isLast) {
              // redrawn rows are copied back into the capture target: only is ascending, so consecutive rows are copied in one go
              for (let i = 0; i < only.length;) {
                let j = i; while (j + 1 < only.length && only[j + 1] === only[j] + 1) j++;
                copyRegion(renderer, /** @type {THREE.RenderTarget} */ (scratch).texture, faces.texture, new THREE.Box2(new THREE.Vector2(0, only[i] * FACE), new THREE.Vector2(6 * FACE, (only[j] + 1) * FACE)), new THREE.Vector2(0, only[i] * FACE));
                i = j + 1;
              }
            }
          } else {
            placeCameras(arrayCam, n, readPos, null, FACE, start);
            borrowCaptureContext(renderer, arrayCam, () => renderer.render(scene, arrayCam)); split.probes += n;   // measure
          }
          if (isLast) runPasses(first, count);
        }, cullBox);
      }
    }
    return true;
  };
  // read-back: offset target -> offsets (CPU, three bake order), free-distance target -> free
  const timed = async pr => { const t = performance.now(); const v = await pr; split.readMs += performance.now() - t; return v; };   // measure
  const readOffsets = async dst => {
    const px = await timed(readLayer(renderer, dst, res.x * res.y, res.z, 0));
    for (let pz = 0; pz < res.z; pz++) for (let x = 0; x < res.x * res.y; x++) {
      const from = (pz * res.x * res.y + x) * 4, to = ((x % res.x) + pz * res.x + Math.floor(x / res.x) * res.x * res.z) * 4;
      for (let c = 0; c < 4; c++) offsets[to + c] = px[from + c];
    }
  };
  const readFree = async () => {
    const px = await timed(readLayer(renderer, freeTarget, 3 * res.x * res.y, res.z, 0)), W = 3 * res.x * res.y;
    for (let pz = 0; pz < res.z; pz++) for (let x = 0; x < res.x * res.y; x++) {
      const to = ((x % res.x) + pz * res.x + Math.floor(x / res.x) * res.x * res.z) * FREE_N;
      for (let d = 0; d < FREE_N; d++) free[to + d] = px[(pz * W + 3 * x + (d >> 2)) * 4 + (d & 3)];
    }
  };
  // write the CPU offsets into spare (input of the clearance pass) via a staging data texture + copyRegion, row order the same path as the offset pool (backend.js stagedRow); snapped probes get w marked snapped
  const stage = new THREE.DataTexture(new Float32Array(res.x * res.y * res.z * 4), res.x * res.y, res.z, THREE.RGBAFormat, THREE.FloatType);
  const stageOffsets = snapped => {
    const data = stage.image.data;
    for (let pz = 0; pz < res.z; pz++) for (let py = 0; py < res.y; py++) for (let px_ = 0; px_ < res.x; px_++) {
      const k = px_ + pz * res.x + py * res.x * res.z, at = (stagedRow(renderer, pz, res.z) * res.x * res.y + px_ + py * res.x) * 4;
      for (let c = 0; c < 3; c++) data[at + c] = offsets[k * 4 + c];
      data[at + 3] = snapped[k] ? encodeW({ snapped: true }) : offsets[k * 4 + 3];
    }
    stage.needsUpdate = true;
    copyRegion(renderer, stage, spare.texture, new THREE.Box2(new THREE.Vector2(0, 0), new THREE.Vector2(res.x * res.y, res.z)), new THREE.Vector2(0, 0));
  };
  // which probes' positions differ from the row drawn in the capture target (moved, snapped): the next capture redraws only them. drawn = each probe's position when its cube was last drawn (capture order, xyz)
  const drawn = new Float32Array(total * 3), pos = new THREE.Vector3();
  const markDrawn = () => { for (let k = 0; k < total; k++) { const [ix, iy, iz] = at(k); grid.position(ix, iy, iz, offsets, pos); pos.toArray(drawn, k * 3); } };
  const stale = () => {
    const out = [];
    for (let k = 0; k < total; k++) {
      const [ix, iy, iz] = at(k); grid.position(ix, iy, iz, offsets, pos);
      if (Math.fround(pos.x) !== drawn[k * 3] || Math.fround(pos.y) !== drawn[k * 3 + 1] || Math.fround(pos.z) !== drawn[k * 3 + 2]) out.push(k);
    }
    return out;
  };
  const subset = !full && total <= rows;   // one target holds all probes (precondition for redrawing only the moved rows)
  const recapture = async passes => { const ok = await capture(passes, subset ? stale() : null); if (ok) markDrawn(); return ok; };
  try {
    let src = spare, wait;
    const captureDepthAndFree = async () => {
      while ((wait = pause?.())) await wait;
      return wait !== false && await recapture([[u.depth, targets.depth], [u.free, freeTarget]]);
    };
    for (let pass = 0; pass < RELOCATE_PASSES; pass++) {
      while ((wait = pause?.())) await wait;
      if (wait === false) return { maxDist, split, cancelled: true };
      const dst = (RELOCATE_PASSES - 1 - pass) % 2 === 0 ? targets.offset : spare;
      st.src = src.texture; st.firstPass = pass === 0 ? 1 : 0; st.lastPass = pass === RELOCATE_PASSES - 1 ? 1 : 0;
      const ok = pass === 0 ? await capture([[u.relocate, dst]]) : await recapture([[u.relocate, dst]]);
      if (!ok) return { maxDist, split, cancelled: true };
      if (pass === 0) markDrawn();
      // read-back is also a GPU fence: the next pass's capture positions wait for this pass's result
      await readOffsets(dst);
      src = dst;
    }
    // Distance moments and free distances at the final positions: first captured at the relocated positions (final if there is no snapping); snapping runs round by round (giSnap.js makeSnapper), newly snapped probes clear the front face,
    // free distances are recaptured in the same capture for the next round; if any probe snapped, capture once more at the final positions
    if (!(await captureDepthAndFree())) return { maxDist, split, cancelled: true };
    await readFree();
    let moved = false;
    for (let round = 0; snap && round < SNAP_ROUNDS; round++) {
      while ((wait = pause?.())) await wait;
      if (wait === false) return { maxDist, split, cancelled: true };
      const ts = performance.now();   // measure
      const fresh = snap.round(offsets, free), any = fresh.includes(1);
      if (any) stageOffsets(fresh);
      cpu?.(performance.now() - ts);   // measure
      if (!any) break;
      st.src = spare.texture; st.firstPass = 0; st.lastPass = 0; st.snapPass = 1;
      if (!(await recapture([[u.relocate, targets.offset], [u.free, freeTarget]]))) return { maxDist, split, cancelled: true };
      st.snapPass = 0;
      // both read-backs are awaited together (one GPU round trip, not two)
      await Promise.all([readOffsets(targets.offset), readFree()]);
      moved = true;
    }
    // waits for the GPU here (a readback is a fence): without it, a level's moments were sometimes still queued behind the next level's captures and the
    // bake stalled for 30-100 s on one level (seen on the box room, RTX 5060 laptop; cause in the queue not found). With snapping, awaited together with the final free-distance read-back
    if (moved) {
      if (!(await captureDepthAndFree())) return { maxDist, split, cancelled: true };
      await Promise.all([readFree(), timed(readLayer(renderer, targets.offset, 1, 1, 0))]);
    } else await timed(readLayer(renderer, targets.offset, 1, 1, 0));
  } finally {
    faces.dispose();
    scratch?.dispose();
    spare.dispose();
    stage.dispose();
    freeTarget.dispose();
  }
  return { maxDist, split };
}

// Materials of the two fragment passes: one per renderer, shared by all volumes and every re-bake: grid size, spacing and distance cap are uniforms, and the capture target and previous offset map swap the texture node's .value
// (same type and format, only the binding changes, no recompile). Compiling new pipelines on every re-bake costs a volume's visibility a few hundred ms on WebGPU and several seconds on WebGL2 (the shader is long: a 6 x 256 loop)
const shared = new WeakMap();
function passesFor(renderer, facesTex, offsetTex) {
  let u = shared.get(renderer);
  if (u) return u;
  u = {
    faces: texture(facesTex), src: texture(offsetTex), firstPass: uniform(1), lastPass: uniform(0), snapPass: uniform(0),
    // The probes of this round in the capture target (first .. first + count - 1): the fragment pass writes only these, others Discard (with a multi-round large grid, other rounds' results are not overwritten)
    first: uniform(0), count: uniform(0),
    nx: uniform(1), nz: uniform(1), spacing: uniform(new THREE.Vector3(1, 1, 1)), maxDist: uniform(1), minFront: uniform(0.1),
    origin: uniform(new THREE.Vector3()), allowLo: uniform(new THREE.Vector3()), allowHi: uniform(new THREE.Vector3()),
    // Line-of-sight distance and orientation (g = 1 front face), both sides drawn (a table's underside blocks like its top), unlit. The override material and camera array also exist once: each time a new one is created, every mesh in the scene must rebuild
    // its render object (once per brick)
    mat: new THREE.NodeMaterial(), cams: makeCaptureCameras(CAPTURE_NEAR, 1),
  };
  u.mat.side = THREE.DoubleSide;
  u.mat.outputNode = vec4(length(positionView), select(frontFacing, float(1), float(0)), 0, 1);
  const material = node => { const m = new THREE.NodeMaterial(); m.outputNode = node; m.depthTest = m.depthWrite = false; return m; };
  u.relocate = material(relocateNode(u));
  u.quad = new THREE.QuadMesh(u.relocate);
  u.depth = material(depthNode(u));
  u.free = material(freeNode(u));
  shared.set(renderer, u);
  return u;
}

// probe index of fragment coordinate (X, Y) (three bake order x, z, y); in the map a probe takes tile x tile texels, laid out at (px + py * nx, pz)
function probeAt(u, X, Y, tile) {
  const nx = int(u.nx), tx = X.div(tile);
  return tx.mod(nx).add(Y.div(tile).mul(nx)).add(tx.div(nx).mul(nx).mul(int(u.nz)));
}

// this fragment's cube in the capture target: probe probe is at row row (index within this round); fragments beyond this round Discard
function roundRow(probe, round) {
  const row = probe.sub(int(round.first)).toVar();
  If(row.lessThan(0).or(row.greaterThanEqual(int(round.count))), () => { Discard(); });
  return row;
}

// calls body(dir, s, sa) for each of a probe's 6 x FACE x FACE cube texels: dir direction, s capture value (distance, front face, -, hit), sa solid-angle weight
function eachCubeTexel(faces, row, body) {
  for (let f = 0; f < 6; f++) {
    const F = vec3(...FACE_FORWARD[f]), R = vec3(...FACE_RIGHT[f]), U = vec3(...FACE_UP[f]);
    Loop({ start: int(0), end: int(FACE * FACE), type: 'int', condition: '<' }, ({ i: t }) => {
      const i = t.mod(FACE), j = t.div(FACE);
      const x = float(i).add(0.5).mul(2 / FACE).sub(1), y = float(1).sub(float(j).add(0.5).mul(2 / FACE));
      const dir = normalize(F.add(R.mul(x)).add(U.mul(y)));
      const s = faces.load(ivec2(int(f * FACE).add(i), row.mul(FACE).add(j)));
      const sa = pow(x.mul(x).add(y.mul(y)).add(1), -1.5);   // solid angle of a cube texel: corner texels do not count more than a uniform set of rays
      body(dir, s, sa);
    });
  }
}

// One relocation pass (Majercik 2021 §5.1 rules; a "ray" is one of the cube's 6 x FACE x FACE texels, backface ratio by solid angle): one fragment per probe
// (offset-map texel (px + py * nx, pz)); reads this pass's captured cube and the previous offsets (src; null = first pass, starting from 0), outputs the new offset and the disabled flag.
// Directions beyond maxDist count as a miss (infinitely far front face).
// The pass after snapping (snapPass = 1, giSnap.js): handles only probes whose input w = snapped, passing the rest through unchanged; a snapped probe uses only the "exit through backface" and "clear a front face" rules, not "move back toward the grid centre"
// (that would pull a probe snapped beside a face back across the wall), and the 0.45 s offset cap counts this step's displacement (snapping itself may exceed 0.45 s: "only relocation is capped, not snapping")
function relocateNode(u) {
  const { faces, maxDist, minFront } = u, sp = u.spacing;
  return Fn(() => {
    const X = int(screenCoordinate.x), Y = int(screenCoordinate.y);
    const row = roundRow(probeAt(u, X, Y, 1), u);
    const input = u.src.load(ivec2(X, Y));
    const snapPass = u.snapPass.greaterThan(0.5), mine = snapPass.not().or(decodeWNode(input.w).snapped);   // whether this fragment's probe needs computing
    const offset = select(u.firstPass.greaterThan(0.5), vec3(0), input.xyz).toVar();
    const back = float(0).toVar(), all = float(0).toVar();
    const closestBack = float(1e27).toVar(), closestFront = float(1e27).toVar(), farthestFront = float(0).toVar();
    const closestBackDir = vec3(0).toVar(), closestFrontDir = vec3(0).toVar(), farthestFrontDir = vec3(0).toVar();
    eachCubeTexel(faces, row, (dir, s, sa) => {
      const hit = s.a.greaterThan(0.5).and(s.r.lessThan(maxDist)), d = select(hit, s.r, float(1e27));
      all.addAssign(sa);
      If(hit.and(s.g.lessThan(0.5)), () => {
        back.addAssign(sa);
        If(d.lessThan(closestBack), () => { closestBack.assign(d); closestBackDir.assign(dir); });
      }).Else(() => {
        If(d.lessThan(closestFront), () => { closestFront.assign(d); closestFrontDir.assign(dir); });
        If(d.greaterThan(farthestFront), () => { farthestFront.assign(d); farthestFrontDir.assign(dir); });
      });
    });
    const inside = back.div(all).greaterThan(0.25);
    const full = offset.toVar();
    If(inside, () => {
      full.assign(offset.add(closestBackDir.mul(closestBack.add(minFront.mul(0.5)))));
    }).ElseIf(closestFront.lessThan(minFront), () => {
      // Snapped probe: only back off from the nearest front face to minFront (make up the shortfall). Snapping already placed it at δ = minFront from the face, but cube texels are about 5° off-axis and free distance is measured per texel,
      // so the measured distance is a little under δ and this branch is taken; the general rule would walk a whole minFront along the "farthest direction", pushing a face-hugging probe to about 2δ and obliquely out of the window (no hit outside = farthest).
      // Same rule and constant (distance to front face ≥ δ): about 0 for an axis-aligned face, topped up to δ for a slanted one
      If(snapPass, () => { full.assign(offset.sub(closestFrontDir.mul(minFront.sub(closestFront)))); })
        .ElseIf(dot(closestFrontDir, farthestFrontDir).lessThanEqual(0), () => { full.assign(offset.add(farthestFrontDir.mul(min(farthestFront, minFront)))); });
    }).Else(() => {
      // No "pull outer probes toward the wall" (a rule added for the camera grid, whose boundary is arbitrary): the volume sits against walls, the box face is the wall, and outer probes sit half a cell from it at the cell centre;
      // pulling to 0.15 cell from the wall makes a ceiling point see the probe nearly at grazing angle, a beam blocks it all-or-nothing and the ceiling gets blotches (hotel lobby measured blotch 0.034 -> 0.143).
      // Keep only RTXGI's third rule: if the space ahead is clear enough, move back toward the grid centre
      If(length(offset).greaterThan(0).and(snapPass.not()), () => { full.assign(offset.sub(normalize(offset).mul(min(max(closestFront.sub(minFront), 0), length(offset))))); });
    });
    const e = full.sub(select(snapPass, offset, vec3(0))).div(sp), inCell = dot(e, e).lessThan(0.2025);   // 0.45^2: only inside this cell's ellipsoid, not clamped (RTXGI rejects an out-of-bounds step)
    // Also only inside the allowed box (the brick box, open on the side with a neighbouring brick; gi.js place): outside the box there is no brick and readers read the stable-floor L0, so a probe yielding outward (box face against a wall: into a window opening)
    // would bring the window's light into the box. A rejected probe stays and is marked disabled; snapping (giSnap.js) treats it as a "disabled p" and puts it back at δ using indoor neighbours; a rejected post-snap clearance just stays at the snapped position (already δ from the face, not disabled)
    const P = u.origin.add(vec3(float(X.mod(int(u.nx))), float(X.div(int(u.nx))), float(Y)).mul(sp)).add(full);
    const inBox = P.greaterThanEqual(u.allowLo).all().and(P.lessThanEqual(u.allowHi).all());
    // The last pass is classification (DDGI probe classification: disabled if the backface ratio at the current position exceeds the threshold), with no moving: there is no capture after this step to verify the new position. When two solids sandwich a gap narrower than δ
    // (ground plane 1 cm under the floor: below ground is backface, inside the floor is backface too), the probe is "inside" every pass and jumps one step toward the nearest backface into the other solid; after 3 passes it ends in the floor marked valid,
    // and the SH capture (front-face culling) sees outside from within the floor and brings outdoor light onto the indoor floor (thin-wall page floor 3.4x). After disabling, snapping puts it back at δ using indoor neighbours
    const classify = u.lastPass.greaterThan(0.5).and(snapPass.not());
    const moved = inCell.and(inBox).and(classify.not());
    const rejected = inside.and(inCell.not()).or(inBox.not().and(snapPass.not()));
    const out = vec4(select(moved, full, offset), encodeWNode(select(classify, inside, rejected)));
    return select(mine, out, vec4(input.xyz, encodeWNode(decodeWNode(input.w).inactive)));
  })();
}

// Per-probe free distance: one fragment per texel of the free-distance target (probe x's t-th texel holds directions 4t .. 4t+3). Value for direction d = hit distance of the cube texel nearest d
// (maxDist if nothing was hit or beyond maxDist). Each cube face has FACE texels (even); an axial direction falls at the junction of four centre texels, take the lower-right one; a 45° diagonal falls on the edge between two faces, take the edge texel of the face reached first,
// with direction error ≤ about 4° (about 7° per texel): this is a precision term, a wall is never thin enough to leak through a texel gap
function freeNode(u) {
  const { faces, maxDist } = u;
  return Fn(() => {
    const X = int(screenCoordinate.x), Y = int(screenCoordinate.y), t = X.mod(3);
    const row = roundRow(probeAt(u, X.div(3), Y, 1), u);
    const dist = d => {
      const { face, i, j } = cubeTexelOf(FREE_DIRS[d]);
      const s = faces.load(ivec2(int(face * FACE + i), row.mul(FACE).add(j)));
      return select(s.a.greaterThan(0.5).and(s.r.lessThan(maxDist)), s.r, maxDist);
    };
    const texel = k => vec4(...[0, 1, 2, 3].map(c => 4 * k + c < FREE_N ? dist(4 * k + c) : maxDist));
    return select(t.equal(0), texel(0), select(t.equal(1), texel(1), texel(2)));
  })();
}

/** Which cube face and texel a unit vector dir falls in (inverse of eachCubeTexel: face basis as FACE_FORWARD / RIGHT / UP, column i to the right, row j down). @param {number[]} dir */
function cubeTexelOf(dir) {
  const dot3 = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  let face = 0, along = -Infinity;
  for (let f = 0; f < 6; f++) { const v = dot3(dir, FACE_FORWARD[f]); if (v > along + 1e-9) { along = v; face = f; } }
  const x = dot3(dir, FACE_RIGHT[face]) / along, y = dot3(dir, FACE_UP[face]) / along, clamp = v => Math.max(0, Math.min(FACE - 1, Math.floor(v)));
  return { face, i: clamp((x + 1) / 2 * FACE), j: clamp((1 - y) / 2 * FACE) };
}

// Distance moments: one fragment per texel of the distance atlas (DEPTH_TILE x DEPTH_TILE within a tile, border included). A border texel computes the octahedral texel it duplicates
// (DDGI border rule: the border repeats the neighbour across the edge on the octahedron, same rule as HLSL _rtStoreDepthTexel), so bilinear filtering inside a tile reads the right neighbour across an edge
function depthNode(u) {
  const n = DEPTH_N, { faces, maxDist } = u;
  return Fn(() => {
    const X = int(screenCoordinate.x), Y = int(screenCoordinate.y);
    const lx = X.mod(DEPTH_TILE), lz = Y.mod(DEPTH_TILE);
    const row = roundRow(probeAt(u, X, Y, DEPTH_TILE), u);
    // in-tile coordinate -> octahedral texel (kx, ky): interior (k + 1); top/bottom border rows flip x, left/right border columns flip y; corners take the diagonal
    const ix = lx.sub(1).clamp(0, n - 1), iy = lz.sub(1).clamp(0, n - 1);
    const edgeX = lx.equal(0).or(lx.equal(n + 1)), edgeY = lz.equal(0).or(lz.equal(n + 1));
    const kx = select(edgeY, int(n - 1).sub(ix), ix).toVar(), ky = select(edgeX, int(n - 1).sub(iy), iy).toVar();
    If(edgeX.and(edgeY), () => { kx.assign(select(lx.equal(0), int(n - 1), int(0))); ky.assign(select(lz.equal(0), int(n - 1), int(0))); });
    const texelDir = octDecode(vec2(float(kx), float(ky)).add(0.5).mul(2 / n).sub(1)).toVar();
    const acc = vec3(0).toVar();
    eachCubeTexel(faces, row, (dir, s, sa) => {
      const hit = s.a.greaterThan(0.5).and(s.r.lessThan(maxDist));
      const dist = select(hit, s.r.mul(select(s.g.greaterThan(0.5), float(1), float(0.2))), float(maxDist));
      const w = sa.mul(pow(dot(texelDir, dir).clamp(0, 1), DEPTH_SHARPNESS));
      acc.addAssign(vec3(1, dist, dist.mul(dist)).mul(w));
    });
    const m = select(acc.x.greaterThan(1e-6), acc.yz.div(acc.x), vec2(maxDist, maxDist.mul(maxDist)));
    return vec4(m, 0, 1);
  })();
}
