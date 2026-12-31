// Retain undisturbed tiles of an existing directional depth map. Each
// moving/cutout caster dirties both its old and its new footprint. Redraw
// everything covering those tiles, including stationary background casters.
import { Matrix4, Vector3 } from 'three/webgpu';

import { magnitude, meshBounds } from './opaqueInputs.js';

const SIDE = 16, CELLS = SIDE * SIDE;
const clip = new Matrix4(), transform = new Matrix4();
const absProjection = new Matrix4(), absView = new Matrix4(), absVP = new Matrix4();
const center = new Vector3(), extent = new Vector3();

function affine(m) {
  return m[3] === 0 && m[7] === 0 && m[11] === 0 && m[15] === 1;
}

function project(o, tiles, j, padX, padY) {
  const b = meshBounds(o);
  if (b) {
    const m = transform.multiplyMatrices(clip, o.matrixWorld).elements;
    b.getCenter(center); b.getSize(extent).multiplyScalar(.5);
    if (affine(o.matrixWorld.elements)) {
      const x = m[0]*center.x + m[4]*center.y + m[8]*center.z + m[12];
      const y = m[1]*center.x + m[5]*center.y + m[9]*center.z + m[13];
      const w = Math.abs(m[0])*extent.x + Math.abs(m[4])*extent.y + Math.abs(m[8])*extent.z;
      const h = Math.abs(m[1])*extent.x + Math.abs(m[5])*extent.y + Math.abs(m[9])*extent.z;
      // Bound float error from large world translations. An unrepresentable
      // projection stays on the full redraw path.
      const round = roundoff(o.matrixWorld, absVP, b);
      if (Number.isFinite(x+y+w+h+round) && round < .5) {
        tiles[j]   = tile(1+x-w-padX-round);
        tiles[j+1] = tile(1-y-h-padY-round);
        tiles[j+2] = tile(1+x+w+padX+round);
        tiles[j+3] = tile(1-y+h+padY+round);
        return;
      }
    }
  }
  tiles[j] = tiles[j+1] = 0;
  tiles[j+2] = tiles[j+3] = SIDE-1;
}

function roundoff(world, vp, b) {
  const a = world.elements, c = vp.elements;
  const u = Math.max(1, b.magnitude ?? 0);
  const x = Math.max(u, Math.abs(b.min.x), Math.abs(b.max.x));
  const y = Math.max(u, Math.abs(b.min.y), Math.abs(b.max.y));
  const z = Math.max(u, Math.abs(b.min.z), Math.abs(b.max.z));
  if (!(Math.max(x, y, z) < 1e10)) return Infinity;
  let error = Math.max(c[12], c[13]);
  for (let i = 0; i < 3; ++i) {
    const v = Math.abs(a[i])*x + Math.abs(a[i+4])*y + Math.abs(a[i+8])*z + Math.abs(a[i+12]);
    if (!(v < 1e10)) return Infinity;
    error += v * Math.max(c[4*i], c[4*i+1]);
  }
  return error * 32 * 2 ** -23;
}

const tile = x => Math.min(SIDE-1, Math.max(0, Math.floor(x * (SIDE/2))));
function mark(rows, a, j) {
  const bits = (2 << a[j+2]) - (1 << a[j]);
  for (let y = a[j+1]; y <= a[j+3]; ++y) rows[y] |= bits;
}
function dirty(rows, a, j) {
  const bits = (2 << a[j+2]) - (1 << a[j]);
  for (let y = a[j+1]; y <= a[j+3]; ++y) if (rows[y] & bits) return true;
  return false;
}

// Only called on a real redraw. A successful full pass also establishes
// a baseline. The generation is not trusted again if the render fails.
export function updateRegions(entry, inputs, g, target, camera, reuse) {
  const n = inputs.indices.length, { width, height } = target;
  if (n < SIDE || width < SIDE || height < SIDE || inputs.detail ||
      !affine(camera.projectionMatrix.elements) || !affine(camera.matrixWorldInverse.elements) ||
      !magnitude(absProjection, camera.projectionMatrix) || !magnitude(absView, camera.matrixWorldInverse)) {
    entry.tiles = null;
    return null;
  }
  let grid = entry.tiles;
  if (!grid || grid.versions.length !== n) {
    entry.tiles = grid = { versions: new Float64Array(n), footprints: new Uint8Array(n*4), rows: new Uint16Array(SIDE) };
    reuse = false;
  }
  const { rows, versions, footprints } = grid;
  rows.fill(0);
  absVP.multiplyMatrices(absProjection, absView);
  clip.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  for (let i = 0; i < n; i++) {
    if (reuse && versions[i] === inputs.versions[i]) continue;
    const j = i * 4;
    if (reuse) mark(rows, footprints, j);
    project(g.objects[inputs.indices[i]], footprints, j, 6 / width, 6 / height);
    versions[i] = inputs.versions[i];
    if (reuse) mark(rows, footprints, j);
  }
  if (!reuse) return null;
  let count = 0;
  const rects = [];
  for (let y = 0; y < SIDE; ++y) {
    const row = rows[y];
    for (let x = 0; x < SIDE;) {
      if (!(row & (1 << x))) { ++x; continue; }
      const from = x++;
      while (row & (1 << x)) ++x;
      count += x - from;
      rects.push(Math.floor(from * width / SIDE), Math.floor(y * height / SIDE),
        Math.floor(x * width / SIDE), Math.floor((y+1) * height / SIDE));
    }
  }
  if (!count || count >= CELLS / 2) return null;
  const skip = new WeakSet();
  // Both submission paths consume the same dirty-footprint decision.
  // The bitset is only meaningful for this registration of the tree.
  let mask;
  if (g.db?.contract && !g.db.contract.fallback && !g.db.contract.pending) {
    const words = Math.ceil(g.slots.length / 32);
    if (!grid.mask || grid.mask.length < words) grid.mask = new Uint32Array(words);
    mask = grid.mask.fill(0);
  }
  let saved = 0;
  for (let i = 0; i < n; i++) if (!dirty(rows, footprints, i*4)) {
    const dense = inputs.indices[i];
    skip.add(g.objects[dense]);
    if (mask) {
      const slot = g.slots[dense];
      mask[slot >>> 5] |= 1 << (slot & 31);
    }
    saved++;
  }
  return saved ? { skip, mask, tree: g.tree, registration: g.tree?.rebuilds,
    retained: CELLS - count, rects: Uint32Array.from(rects) } : null;
}
