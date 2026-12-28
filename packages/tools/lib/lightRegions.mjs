// Light regions: which cells of a picture are window, interior, ceiling, floor, under furniture, open floor, sunlit floor...
// The one definition the native lighting gate (packages/native/examples/lighting-gate.mjs) and the browser inn gate (examples/showcase-inn/inn-gate.mjs) both read.
// Regions are never hand-placed pixel boxes: they come from the scene's geometry, one sample per GRID x GRID pixel cell, so the same code reads a villa, an apartment and an inn.
//
// Two parts, so the geometry source can change without a second definition of the regions:
//   1. a geometry source fills `cell` (what is at the centre of each cell): cellsFromAov (the native path tracer's AOV buffer) or cellsFromRays (rays into any scene, e.g. a three-mesh-bvh);
//   2. classifyRegions turns `cell` into the region masks (this is the definition).
// The regions come from one reference geometry and are used for every picture of that view: the same cells are measured in every tier, so a difference is light, not region choice.
//
//   window   no hit (sky), or the camera ray crosses a pane before its hit      interior  hit, with a surface within COVERED m straight above (a roof over it)
//   ceiling  interior, normal down                                              floor     normal up, at the floor level (the lowest big horizontal level, see floorLevel)
//   floorIn  floor that is covered      sunFloor floorIn in direct sun (the shadow ray to the sun reaches it); the other two exclude it:
//   under    floorIn with a surface < UNDER m above (furniture)      open  floorIn with nothing within OPEN m above

export const GRID = 4;            // analysis cell in pixels: averages out per-pixel noise and TAA jitter; the glass raycast runs once per cell
export const COVERED = 8;         // m: a surface this close straight above = under a roof (rooms are < 6 m high; open sky returns "none within 200 m")
export const UNDER = 1.0;         // m: geometry within this above a floor point = under furniture (task definition: about 1 m)
export const OPEN = 1.5;          // m: nothing within this above = open floor; the gap to UNDER keeps the two classes apart
export const PANE_AREA = 1.0;     // m2: a window pane is at least this big (a pane box's wide side x height); smaller glass (rails, fixtures) does not define "near the window"
export const MIN_CELLS = 100;     // a region needs this many cells (0.3 % of a 240 x 135 grid) in the reference to be judged
export const FLOOR_SHARE = 0.15;  // floor level = the lowest 0.1 m height band holding this share of all up-facing cells (a step, a pool bottom or a table top is not "the floor")
export const NO_ROOF = 1e4;       // m: "up" of a cell with nothing above it (any value >= COVERED means open sky)
export const REGION_MASKS = ['window', 'interior', 'ceiling', 'floor', 'floorIn', 'under', 'open', 'sunFloor', 'sky', 'shadowed'];

// Both the glass buffer and the colour averages have exactly one entry per complete cell.
export function checkRegionSize(W, H) {
  if (![W, H].every(n => Number.isSafeInteger(n) && n > 0 && n % GRID === 0))
    throw new RangeError(`lighting regions: --size ${W}x${H} must be a positive multiple of ${GRID} on both axes`);
}

/** The per-cell geometry a source fills. hit/glass/sun are 0 or 1; p* is the hit position, ny its normal's y (nx, nz the rest: only the ray source fills them, the regions use ny), up the distance straight up; label indexes `labels` (-1 = none, only the ray source knows names).
 *  @param {number} N @returns {Cells} */
export function newCells(N) {
  return { N, hit: new Uint8Array(N), glass: new Uint8Array(N), px: new Float32Array(N), py: new Float32Array(N), pz: new Float32Array(N), ny: new Float32Array(N), nx: new Float32Array(N), nz: new Float32Array(N), sun: new Uint8Array(N), up: new Float32Array(N), label: new Int16Array(N).fill(-1), labels: [] };
}

/**
 * Geometry source 1: the native path tracer's AOV buffer (room-view --aov): 12 floats per pixel (position xyz, hit, normal xyz, ..., sun visibility at [7], distance up at [8]),
 * then one glass-hit distance per GRID-sized cell at the end. Reads the pixel at each cell's centre.
 * @param {{ camPos: number[] }} meta @param {Float32Array} f the whole buffer @param {number} W @param {number} H @returns {Cells}
 */
export function cellsFromAov(meta, f, W, H) {
  checkRegionSize(W, H);
  const gw = W / GRID, gh = H / GRID, cell = newCells(gw * gh), glassT = f.subarray(W * H * 12), cp = meta.camPos;
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx, p = ((gy * GRID + GRID / 2) * W + gx * GRID + GRID / 2) * 12;   // the pixel at the cell's centre
    const hit = f[p + 3] > 0.5;
    cell.hit[k] = hit ? 1 : 0;
    // The Native AOV stores 1e4 for a missed pane. Glass can have only sky behind it.
    const solidT = hit ? Math.hypot(f[p] - cp[0], f[p + 1] - cp[1], f[p + 2] - cp[2]) : Infinity;
    cell.glass[k] = glassT[k] !== 1e4 && glassT[k] < solidT ? 1 : 0;
    if (hit) {
      cell.px[k] = f[p]; cell.py[k] = f[p + 1]; cell.pz[k] = f[p + 2]; cell.ny[k] = f[p + 5]; cell.sun[k] = f[p + 7] > 0.5 ? 1 : 0; cell.up[k] = f[p + 8];
    }
  }
  return cell;
}

/**
 * Geometry source 2: rays into any scene (the inn's three-mesh-bvh), one camera ray per cell centre, then a shadow ray to the sun and a ray straight up from each hit.
 * `scene.cast(origin, dir)` returns the nearest solid hit { t, point: [x,y,z], normal: [x,y,z] (facing the ray), label } or null; `scene.castGlass` the nearest see-through pane's t or Infinity.
 * @param {{ cast: (o: number[], d: number[]) => ({ t: number, point: number[], normal: number[], label?: string } | null), castGlass?: (o: number[], d: number[]) => number, sunDir: number[] }} scene
 * @param {{ pos: number[], target: number[], fov: number }} cam fov = vertical, degrees @param {number} W @param {number} H @returns {Cells}
 */
export function cellsFromRays(scene, cam, W, H) {
  checkRegionSize(W, H);
  const gw = W / GRID, gh = H / GRID, cell = newCells(gw * gh), eps = 1e-3;
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const norm = a => { const l = Math.hypot(...a); return [a[0] / l, a[1] / l, a[2] / l]; };
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const fwd = norm(sub(cam.target, cam.pos)), right = norm(cross(fwd, [0, 1, 0])), upv = cross(right, fwd), tanH = Math.tan(cam.fov * Math.PI / 360);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx, sx = ((gx + 0.5) * GRID / W * 2 - 1) * tanH * W / H, sy = (1 - (gy + 0.5) * GRID / H * 2) * tanH;
    const d = norm([fwd[0] + right[0] * sx + upv[0] * sy, fwd[1] + right[1] * sx + upv[1] * sy, fwd[2] + right[2] * sx + upv[2] * sy]);
    const h = scene.cast(cam.pos, d);
    if (scene.castGlass) cell.glass[k] = scene.castGlass(cam.pos, d) < (h?.t ?? Infinity) ? 1 : 0;
    if (!h) continue;
    const [x, y, z] = h.point, n = h.normal, o = [x + n[0] * eps, y + n[1] * eps, z + n[2] * eps];
    cell.hit[k] = 1; cell.px[k] = x; cell.py[k] = y; cell.pz[k] = z; cell.nx[k] = n[0]; cell.ny[k] = n[1]; cell.nz[k] = n[2];
    cell.sun[k] = scene.cast(o, scene.sunDir) ? 0 : 1;
    const roof = scene.cast(o, [0, 1, 0]);
    cell.up[k] = roof ? roof.t : NO_ROOF;
    if (h.label) { let i = cell.labels.indexOf(h.label); if (i < 0) i = cell.labels.push(h.label) - 1; cell.label[k] = i; }
  }
  return cell;
}

/**
 * The region masks of one picture's geometry. `panes` are the see-through boxes [x0,y0,z0,x1,y1,z1]; the big vertical ones define the distance to the window.
 * @param {Cells} cell @param {number[][]} panes
 * @returns {{ m: Record<string, Uint8Array>, count: Record<string, number>, paneDist: Float32Array, floorY: number | null, panes: number }}
 */
export function classifyRegions(cell, panes) {
  const N = cell.N, m = {}; for (const n of REGION_MASKS) m[n] = new Uint8Array(N);
  const upFacing = [];
  for (let k = 0; k < N; k++) {
    const hit = cell.hit[k] === 1, glassFront = cell.glass[k] === 1;
    m.window[k] = !hit || glassFront ? 1 : 0;
    m.sky[k] = !hit && !glassFront ? 1 : 0;
    if (!hit || glassFront) continue;
    const covered = cell.up[k] < COVERED;
    m.interior[k] = covered ? 1 : 0;
    m.ceiling[k] = covered && cell.ny[k] < -0.8 ? 1 : 0;
    m.shadowed[k] = cell.sun[k] ? 0 : 1;
    if (cell.ny[k] > 0.8) upFacing.push(k);
  }
  // the level comes from covered surfaces when there are enough (a room's floor), else from all: an outdoor ground seen through a window is often the lowest big plane and is not the floor of the room
  const roofed = upFacing.filter(k => cell.up[k] < COVERED), y0 = floorLevel((roofed.length >= MIN_CELLS ? roofed : upFacing).map(k => cell.py[k]));
  // distance to the nearest big pane, horizontal (the window plane distance for any camera, windows in view or not)
  const big = panes.filter(b => Math.max(b[3] - b[0], b[5] - b[2]) * (b[4] - b[1]) >= PANE_AREA && b[4] - b[1] >= 0.6);
  const paneDist = new Float32Array(N).fill(Infinity);
  if (y0 !== null) for (const k of upFacing) {
    if (Math.abs(cell.py[k] - y0) > 0.15) continue;
    m.floor[k] = 1;
    if (cell.up[k] >= COVERED) continue;
    m.floorIn[k] = 1;
    if (cell.sun[k]) m.sunFloor[k] = 1;   // direct sun is its own class: neither "under" nor shaded open floor
    else if (cell.up[k] < UNDER) m.under[k] = 1;
    else if (cell.up[k] >= OPEN) m.open[k] = 1;
    for (const b of big) paneDist[k] = Math.min(paneDist[k], Math.hypot(Math.max(b[0] - cell.px[k], 0, cell.px[k] - b[3]), Math.max(b[2] - cell.pz[k], 0, cell.pz[k] - b[5])));
  }
  const count = {}; for (const n in m) count[n] = m[n].reduce((a, v) => a + v, 0);
  return { m, count, paneDist, floorY: y0, panes: big.length };
}

/** The floor level: heights of the up-facing surfaces in 0.1 m bands; the lowest band (with its upper neighbour) holding FLOOR_SHARE of them. null with nothing up-facing. @param {number[]} ys */
export function floorLevel(ys) {
  if (!ys.length) return null;
  let lo = Infinity;
  for (const y of ys) lo = Math.min(lo, y);
  const c = []; for (const y of ys) { const b = Math.floor((y - lo) / 0.1); c[b] = (c[b] ?? 0) + 1; }
  for (let b = 0; b < c.length; b++) if ((c[b] ?? 0) + (c[b + 1] ?? 0) >= FLOOR_SHARE * ys.length) return lo + (b + 1) * 0.1;
  return lo;
}

/** @typedef {{ N: number, hit: Uint8Array, glass: Uint8Array, px: Float32Array, py: Float32Array, pz: Float32Array, ny: Float32Array, nx: Float32Array, nz: Float32Array, sun: Uint8Array, up: Float32Array, label: Int16Array, labels: string[] }} Cells */
