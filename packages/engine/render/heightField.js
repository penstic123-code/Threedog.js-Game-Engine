// A height map of the static built world seen from straight above (or below): the topmost (or lowest) surface's world y at every texel of a square around a point.
//
// Why a wheel: the fog's sky cover reads it as "what hides the sky over this point", and the GI probe layout will read it per chunk as "which cells sit under
// a roof"; one drawing code means one answer to "what counts as a roof" (isStaticMesh in staticGeometry.js: no ground vegetation, cut-out leaves, skinned bodies).
// solidCount (below) draws the same static set with the same camera: the signed count of faces under a probe row, the GI auto-lay's "buried in a solid" test.
//
// How: every renderable that is not a static casting mesh is hidden (staticSets in staticGeometry.js), then one render with an override material that writes the world y of the surface
// into a single-channel float target; the depth buffer keeps the nearest surface to the camera. Hiding instead of a render-object hook because 3dog.native has no
// such hook, so the same code runs on WebGPU, WebGL2 and native. What the map stores is the height above the far plane (`base`), never negative, so the cleared
// value 0 means "nothing here" without a negative clear colour (a clear colour is clamped on some backends); node() and read() hand back world y.
// Batched and far-held buildings count through their originals: engine.gfx.batching moves each original to RESERVED_LAYERS.batched (static meshes, still in the scene) and
// draws an InstancedMesh, so the camera here sees that layer on top of the caller's mask and the InstancedMesh stays out (isStaticMesh). The same layer holds what hlod and
// assets.lod hide when far, beside the proxy or low level they draw: both are drawn here, which leaves the heights as they are (the same surfaces) and doubles a closed
// shape's count in solidCount (the same sign).
// shortcut: plain InstancedMesh / BatchedMesh (ground vegetation, crowds) are left out whole; a game that instances its walls by hand needs them as plain meshes here.
import { RenderTarget, NodeMaterial, BlendMode, NoBlending, MaterialBlending, CustomBlending, AddEquation, OneFactor, DoubleSide, OrthographicCamera, Matrix4, Vector4, NearestFilter, FloatType, HalfFloatType, RedFormat, RGBAFormat, DataUtils } from 'three/webgpu';
import { float, int, ivec2, vec2, vec4, uniform, texture, select, positionWorld, frontFacing, step, max, sqrt, cos, sin, mrt } from 'three/tsl';
import { borrowRenderer, readLayer } from './backend.js';
import { RESERVED_LAYERS } from './layers.js';
import { staticSets } from './staticGeometry.js';
import { codedError } from '../core/base/errorHints.js';

/** @internal A read started before a generator yields. Observe it now, keep the original rejection for the batch.
 * @template T @param {Promise<T>} read */
export function pendingRead(read) {
  read.catch(() => {});   // silent-ok: Promise.all reports the failure unless the generator was disposed
  return read;
}

/** Horizontal distances of the horizon taps of skyShare, metres: the first under a 3 m ceiling already gives a 70 degree horizon, the last reaches a building across a lane */
const RADII = [0.5, 1.5, 4, 10];
const DIRS = 8;
/** How far (metres) skyShare / skyShareAt look from a point: a changed patch of a top map changes the sky share of every point within this of it */
export const SKY_REACH = Math.max(...RADII);

/**
 * TSL: the share of the sky (0-1) a world point p sees over a top height map: per direction (8, turned by `turn` 0-1) the highest horizon out to RADII metres,
 * and 1 - sin(elevation) of it (the solid angle above a horizon at that elevation), averaged. Under a roof every horizon is near 90 degrees and the share near 0;
 * on open ground it is 1. Height-field sky occlusion as games do it for rain and sky light (Assassin's Creed Unity's world height map, Frostbite's sky visibility).
 * The fog's sky cover (modules/fog/skyCover.js) reads it per froxel; the GI's fallback under a roof (L0 x this share) reads skyShareAt, the same taps on the CPU,
 * precomputed per cover texel when a strip lands (giCover.js CoverRing), so a lit material's fragment shader carries none of the 32 taps.
 * @param {(xz: any) => any} height a top map's node() @param {any} p @param {any} [turn]
 */
export function skyShare(height, p, turn = float(0)) {
  let sum = float(0);
  for (let k = 0; k < DIRS; k++) {
    const a = float(k).add(turn).mul(2 * Math.PI / DIRS), dir = vec2(cos(a), sin(a));
    let top = float(0);   // sin of the highest horizon in this direction, 0 = the point's own level
    for (const rad of RADII) {
      const dy = height(p.xz.add(dir.mul(rad))).sub(p.y);
      top = max(top, dy.div(sqrt(dy.mul(dy).add(rad * rad))));
    }
    sum = sum.add(float(1).sub(top));
  }
  return sum.div(DIRS);   // no map drawn yet: every height reads far below, every horizon is flat, the share is 1
}

/** skyShare's taps on the CPU (turn 0), direction-major: tap k·RADII.length + r is direction k at RADII[r]; dx, dz its horizontal offset in metres */
export const SKY_TAPS = Array.from({ length: DIRS * RADII.length }, (_, i) => {
  const a = Math.floor(i / RADII.length) * 2 * Math.PI / DIRS, rad = RADII[i % RADII.length];
  return { dx: Math.cos(a) * rad, dz: Math.sin(a) * rad, rad };
});

/**
 * skyShare's sum on the CPU from the heights at its taps: heightOfTap(i) = the world y at SKY_TAPS[i] (NaN where nothing is: a flat horizon, as the TSL side's far-below value).
 * The one CPU definition: skyShareAt reads the taps at a world point, the GI's cover ring (giCover.js) at fixed texel offsets of its lattice.
 * @param {number} y @param {(i: number) => number} heightOfTap
 */
export function skyShareOf(y, heightOfTap) {
  let sum = 0;
  for (let k = 0, i = 0; k < DIRS; k++) {
    let top = 0;
    for (let r = 0; r < RADII.length; r++, i++) {
      const dy = heightOfTap(i) - y, rad = RADII[r];
      if (dy > 0) top = Math.max(top, dy / Math.sqrt(dy * dy + rad * rad));   // NaN (nothing) and below the point: flat
    }
    sum += 1 - top;
  }
  return sum / DIRS;
}

/**
 * SKY_TAPS on a lattice of texel edge t whose rows lie `stride` apart in a flat array: the whole-texel offset each tap lands on from a texel centre (di, dj: the texel
 * skyShareAt takes at that centre), its flat offset (off), where that texel's centre lies (dx, dz, rad: metres) and the largest offset on either axis (reach).
 * @param {number} t @param {number} stride
 */
export function latticeTaps(t, stride) {
  const n = SKY_TAPS.length, di = new Int32Array(n), dj = new Int32Array(n), off = new Int32Array(n), dx = new Float64Array(n), dz = new Float64Array(n), rad = new Float64Array(n);
  for (let q = 0; q < n; q++) {
    di[q] = Math.floor(0.5 + SKY_TAPS[q].dx / t); dj[q] = Math.floor(0.5 + SKY_TAPS[q].dz / t); off[q] = dj[q] * stride + di[q];
    dx[q] = di[q] * t; dz[q] = dj[q] * t; rad[q] = Math.hypot(dx[q], dz[q]);
  }
  return { di, dj, off, dx, dz, rad, reach: Math.max(...di.map(Math.abs), ...dj.map(Math.abs)) };
}

/**
 * The open-air openness of a surface point on the CPU: the cosine-weighted share of the sky an upward surface sees over a top map, against its own tangent plane.
 * skyShare's directions and radii on a lattice (latticeTaps); per direction the highest horizon above the plane, and cos² of its elevation there: the share of an upward
 * surface's irradiance from above a horizon at that elevation (GTAO's cosine-weighted slice integral, Jimenez et al. 2016), where skyShare's 1 - sin is the share of
 * solid angle (fog, rain). gx, gz = the surface's slope (dy/dx, dy/dz): ground that rises along the plane is no horizon, since three's environment light for the tilted
 * normal already leaves out what lies below the plane. The GI's cover ring (giCover.js CoverRing _open) stores it per texel for the open-air keep.
 * @param {number} y @param {number} gx @param {number} gz @param {Float32Array} heights top heights (world y, NaN where nothing is) on the lattice @param {number} at the point's index in heights
 * @param {{ off: Int32Array, dx: Float64Array, dz: Float64Array, rad: Float64Array }} taps latticeTaps for the lattice of heights
 */
export function openShareOf(y, gx, gz, heights, at, taps) {
  const inv2 = 1 / (1 + gx * gx + gz * gz), { off, dx, dz, rad } = taps, R = RADII.length;
  let sum = 0;
  for (let k = 0, i = 0; k < DIRS; k++) {
    let top2 = 0;   // sin² of the highest horizon above the tangent plane in this direction (squared: the sum wants cos² = 1 - sin², and no square root is taken)
    for (let r = 0; r < R; r++, i++) {
      const dy = heights[at + off[i]] - y, up = dy - gx * dx[i] - gz * dz[i];
      if (up > 0) top2 = Math.max(top2, up * up * inv2 / (dy * dy + rad[i] * rad[i]));   // NaN (nothing) fails the test: no horizon
    }
    sum += 1 - top2;
  }
  return sum / DIRS;
}

/**
 * skyShare on the CPU, the same directions (turn 0), radii and solid-angle sum: the share of the sky world point (x, y, z) sees over a top map read as heightAt(x, z)
 * (world y, NaN where nothing is). @param {(x: number, z: number) => number} heightAt @param {number} x @param {number} y @param {number} z
 */
export function skyShareAt(heightAt, x, y, z) {
  return skyShareOf(y, i => heightAt(x + SKY_TAPS[i].dx, z + SKY_TAPS[i].dz));
}

/** The batch layer's bit: originals behind engine.gfx.batching (and far-held hlod / assets.lod originals) sit there, and the height maps draw them */
const BATCHED_BIT = (1 << RESERVED_LAYERS.batched) >>> 0;
/** Metres above and below the centre the camera spans: the depth range of the map */
const REACH_Y = 500;
/** What node() returns where the map has nothing: -NOTHING (far below) for a top map, +NOTHING (far above) for a bottom map. The GI's cover maps store the same values (giCover.js) */
export const NOTHING = 1e9;

/**
 * Point the straight-down (or straight-up) orthographic camera at a w x h texel rectangle around (x, z): x ± half, z ± half·h/w, the same texel size on both axes.
 * Pixel centres are the texel centres, so a caller that wants samples on a lattice puts the lattice points half a texel in from the edges.
 * @param {any} cam @param {{ x: number, y: number, z: number, half: number, w: number, h: number, layers?: number }} at y = the camera's own height
 */
function aimAt(cam, { x, y, z, half, w, h, layers }) {
  const halfZ = half * h / w;
  cam.left = -half; cam.right = half; cam.top = halfZ; cam.bottom = -halfZ; cam.updateProjectionMatrix();
  cam.position.set(x, y, z); cam.updateMatrixWorld();
  // as three's shadow pass, what the main camera does not draw casts nothing here; plus the batch layer, where batched buildings keep their originals
  cam.layers.mask = ((layers ?? 1) | BATCHED_BIT) >>> 0;
}

/**
 * Draw the static casting meshes of `scene` with `mat` into the top-left w x h texels of `rt` (the rest cleared to 0): the one definition of "what a height map sees",
 * shared by the height maps and solidCount. Hides every renderable that is not a static (casting) mesh, draws one pass and puts them back. One pass per call, so a
 * caller can spread its passes over frames (giCover.js CoverRing draws one rectangle pass by pass within the GI frame budget). Only meshes inside the orthographic
 * camera's box are drawn: three's frustum culling, the camera spans exactly the rectangle.
 * targets: the renderer's MRT for the pass (solidCount's attachment clears and blending), null for a single target.
 * @param {any} renderer @param {any} scene @param {any} cam @param {any} rt @param {any} mat @param {boolean} castersOnly @param {number} w @param {number} h @param {any} [targets]
 */
function drawStatic(renderer, scene, cam, rt, mat, castersOnly, w, h, targets = null) {
  const hidden = [], full = rt.width;
  rt.viewport.set(0, 0, w, h);   // three's viewport on a render target: upper-left origin, rows as node shaders and readLayer count them
  // Only renderables are switched, so a parent's visibility is never left changed by a throw; one under a hidden parent draws nothing either way
  const { statics, others } = staticSets(scene);
  for (const o of others) if (o.visible) { o.visible = false; hidden.push(o); }
  if (castersOnly) for (const o of statics) if (o.visible && o.castShadow !== true) { o.visible = false; hidden.push(o); }
  try {
    borrowRenderer(renderer, () => {
      scene.overrideMaterial = mat; scene.background = null; scene.backgroundNode = null; scene.fogNode = null;
      renderer.shadowMap.autoUpdate = false;   // the sun's maps are drawn by the main render; this pass has no lights
      // three's switch for a pass without lighting: the scene's light set (and environment) leave every render object's key. With them in, each change of the
      // scene's lights (a lamp the light pool swaps in) rebuilt the render object of every static here, over a second per pass on a 27k-mesh town
      if (renderer.lighting) renderer.lighting.enabled = false;
      renderer.setClearColor(0x000000, 0); renderer.setRenderTarget(rt); renderer.setMRT(targets);
      renderer.render(scene, cam);
    }, { scene, camera: cam, clean: true });
  } finally { for (const o of hidden) o.visible = true; rt.viewport.set(0, 0, full, rt.height); }
}

/**
 * @param {any} renderer @param {{ size?: number, fromBelow?: boolean, castersOnly?: boolean }} [o]
 *   size: texels per side; fromBelow: the lowest surface instead of the topmost; castersOnly: only meshes with castShadow (what blocks the sun blocks the sky)
 */
export function heightField(renderer, { size = 256, fromBelow = false, castersOnly = true } = {}) {
  const rt = new RenderTarget(size, size, { depthBuffer: true, type: FloatType, format: RedFormat, minFilter: NearestFilter, magFilter: NearestFilter, generateMipmaps: false });
  const cam = new OrthographicCamera(-1, 1, 1, -1, 1, 2 * REACH_Y);
  cam.rotation.set(fromBelow ? Math.PI / 2 : -Math.PI / 2, 0, 0);   // looking down -Y (up = -Z), or up +Y (up = +Z)
  /** world -> clip matrix of the last draw, its centre and half-width, the texels it drew (w x h at the target's top-left), and the world y of stored 0 */
  const state = { on: 0, matrix: new Matrix4(), base: 0, cx: NaN, cz: NaN, half: 0, w: size, h: size, draws: 0 };
  const U = { matrix: uniform(state.matrix), base: uniform(0).onRenderUpdate(() => state.base), on: uniform(0).onRenderUpdate(() => state.on) };
  const mat = new NodeMaterial();
  mat.side = DoubleSide; mat.blending = NoBlending; mat.fog = false; mat.toneMapped = false; mat.name = 'HeightFieldMaterial';
  // height from the far plane's world y: the camera sits REACH_Y from the centre, so every surface within reach is > 0
  mat.outputNode = vec4(fromBelow ? positionWorld.y.sub(U.base) : U.base.sub(positionWorld.y), 0, 0, 1);
  const world = stored => fromBelow ? stored.add(U.base) : U.base.sub(stored);
  const tex = texture(rt.texture);   // one node for every lookup: one binding however many taps (skyShare reads 32)

  return {
    state,
    /** the target's texture: R = height from the far plane, 0 = nothing (node() and read() undo that) */
    texture: rt.texture,
    /**
     * Draw the map around (x, z), centre height y, half-width `half` metres in x. Hides what is not a static caster for the draw and puts it back.
     * texels = [w, h]: draw only a w x h rectangle of texels (into the target's top-left, the rest is cleared) covering x ± half and z ± half·h/w, the same texel size:
     * the GI's cover maps redraw only the strip that changed. node() reads a full draw (the default) only.
     * @param {any} scene @param {{ x: number, y?: number, z: number, half: number, texels?: number[], layers?: number }} at
     */
    draw(scene, { x, y = 0, z, half, texels = [size, size], layers }) {
      const [w, h] = texels;
      aimAt(cam, { x, y: y + (fromBelow ? -REACH_Y : REACH_Y), z, half, w, h, layers });
      state.base = fromBelow ? cam.position.y + cam.near : cam.position.y - cam.near;
      drawStatic(renderer, scene, cam, rt, mat, castersOnly, w, h);
      state.matrix.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
      state.cx = x; state.cz = z; state.half = half; state.w = w; state.h = h; state.on = 1; state.draws++;
    },
    /**
     * TSL: the world y of the surface above (or below) world (x, z) given as a vec2, or -1e9 (+1e9 for a bottom map) where nothing is or the point is off the map
     * @param {any} xz
     */
    node(xz) {
      // A camera-rendered target in three's convention (WebGPU, WebGL2 and 3dog.native alike): texel row 0 and uv v = 0 hold the top of the picture (NDC y = +1),
      // so NDC y maps to row (1 - v) * size with v = y * 0.5 + 0.5; read() counts rows the same way (readLayer is top row first), so the GPU and at() pick one texel.
      // Using v itself as a uv (GL's bottom-up habit) mirrors the map in z on every backend.
      const c = U.matrix.mul(vec4(xz.x, 0, xz.y, 1)), u = c.x.mul(0.5).add(0.5), v = c.y.mul(0.5).add(0.5);
      const inside = u.greaterThanEqual(0).and(u.lessThan(1)).and(v.greaterThan(0)).and(v.lessThanEqual(1));
      const s = tex.load(ivec2(int(u.mul(size)).clamp(0, size - 1), int(float(1).sub(v).mul(size)).clamp(0, size - 1))).x;
      return select(inside.and(s.greaterThan(0)).and(U.on.greaterThan(0.5)), world(s), float(fromBelow ? NOTHING : -NOTHING));
    },

    /**
     * The last draw on the CPU: world y per texel (w x h, top row first = -z side), NaN where nothing is. at(x, z) reads the texel under a world point (NaN off the map).
     * The pixels are taken when read() is called (the copy is queued then), so the next draw may go ahead before the promise resolves.
     * colOf(x) / rowOf(z): the column / row of a world x / z (-1 off the map), for copying whole rows.
     * @returns {Promise<{ size: number, w: number, h: number, data: Float32Array, at: (x: number, z: number) => number, colOf: (x: number) => number, rowOf: (z: number) => number }>}
     */
    async read() {
      const { w, h, base } = state, m = state.matrix.clone().elements;
      const px = await readLayer(renderer, rt, w, h, 0), data = new Float32Array(w * h);
      // the red channel of each texel: WebGPU (and native) hand back the R32F rows as stored, each row padded to 256 bytes; WebGL2 hands back unpadded rows of
      // `stride / w` channels. A strip 16 texels wide is padded, so the row stride is not w
      const stride = px.length / h, step = renderer.backend?.isWebGPUBackend ? 1 : stride / w;
      // the row stride comes from how the backend pads: unpadded (w texels) or, on WebGPU, whole 256-byte rows, the last included (three's copyTextureToBuffer). A backend
      // that left the last row short would give another stride and every index would read the wrong texel or undefined, i.e. silently "nothing here": refuse instead
      const whole = Number.isInteger(stride) && Number.isInteger(step) && (stride === w * step || (step === 1 && (stride * 4) % 256 === 0));
      if (!whole) throw codedError('gpu-readback-layout', `heightField.read: ${px.length} values for ${w} x ${h} texels is no whole row stride; the backend's readback layout changed`);
      for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const s = px[j * stride + i * step]; data[j * w + i] = s > 0 ? (fromBelow ? base + s : base - s) : NaN; }
      // top row first, as readLayer hands it back on every backend
      // the camera is axis-aligned (looking straight down or up), so the column depends on x only and the row on z only; -1 off the map
      const colOf = wx => { const u = (m[0] * wx + m[12]) * 0.5 + 0.5; return u >= 0 && u < 1 ? Math.floor(u * w) : -1; };
      const rowOf = wz => { const v = (m[9] * wz + m[13]) * 0.5 + 0.5; return v > 0 && v <= 1 ? Math.floor((1 - v) * h) : -1; };
      const at = (wx, wz) => { const c = colOf(wx), r = rowOf(wz); return c < 0 || r < 0 ? NaN : data[r * w + c]; };   // the same texels node() reads
      return { size, w, h, data, at, colOf, rowOf };
    },
    /** The last full draw for describe(): texels per side, metres across, centre (x, z) and draws so far; { size, drawn: false } before the first */
    info() { return state.on ? { size, metres: Math.round(2 * state.half), centre: [Math.round(state.cx), Math.round(state.cz)], draws: state.draws } : { size, drawn: false }; },
    dispose() { rt.dispose(); mat.dispose(); state.on = 0; },
  };
}

/** Color attachments of the solidCount target (rows go 4 per attachment, one per channel; four RGBA16F fit WebGPU's core 32 bytes per sample) */
const ATTACHMENTS = 4;
/** Probe rows per solidCount pass. Each pass draws the whole static set over the rectangle, so the passes, not the fragments, are the cost */
const SOLID_ROWS = 4 * ATTACHMENTS;
/** A row height no face is below: a channel without a row adds nothing */
const NO_ROW = -NOTHING;

/**
 * Buried or not, per texel and per probe row: the signed count of faces below height y_k on the vertical line through each texel centre, from below upwards:
 * a downward-facing face +1, an upward-facing face −1. Inside a solid (a thick floor slab, a foundation, a hill) the count is > 0: the solid's bottom is below the point
 * and its top above. In a room on a foundation it is 0 (the foundation's bottom +1, its top −1); over single-sheet terrain or a single-sheet floor it is ≤ 0 (only
 * upward faces); a single-sheet roof is above and adds nothing. A solid without a bottom face (only top and sides) reads as not buried: missed, never invented.
 * The GI's auto-lay (giCover.js coveredProbeCounts) skips buried lattice probes, so slabs and foundations do not fill the pool before visibility could rule them out.
 *
 * How: the height maps' camera and static set (drawStatic, the same castersOnly), looking down, so an upward face is front-facing. One additive draw per SOLID_ROWS rows
 * (4 per attachment, one per channel, the material's mrtNode): double-sided, no depth test, one + one blending on every attachment (the material's blending,
 * which the MRT names per attachment; the same factors lightmapComposite.js uses), the fragment writes
 * select(frontFacing, −1, +1) · step(y_fragment, y_k) per channel. RGBA16F: the counts are small integers, exact in fp16 up to 2048, and float16 blending is core on
 * WebGPU (float32 blending is an optional feature).
 * @param {any} renderer @param {{ size: number, castersOnly?: boolean }} o size = texels per side (the largest rectangle drawn)
 */
export function solidCount(renderer, { size, castersOnly = true }) {
  const rt = new RenderTarget(size, size, { count: ATTACHMENTS, depthBuffer: false, type: HalfFloatType, format: RGBAFormat, minFilter: NearestFilter, magFilter: NearestFilter, generateMipmaps: false });
  rt.textures.forEach((t, a) => { t.name = `rows${a}`; });   // MRT outputs find their attachment by texture name
  const cam = new OrthographicCamera(-1, 1, 1, -1, 1, 2 * REACH_Y);
  cam.rotation.set(-Math.PI / 2, 0, 0);   // looking down -Y: upward faces are front faces
  const rows = Array.from({ length: ATTACHMENTS }, () => uniform(new Vector4()));
  const mat = new NodeMaterial();
  mat.side = DoubleSide; mat.depthTest = false; mat.depthWrite = false; mat.fog = false; mat.toneMapped = false; mat.name = 'SolidCountMaterial';
  // one + one on colour and alpha: every channel is a row's count, so alpha must add like the rest (three's AdditiveBlending scales by source alpha)
  Object.assign(mat, { blending: CustomBlending, blendEquation: AddEquation, blendSrc: OneFactor, blendDst: OneFactor, blendEquationAlpha: AddEquation, blendSrcAlpha: OneFactor, blendDstAlpha: OneFactor });
  const y = positionWorld.y, sign = select(frontFacing, float(-1), float(1));
  mat.mrtNode = mrt(Object.fromEntries(rows.map((u, a) => [`rows${a}`, vec4(step(y, u.x), step(y, u.y), step(y, u.z), step(y, u.w)).mul(sign)])));
  // The renderer's MRT for the pass names only how each attachment is cleared and blended. three clears every attachment after the first to (0, 0, 0, 1) unless the
  // renderer's MRT names a clear colour (WebGPUBackend and WebGLBackend alike; a material mrtNode's clear colours are not read), which started the alpha row of
  // attachments 1-3 at 1. A renderer MRT blends only the attachments it names a blend mode for, hence MaterialBlending on each. The outputs stay on the material:
  // put in the renderer's MRT, the rows' uniform values stayed at the first pass's on WebGPU
  const targets = mrt({});
  rows.forEach((_, a) => targets.setClearColor(`rows${a}`, 0x000000, 0).setBlendMode(`rows${a}`, new BlendMode(MaterialBlending)));
  return {
    texture: rt.texture,
    /**
     * Draw and read the counts of a w x h texel rectangle around (x, z) (x ± half, z ± half·h/w; texel centres are where the counts are taken) for each height in ys.
     * A generator, one pass per next() (the caller spreads the passes over frames); each pass queues its readbacks at once. Its return value is a promise of the counts,
     * texel-major: out[(j·w + i)·ys.length + k] = the count at texel (i, j) (top row first = −z side, as heightField's read) under height ys[k].
     * @param {any} scene @param {{ x: number, z: number, half: number, texels: number[], ys: number[], layers?: number }} at
     * @returns {Generator<void, Promise<Int8Array>, void>}
     */
    *draw(scene, { x, z, half, texels, ys, layers }) {
      const [w, h] = texels, n = ys.length, mid = (Math.min(...ys) + Math.max(...ys)) / 2, reads = [];
      aimAt(cam, { x, y: mid + REACH_Y, z, half, w, h, layers });
      for (let p = 0; p * SOLID_ROWS < n; p++) {
        if (p) yield;
        rows.forEach((u, a) => u.value.set(...[0, 1, 2, 3].map(c => { const k = p * SOLID_ROWS + a * 4 + c; return k < n ? ys[k] : NO_ROW; })));
        drawStatic(renderer, scene, cam, rt, mat, castersOnly, w, h, targets);
        // queued now: the next pass may draw into the target before these resolve. Read g holds rows 4g..4g+3
        for (let a = 0; a < ATTACHMENTS && p * SOLID_ROWS + a * 4 < n; a++) reads.push(pendingRead(readLayer(renderer, rt, w, h, 0, 0, 0, a)));
      }
      return Promise.all(reads).then(all => {
        const out = new Int8Array(w * h * n);
        all.forEach((px, g) => {
          // four values per texel on every backend (RGBA); WebGPU pads each row to 256 bytes. Half floats come back as their bits (Uint16Array) or already as floats
          const stride = px.length / h, half16 = px instanceof Uint16Array;
          if (!Number.isInteger(stride) || stride < 4 * w) throw codedError('gpu-readback-layout', `solidCount: ${px.length} values for ${w} x ${h} RGBA texels is no whole row stride; the backend's readback layout changed`);
          for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) for (let c = 0; c < 4 && g * 4 + c < n; c++) {
            const v = px[j * stride + i * 4 + c];
            out[(j * w + i) * n + g * 4 + c] = Math.max(-128, Math.min(127, Math.round(half16 ? DataUtils.fromHalfFloat(v) : v)));
          }
        });
        return out;
      });
    },
    dispose() { rt.dispose(); mat.dispose(); },
  };
}
