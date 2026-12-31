// Probe SH capture, the engine's only copy: cube camera array, per-probe random rotation, downsampling and rotated projection in the two passes, atlas repacking, scene preparation for capture.
// Users: the static bake in probes.js (engine.gfx.probes.bake) and the bounce layer in gi.js; probeVisibility.js only borrows the camera array (identity rotation). three's LightProbeGrid is only the in-scene light and atlas format.
// Why not three's grid.bake: its 48-camera lookAt is hard-coded and cannot rotate, and axis-aligned cube texels miss narrow slits parallel to the grid entirely (gi-opening design §8.2, §8.7).
// Why the rotation is unbiased: when R is uniform on SO(3), each fixed texel direction R·d is uniform on the sphere, so the expectation of Σ Ω_t L(R d_t) Y(R d_t) is exactly ∫ L Y (any texel layout, any narrow opening);
// the mean over K independent rotations has error falling as 1/√K (tests/specs/probe-capture.mjs verifies with a CPU-simulated narrow slit).
// Resolution: S is the render resolution (pixels per face), P the projection resolution (≤ 16). When S > P, pass A averages each P texel over its (S/P)² sub-texels weighted by exact solid angle, and pass B reads P like three's projection;
// forcing it into one pass would make every coefficient fragment re-read S² sub-texels, with no saving in reads. In-texel averaging equals convolution with a narrow kernel, multiplying the l = 1, 2 bands by a computable factor, computed at startup from the layout and divided out in pass B.
import * as THREE from 'three/webgpu';
import { context, Fn, Loop, int, ivec2, float, vec3, vec4, array, atan, abs, dot, screenCoordinate, texture, uniform, uniformArray } from 'three/tsl';
import { replaceSunLights, restoreSunLights } from 'three/addons/lighting/LightProbeGridUtils.js';
import { mulberry32 } from '../core/base/mulberry32.js';
import { freshFrame, borrowRenderer, sceneLights } from './backend.js';
import { staticSets } from './staticGeometry.js';
import { visIndexOf } from './probeVisIndex.js';
import { compileForTarget } from './passCompile.js';

/** Probes drawn per ArrayCamera call (same as three bake's PROBES_PER_BATCH): shared by visibility and SH capture */
export const BATCH = 8;
/** Cube face basis (same as three LightProbeGrid.js FACE_*): camera looks along forward, screen x is right, y is up; projection and visibility use it to turn texels back into directions, rows top to bottom */
export const FACE_FORWARD = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
export const FACE_RIGHT = [[0, 0, 1], [0, 0, -1], [-1, 0, 0], [-1, 0, 0], [-1, 0, 0], [1, 0, 0]];
export const FACE_UP = [[0, 1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1], [0, 1, 0], [0, 1, 0]];
const BLOCKS = 4;          // Projection splits a face's rows into blocks, one fragment each (same as three's FACE_BLOCKS), column = (coefficient x 6 + face) x BLOCKS + block
const COLS = 9 * 6 * BLOCKS;
const ATLAS = 7, PAD = 1;   // three's atlas: 7 RGBA sub-volumes along z, each with one padding layer at both ends (LightProbeGridNode ATLAS_PADDING)
const MAX_P = 16;          // Projection resolution cap: at 16 px the downsampling band factors differ by only −0.1% / −0.25%, and projection reads are 1/16 of projecting 64 px directly
// Offset (metres) of the capture point from the integer grid position: when a grid vertex lies exactly on a cube camera plane the software rasterizer has no slope and flat-shaded triangles give NaN (plain three.js too; not seen on a real GPU); the light does not show this offset
const SHIFT = 1.3e-3;

// ---------- rotation ----------

/** 32-bit integer mixer (splitmix32 / murmur3 finalizer style): uses only Math.imul and shifts, bit-identical across JS engines */
function mix32(x) {
  x = Math.imul(x ^ (x >>> 16), 0x21f0aaad);
  x = Math.imul(x ^ (x >>> 15), 0x735a2d97);
  return (x ^ (x >>> 15)) >>> 0;
}

/**
 * Rotation for a probe's k-th capture: determined by the key (integer world probe coordinates cx, cy, cz, level, pass index k, seed), independent of bake order and slot; probes on a face shared by neighbouring bricks get the same one.
 * Rejection sampling a point inside the unit ball in [−1, 1]⁴ then normalising = uniform on SO(3) (Haar); uses only integer ops and + − × ÷ √ (IEEE 754 correctly rounded), so Node, browser and native are bit-identical,
 * hence no sin / cos (the Shoemake formula needs them, and transcendental functions are not guaranteed equal across engines). k = 0 is random too: alignment is the worst case.
 * @param {number} cx @param {number} cy @param {number} cz may be negative @param {number} level @param {number} k @param {number} seed
 * @param {number[] | Float64Array} [out] 9 numbers, column-major (like THREE.Matrix3.elements)
 */
export function captureRotation(cx, cy, cz, level, k, seed, out = new Array(9)) {
  let h = mix32(seed >>> 0);
  for (const v of [cx, cy, cz, level, k]) h = mix32((Math.imul(h, 31) + (v >>> 0) + 0x9e3779b9) | 0);
  const r = { state: h | 0 };
  let a, b, c, d, q2;
  do {
    a = 2 * mulberry32(r) - 1; b = 2 * mulberry32(r) - 1; c = 2 * mulberry32(r) - 1; d = 2 * mulberry32(r) - 1;
    q2 = a * a + b * b + c * c + d * d;
  } while (q2 > 1 || q2 < 1e-4);
  const n = Math.sqrt(q2), w = a / n, x = b / n, y = c / n, z = d / n;
  // unit quaternion (w, x, y, z) to rotation matrix, column-major
  out[0] = 1 - 2 * (y * y + z * z); out[3] = 2 * (x * y - w * z); out[6] = 2 * (x * z + w * y);
  out[1] = 2 * (x * y + w * z); out[4] = 1 - 2 * (x * x + z * z); out[7] = 2 * (y * z - w * x);
  out[2] = 2 * (x * z - w * y); out[5] = 2 * (y * z + w * x); out[8] = 1 - 2 * (x * x + y * y);
  return out;
}

// ---------- camera array ----------

/**
 * ArrayCamera of 8 x 6 90° sub-cameras (same layout as three bake: face f of slot slot is camera slot·6 + f); matrices are written directly by placeCameras and not reset from position / quaternion before rendering.
 * @param {number} near @param {number} far @returns {THREE.ArrayCamera}
 */
export function makeCaptureCameras(near, far) {
  const cams = [];
  for (let i = 0; i < BATCH * 6; i++) {
    const c = new THREE.PerspectiveCamera(90, 1, near, far);
    c.viewport = new THREE.Vector4();
    c.matrixAutoUpdate = false; c.matrixWorldAutoUpdate = false;
    cams.push(c);
  }
  const arr = new THREE.ArrayCamera(cams);
  arr.perCameraFrustumCulled = true;
  return arr;
}

/** near/far planes of the camera array (projection recomputed only on change) @param {THREE.ArrayCamera} arr @param {number} near @param {number} far */
export function setCaptureRange(arr, near, far) {
  for (const c of arr.cameras) if (c.near !== near || c.far !== far) { c.near = near; c.far = far; c.updateProjectionMatrix(); }
}

const FACE_BASIS = FACE_FORWARD.map((f, i) => new THREE.Matrix4().makeBasis(new THREE.Vector3(...FACE_RIGHT[i]), new THREE.Vector3(...FACE_UP[i]), new THREE.Vector3(...f).negate()));
const _p = new THREE.Vector3(), _r = new THREE.Matrix4(), _m3 = new THREE.Matrix3(), _rot = new Array(9);

/**
 * Place the cameras of the first n slots: matrixWorld = T(probe position) · R(probe) · F(face), also writing matrixWorldInverse; other slots draw nothing (camera count is fixed, so the pipeline is unchanged).
 * Viewport: face f of slot slot is at (f·size, (row0 + slot)·size), like three's _faceTarget (visibility puts several batches in one target, offset by row0);
 * when row0 is a function, slot slot is at row row0(slot) (when visibility redraws only moved probes, each probe draws back into its own row).
 * @param {THREE.ArrayCamera} arr @param {number} n @param {(slot: number, out: THREE.Vector3) => void} position
 * @param {((slot: number, out: number[]) => void) | null} rotation writes 9 numbers (column-major); null = identity rotation @param {number} size @param {number | ((slot: number) => number)} [row0]
 */
export function placeCameras(arr, n, position, rotation, size, row0 = 0) {
  for (let slot = 0; slot < BATCH; slot++) {
    if (slot < n) {
      position(slot, _p);
      if (rotation) { rotation(slot, _rot); _r.setFromMatrix3(_m3.fromArray(_rot)); } else _r.identity();
    }
    for (let f = 0; f < 6; f++) {
      const c = arr.cameras[slot * 6 + f];
      if (slot >= n) { c.layers.disableAll(); continue; }
      c.layers.set(0);
      c.matrixWorld.multiplyMatrices(_r, FACE_BASIS[f]).setPosition(_p);
      c.matrixWorldInverse.copy(c.matrixWorld).invert();
      c.matrixWorld.decompose(c.position, c.quaternion, c.scale);   // things that read position (cameraPosition etc.) agree with the matrices
      c.viewport.set(f * size, (typeof row0 === 'function' ? row0(slot) : row0 + slot) * size, size, size);
    }
  }
}

// ---------- downsampling and projection ----------

/** Projection resolution P for render resolution S: ≤ 16, divides S, a multiple of BLOCKS (S is first rounded to a multiple of 4). For S ≤ 16, P = S, no downsampling @param {number} S */
function projectSize(S) {
  for (let f = Math.ceil(S / MAX_P); ; f++) if (S % f === 0 && (S / f) % BLOCKS === 0) return S / f;
}
/** Render resolution rounded to a multiple of 4 (projection splits rows into BLOCKS blocks), range 4–64 @param {number} S */
const captureSize = S => Math.min(64, Math.max(4, Math.ceil(S / BLOCKS) * BLOCKS));

/** signed solid angle on a cube face from the centre to (x, y) (formula of three projectSHNode), one copy each in JS and TSL */
const areaJS = (x, y) => Math.atan(x * y / Math.sqrt(x * x + y * y + 1));
const areaTSL = (x, y) => atan(x.mul(y).div(x.mul(x).add(y.mul(y)).add(1.0).sqrt()));

/**
 * Downsampling attenuation factors for the l = 1, 2 bands: in-texel averaging = convolution with a narrow kernel, band l multiplied by ⟨P_l(cos δ)⟩ (δ = angle between a sub-texel direction and the P texel centre direction, weighted by sub-texel solid angle),
 * then averaged over the P texels' solid angles on one face (six faces are symmetric, one suffices). 1 when not downsampling. What remains is the factor's variation between texels, < 1e-4. @param {number} S @param {number} P @returns {[number, number]}
 */
export function bandFactors(S, P) {
  if (S === P) return [1, 1];
  const f = S / P, ts = 2 / S, dir = (x, y) => { const l = Math.hypot(x, y, 1); return [x / l, y / l, 1 / l]; };
  let c1 = 0, c2 = 0, all = 0;
  for (let i = 0; i < P; i++) for (let j = 0; j < P; j++) {
    const c = dir(-1 + (i + 0.5) * f * ts, -1 + (j + 0.5) * f * ts);
    let w = 0, a1 = 0, a2 = 0;
    for (let a = 0; a < f; a++) for (let b = 0; b < f; b++) {
      const x0 = -1 + (i * f + a) * ts, y0 = -1 + (j * f + b) * ts, x1 = x0 + ts, y1 = y0 + ts;
      const sa = Math.abs(areaJS(x0, y0) - areaJS(x0, y1) - areaJS(x1, y0) + areaJS(x1, y1)), d = dir(x0 + ts / 2, y0 + ts / 2);
      const cos = c[0] * d[0] + c[1] * d[1] + c[2] * d[2];
      w += sa; a1 += sa * cos; a2 += sa * (1.5 * cos * cos - 0.5);
    }
    c1 += a1; c2 += a2; all += w;
  }
  return [c1 / all, c2 / all];
}

/** pass A: outputs 6P x 8P, each P texel = weighted average of its f x f S sub-texels by exact solid angle */
function downNode(faces, S, P) {
  return Fn(() => {
    const f = S / P, ts = 2 / S;
    const X = int(screenCoordinate.x), Y = int(screenCoordinate.y);
    const face = X.div(P), ti = X.mod(P), slot = Y.div(P), tj = Y.mod(P);
    const origin = ivec2(face.mul(S).add(ti.mul(f)), slot.mul(S).add(tj.mul(f))).toVar();
    const acc = vec3(0.0).toVar(), wsum = float(0.0).toVar();
    Loop(f, f, ({ i, j }) => {
      const x0 = float(ti.mul(f).add(i)).mul(ts).sub(1.0), x1 = x0.add(ts);
      const y0 = float(1.0).sub(float(tj.mul(f).add(j)).mul(ts)), y1 = y0.sub(ts);   // rows top to bottom
      const w = abs(areaTSL(x0, y0).sub(areaTSL(x0, y1)).sub(areaTSL(x1, y0)).add(areaTSL(x1, y1)));
      acc.addAssign(faces.load(origin.add(ivec2(i, j))).rgb.mul(w));
      wsum.addAssign(w);
    });
    return vec4(acc.div(wsum), 1.0);
  })();
}

/** pass B: like three projectSHNode (one fragment per coefficient x face x block, exact solid angle), with one extra step: the texel direction is multiplied by this slot's rotation; l = 1, 2 bands are divided by the downsampling factor */
function projectNode(src, P, batchStart, rot, [c1, c2]) {
  return Fn(() => {
    const column = int(screenCoordinate.x), block = column.mod(BLOCKS);
    const coef = column.div(6 * BLOCKS).toVar(), face = column.div(BLOCKS).mod(6).toVar();
    const slot = int(screenCoordinate.y).sub(batchStart).toVar();
    const rows = P / BLOCKS, rowStart = block.mul(rows).toVar();
    const forward = array(FACE_FORWARD.map(v => vec3(...v))).element(face).toVar();
    const right = array(FACE_RIGHT.map(v => vec3(...v))).element(face).toVar();
    const up = array(FACE_UP.map(v => vec3(...v))).element(face).toVar();
    // rotation stored by rows (3 vec4 per slot): the components of dir = R · d are the dot products of the rows with d
    const r0 = rot.element(slot.mul(3)).xyz.toVar(), r1 = rot.element(slot.mul(3).add(1)).xyz.toVar(), r2 = rot.element(slot.mul(3).add(2)).xyz.toVar();
    const origin = ivec2(face.mul(P), slot.mul(P).add(rowStart)).toVar();
    const ts = 2.0 / P, acc = vec3(0.0).toVar();
    Loop(P, rows, ({ i, j }) => {
      const x0 = float(i).mul(ts).sub(1.0), x1 = x0.add(ts);
      const y0 = float(1.0).sub(float(j.add(rowStart)).mul(ts)), y1 = y0.sub(ts);
      const sa = areaTSL(x0, y0).sub(areaTSL(x0, y1)).sub(areaTSL(x1, y0)).add(areaTSL(x1, y1)).abs();
      const d = forward.add(right.mul(x0.add(ts * 0.5))).add(up.mul(y0.sub(ts * 0.5))).normalize().toVar();
      const dir = vec3(dot(r0, d), dot(r1, d), dot(r2, d)).toVar();
      const dx = dir.x, dy = dir.y, dz = dir.z;
      const basis = array([
        float(0.282095), dy.mul(0.488603), dz.mul(0.488603), dx.mul(0.488603),
        dx.mul(dy).mul(1.092548), dy.mul(dz).mul(1.092548), dz.mul(dz).mul(3.0).sub(1.0).mul(0.315392), dx.mul(dz).mul(1.092548), dx.mul(dx).sub(dy.mul(dy)).mul(0.546274),
      ]).element(coef);
      acc.addAssign(src.load(origin.add(ivec2(i, j))).rgb.mul(basis.mul(sa)));
    });
    const scale = array([1, 1 / c1, 1 / c1, 1 / c1, 1 / c2, 1 / c2, 1 / c2, 1 / c2, 1 / c2].map(v => float(v))).element(coef);
    return vec4(acc.mul(scale), 1.0);
  })();
}

/** atlas repacking: for all probes of one z layer, sum the partial sums of the 6 x BLOCKS columns and pack into three's 7 sub-volumes (same as three repackNode). Batch-target rows = capture order (x, then z, then y) */
function repackNode(batch, t, counts, sliceZ) {
  return Fn(() => {
    const ix = int(screenCoordinate.x), iy = int(screenCoordinate.y), nx = int(counts.x), nz = int(counts.z);
    const row = ix.add(sliceZ.mul(nx)).add(iy.mul(nx).mul(nz)).toVar();
    const c = [0, 1, 2, 3, 4, 5, 6, 7, 8].map(k => {
      let sum = batch.load(ivec2(k * 6 * BLOCKS, row));
      for (let m = 1; m < 6 * BLOCKS; m++) sum = sum.add(batch.load(ivec2(k * 6 * BLOCKS + m, row)));
      return sum;
    });
    return [vec4(c[0].xyz, c[1].x), vec4(c[1].yz, c[2].xy), vec4(c[2].z, c[3].xyz), vec4(c[4].xyz, c[5].x), vec4(c[5].yz, c[6].xy), vec4(c[6].z, c[7].xyz), vec4(c[8].xyz, 0.0)][t];
  })();
}

// Shared capture resources: used up synchronously within one step, so static bake and GI running alternately do not overwrite each other; batch targets and atlases are one per caller (makeCaptureTarget) and kept across steps
/** @type {any} */ let K = null;   // page-wide: the capture nodes and materials hold no renderer, so every engine on the page shares the one kit built on first use
function kit() {
  if (K) return K;
  const tex = () => texture(new THREE.Texture());
  K = { faceNode: tex(), srcNode: tex(), batchNode: tex(), batchStart: uniform(0, 'int'), counts: uniform(new THREE.Vector3()), sliceZ: uniform(0, 'int'),
    rotRows: Array.from({ length: BATCH * 3 }, () => new THREE.Vector4()), rots: Array.from({ length: BATCH }, () => new Array(9)), cams: makeCaptureCameras(0.05, 100),
    face: null, down: null, S: 0, P: 0, downMat: null, projMat: null, repack: [] };
  K.rot = uniformArray(K.rotRows, 'vec4');
  for (let t = 0; t < ATLAS; t++) {
    const m = new THREE.NodeMaterial(); m.outputNode = repackNode(K.batchNode, t, K.counts, K.sliceZ); m.depthTest = m.depthWrite = false; K.repack.push(m);
  }
  K.quad = new THREE.QuadMesh(K.repack[0]);
  return K;
}
const target2 = (w, h, o) => new THREE.RenderTarget(w, h, { type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, ...o });
/** Prepare cube targets, downsampling target and the two passes' materials for a resolution (rebuilt only when the resolution changes) */
function ensureSize(k, S) {
  if (k.S === S) return;
  const P = projectSize(S);
  k.face?.dispose(); k.down?.dispose(); k.downMat?.dispose(); k.projMat?.dispose();
  k.face = target2(6 * S, BATCH * S);
  k.down = P < S ? target2(6 * P, BATCH * P, { depthBuffer: false }) : null;
  k.faceNode.value = k.face.texture;
  k.srcNode.value = (k.down ?? k.face).texture;
  if (k.down) { k.downMat = new THREE.NodeMaterial(); k.downMat.outputNode = downNode(k.faceNode, S, P); k.downMat.depthTest = k.downMat.depthWrite = false; } else k.downMat = null;
  k.projMat = new THREE.NodeMaterial(); k.projMat.outputNode = projectNode(k.srcNode, P, k.batchStart, k.rot, bandFactors(S, P)); k.projMat.depthTest = k.projMat.depthWrite = false;
  k.S = S; k.P = P;
}

/**
 * Output of one capture, held by the caller and disposed after use: atlas is a half-float 3D target in three's atlas layout (read by readGrid, copied by giPool.copyBake), batch holds the projection partial sums (kept across steps).
 * @param {number[]} counts [nx, ny, nz] @returns {{ atlas: THREE.RenderTarget3D, batch: THREE.RenderTarget, counts: number[], dispose(): void }}
 */
export function makeCaptureTarget(counts) {
  const [nx, ny, nz] = counts;
  const atlas = new THREE.RenderTarget3D(nx, ny, ATLAS * (nz + 2 * PAD), { type: THREE.HalfFloatType, format: THREE.RGBAFormat, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false, depthBuffer: false });
  const batch = new THREE.RenderTarget(COLS, nx * ny * nz, { type: THREE.FloatType, format: THREE.RGBAFormat, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, depthBuffer: false });
  return { atlas, batch, counts, dispose() { atlas.dispose(); batch.dispose(); } };
}

/**
 * Generator capturing the SH of a group of probes: each step draws chunk probes (a multiple of BATCH) then yields, and the last step repacks the whole group into target.atlas. The caller decides how to space the steps
 * (a timer during loading, a per-frame budget during play); the page draws normally between steps, so the scene and renderer state changed here are restored every step.
 * Probe order as in three bake (x, then z, then y); position / rotation are given by (ix, iy, iz).
 * The scene set-up of each step is captureState (the other probe lights and the meshes include rejects hidden, around(), what three's bake did for us);
 * compileCapture builds the capture's programs ahead under the same one.
 * three's bounce helper meshes are not wanted: the static bake has direct light only, and GI bounce is read from the baked pool by the pool light (GIPoolLight.useBake).
 * only: capture just these probes (capture-order indices, ascending); uncaptured ones are 0 in the atlas (GI knows before capture which probes will be read, design §11.4-1). Omitted = capture all.
 * @param {any} e has renderer, scene, camera @param {{ counts: number[], target: ReturnType<typeof makeCaptureTarget>, position: (ix: number, iy: number, iz: number, out: THREE.Vector3) => void,
 *   rotation: ((ix: number, iy: number, iz: number, out: number[]) => void) | null, resolution: number, chunk?: number, near?: number, far?: number, only?: number[] | null,
 *   include?: (o: THREE.Object3D) => boolean, hidden?: () => (THREE.Object3D | THREE.Material)[], around?: () => (() => void) | void, live?: any[] }} o
 */
export function* captureSteps(e, o) {
  const [nx, ny, nz] = o.counts, n = nx * ny * nz, chunk = o.chunk ?? BATCH, r = e.renderer, k = kit();
  const S = captureSize(o.resolution), idx = (i, a) => { a[0] = i % nx; a[1] = Math.floor(i / (nx * nz)); a[2] = Math.floor(i / nx) % nz; return a; }, at = [0, 0, 0];
  // split the probes to capture into contiguous runs, each cut into groups of ≤ BATCH (projection writes batch-target rows at "batch start + slot", so a group must be contiguous); each step does chunk / BATCH groups
  /** @type {number[][]} */ const runs = [];
  if (o.only) { for (const i of o.only) { const last = runs.at(-1); if (last && last[1] === i) last[1]++; else runs.push([i, i + 1]); } } else runs.push([0, n]);
  /** @type {number[][]} */ const pieces = [];
  for (const [a, b] of runs) for (let b0 = a; b0 < b; b0 += BATCH) pieces.push([b0, Math.min(BATCH, b - b0)]);
  const per = Math.max(1, Math.round(chunk / BATCH)), steps = Math.max(1, Math.ceil(pieces.length / per)), state = captureState(e, o);
  for (let step = 0, first = true; step < steps; step++, first = false) {
    try {
      state.enter(first);
      borrowRenderer(r, () => {
        freshFrame(r);
        ensureSize(k, S);
        setCaptureRange(k.cams, o.near ?? 0.05, o.far ?? e.camera.far);
        k.batchNode.value = o.target.batch.texture;
        // when capturing only part, uncaptured probes are cleared to 0 in the batch target (the target is reused across bricks, otherwise it holds another brick's values): they are 0 in the atlas and readers skip them by offset w
        if (first && o.only) { r.setClearColor(0x000000, 0); r.setRenderTarget(o.target.batch); r.clear(); }
        for (const [b0, count] of pieces.slice(step * per, (step + 1) * per)) {
          for (let slot = 0; slot < BATCH; slot++) {
            const m = k.rots[slot];
            if (slot < count && o.rotation) { idx(b0 + slot, at); o.rotation(at[0], at[1], at[2], m); } else m.splice(0, 9, 1, 0, 0, 0, 1, 0, 0, 0, 1);
            for (let row = 0; row < 3; row++) k.rotRows[slot * 3 + row].set(m[row], m[row + 3], m[row + 6], 0);   // column-major -> row row (projection takes dot products by row)
          }
          // camera and projection use the same R: texel direction = R · in-face direction
          placeCameras(k.cams, count, (slot, out) => { idx(b0 + slot, at); o.position(at[0], at[1], at[2], out); out.addScalar(SHIFT); }, o.rotation ? (slot, out) => { for (let q = 0; q < 9; q++) out[q] = k.rots[slot][q]; } : null, S);
          r.autoClear = true;
          r.setRenderTarget(k.face);
          r.render(e.scene, k.cams);
          r.autoClear = false;
          if (k.down) { r.setRenderTarget(k.down); k.quad.material = k.downMat; k.quad.render(r); }
          k.batchStart.value = b0;
          o.target.batch.viewport.set(0, b0, COLS, count);
          r.setRenderTarget(o.target.batch);
          k.quad.material = k.projMat; k.quad.render(r);
          o.target.batch.viewport.set(0, 0, COLS, n);
        }
        if (step === steps - 1) repack(r, k, o.target);
      }, { scene: e.scene });
    } finally { state.exit(); }   // put back before the pause: a normal frame never sees what was hidden or the stand-in sun
    yield;
  }
}

// Context identity participates in Three's pipeline key and follows deferred compilation.
// Cache once per parent context so each probe step can reuse its compiled materials.
const probeContexts = new WeakMap();
function probeContext(parent) {
  let entry = probeContexts.get(parent);
  if (!entry || entry.version !== parent.version) {
    entry = { version: parent.version, node: context(parent, { threedogProbeCapture: true }) };
    probeContexts.set(parent, entry);
  }
  return entry.node;
}

/**
 * The scene as a capture draws it, the one place that sets it up (captureSteps for the draw, compileCapture for its programs ahead of time).
 * enter() hides the other probe lights (but live) and the meshes include rejects, runs around(), and does what three's own bake did for us: xr and the
 * inspector off, the scene matrices updated once and frozen, the SunLights swapped for directional lights over the casters (three's replaceSunLights),
 * every shadow map drawn at most once per capture (needsUpdate on the first step, autoUpdate off). exit() puts all of it back.
 * Every program the capture builds depends on this state (the light set, fog, environment), so a compile ahead of the capture must see the same one.
 * @param {any} e has renderer, scene, camera
 * @param {{ include?: (o: THREE.Object3D) => boolean, hidden?: () => (THREE.Object3D | THREE.Material)[], around?: () => (() => void) | void, live?: any[] }} o
 * @returns {{ enter(first?: boolean): void, exit(): void }}
 */
function captureState(e, o) {
  const r = e.renderer, scene = e.scene;
  /** @type {any} */ let was = null;
  return {
    enter(first = false) {
      // the scene's tracked sets, not a walk: on a 31k-mesh town two walks with these tests were 70 ms of every step (staticSets, sceneLights)
      const hide = [], lights = sceneLights(scene);
      // include() is game code: record every restoration target before the first visibility edit.
      was = { hide, undo: null, context: r.contextNode, xr: r.xr?.enabled, insp: r.inspector?.enabled,
        autoMat: scene.matrixWorldAutoUpdate, shadows: [], suns: null, restoreLevels: visIndexOf(scene).saveLevels() };
      for (const x of lights) if (x.visible && (x.isLightProbe || (x.isLightProbeGrid && !o.live?.includes(x)))) { x.visible = false; hide.push(x); }
      if (o.hidden) { for (const x of o.hidden()) if (x.visible) { x.visible = false; hide.push(x); } }
      else if (o.include) { const { statics, others } = staticSets(scene); for (const set of [statics, others]) for (const x of set) if (x.visible && !o.include(x)) { x.visible = false; hide.push(x); } }
      r.contextNode = probeContext(was.context);
      was.undo = o.around?.();
      if (r.xr) r.xr.enabled = false;
      if (r.inspector) r.inspector.enabled = false;
      // not forced: what the main view would update; a step draws six faces per probe batch, one update for all of them
      if (was.autoMat) { scene.updateMatrixWorld(); scene.matrixWorldAutoUpdate = false; }
      // three's replaceSunLights walks the scene for its suns, then for every caster: only when there is a sun to replace (the GI's stand-in already hid the engine's)
      let sun = false;
      for (const l of lights) if (/** @type {any} */ (l).isSunLight && l.visible && l.castShadow) sun = true;
      was.suns = sun ? replaceSunLights(scene) : null;
      for (const l of /** @type {Set<any>} */ (sceneLights(scene))) {
        if (!l.castShadow || !l.shadow) continue;
        was.shadows.push([l.shadow, l.shadow.autoUpdate]); l.shadow.autoUpdate = false;
        if (first) l.shadow.needsUpdate = true;
      }
    },
    exit() {
      if (!was) return;
      const w = was; was = null;
      r.contextNode = w.context;
      for (const [sh, auto] of w.shadows) sh.autoUpdate = auto;
      if (w.suns) restoreSunLights(scene, w.suns);
      scene.matrixWorldAutoUpdate = w.autoMat;
      if (r.xr) r.xr.enabled = w.xr;
      if (r.inspector) r.inspector.enabled = w.insp;
      try { w.undo?.(); }
      finally { for (const x of w.hide) x.visible = true; w.restoreLevels?.(); }
    },
  };
}

/**
 * Build the programs a capture with these options draws, behind the loading screen instead of in the first capture (which draws synchronously: every
 * lit material of the scene again for the capture's light set, seconds of frame). Two steps under the one capture state (captureState):
 *  - compileForTarget: the lit programs, compiled in parallel; the state is set only while three collects the work items.
 *  - one hidden capture draw: the stand-in sun's shadow pass (three picks a shadow pass's program per drawn object inside its own draw, ShadowNode's render
 *    object function, which compileAsync never sees; the startup's hidden warm-up frame is there for the same reason) and the projection quads, into a
 *    throwaway target. The lit draw itself hits the programs compiled in the first step.
 * The cameras sit at the view camera and frustum culling is off for both steps, so every object in the scene is built, not only the ones a first batch of
 * probes happens to see. One compileAsync at a time on a renderer: the caller chains it after any other.
 * @param {any} e @param {{ resolution: number, near?: number, far?: number, include?: (o: THREE.Object3D) => boolean, hidden?: () => (THREE.Object3D | THREE.Material)[], around?: () => (() => void) | void, live?: any[] }} o
 * @returns {Promise<void>}
 */
export function compileCapture(e, o) {
  const r = e.renderer, k = kit(), state = captureState(e, o), culled = [];
  ensureSize(k, captureSize(o.resolution));
  setCaptureRange(k.cams, o.near ?? 0.05, o.far ?? e.camera.far);
  placeCameras(k.cams, BATCH, (slot, out) => out.copy(e.camera.position), null, k.S);
  const enter = (first = false) => { state.enter(first); e.scene.traverse(x => { if (x.frustumCulled) { culled.push(x); x.frustumCulled = false; } }); };
  const exit = () => { for (const x of culled.splice(0)) x.frustumCulled = true; state.exit(); };
  return compileForTarget(r, e.scene, k.cams, k.face, { enter, exit }).then(() => {
    if (e.phase === 'disposed') return;   // the engine went away while the items built: nothing left to draw into
    try {
      enter(true);   // first: every shadow map draws once
      borrowRenderer(r, () => {
        freshFrame(r); r.autoClear = true; r.setRenderTarget(k.face); r.render(e.scene, k.cams); r.autoClear = false;
        // the projection quads into a throwaway target of the kind a bake uses: a quad's program is built on its first draw too
        const t = makeCaptureTarget([1, 1, 1]);
        try {
          k.batchNode.value = t.batch.texture;
          if (k.down) { r.setRenderTarget(k.down); k.quad.material = k.downMat; k.quad.render(r); }
          r.setRenderTarget(t.batch); k.quad.material = k.projMat; k.quad.render(r);
          repack(r, k, t);
        } finally { t.dispose(); }
      }, { scene: e.scene });
    } finally { exit(); }
  });
}

/** batch target -> atlas: for each z layer and each of the 7 sub-volumes, draw one full-layer quad; the padding layers at both ends copy the adjacent layer so filtering does not read into the next sub-volume */
function repack(r, k, target) {
  const [nx, ny, nz] = target.counts, atlas = target.atlas, padded = nz + 2 * PAD;
  k.counts.value.set(nx, ny, nz);
  atlas.viewport.set(0, 0, nx, ny);
  for (let iz = 0; iz < nz; iz++) {
    k.sliceZ.value = iz;
    for (let t = 0; t < ATLAS; t++) {
      k.quad.material = k.repack[t];
      const layers = [t * padded + PAD + iz];
      if (iz === 0) layers.push(t * padded);
      if (iz === nz - 1) layers.push(t * padded + PAD + nz);
      for (const layer of layers) { r.setRenderTarget(atlas, layer); k.quad.render(r); }
    }
  }
}

