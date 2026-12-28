// The buried-probe counts on a real GPU (render/heightField.js solidCount through render/giCoverDraw.js coverHeights and CoverRing), one code for the three backends: the
// gi-volume page runs it on WebGPU and WebGL2, packages/native/examples/solid-count-check.mjs on 3dog.native. Its own scene of boxes and a sheet with known answers:
// a 1 m thick slab (y 0..1), a 3 m foundation (y -3..0) under a 0.2 m roof slab (y 3..3.2) with nothing between (the room), a single upward sheet at y 0 (terrain).
// Analytic signed count under a height (downward faces +1, upward −1, below the height): 1 inside the slab and the foundation, 0 in the room, −1 over the sheet, 0 elsewhere.
// A ring window is drawn whole, then moved one cell up (only the counts are redrawn); every lattice point and probe row of the window must equal the analytic count both times.
// What the Node test cannot prove: the additive one + one blend and frontFacing on this backend (an upward face is front-facing from above), the half-float readback layout,
// and that the lattice texel centres land on the probe points. dispose() hands every texture back (gi.js _drop disposes the same coverHeights).
import * as THREE from 'three/webgpu';
import { CoverRing, TEXELS_PER_SPACING } from '../../render/giCover.js';
import { coverHeights } from '../../render/giCoverDraw.js';

/** The fixture's static casters: [size x, size y, size z, centre x, centre y, centre z] */
const BOXES = [[4, 1, 4, 0, 0.5, 0], [4, 3, 4, 10, -1.5, 0], [4, 0.2, 4, 10, 3.1, 0]];
/** The upward sheet: x -12..-8, z -2..2, y 0 */
const SHEET = { x0: -12, x1: -8, z0: -2, z1: 2, y: 0 };

/** The analytic signed count under height y at (x, z) @param {number} x @param {number} y @param {number} z */
export function solidTruth(x, y, z) {
  let n = 0;
  for (const [sx, sy, sz, cx, cy, cz] of BOXES) if (Math.abs(x - cx) < sx / 2 && Math.abs(z - cz) < sz / 2) { if (y > cy - sy / 2) n++; if (y > cy + sy / 2) n--; }
  if (x > SHEET.x0 && x < SHEET.x1 && z > SHEET.z0 && z < SHEET.z1 && y > SHEET.y) n--;
  return n;
}

/**
 * @param {any} renderer
 * @returns {Promise<{ points: number, wrong: number, firstWrong: any, buried: number, sheet: number, wrongAfterMove: number, buriedAfterMove: number, solidOnlyDrawn: boolean, texturesLeft: number }>}
 */
export async function solidCountCheck(renderer) {
  const scene = new THREE.Scene(), mat = new THREE.MeshBasicMaterial();
  for (const [sx, sy, sz, x, y, z] of BOXES) { const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat); m.position.set(x, y, z); m.castShadow = true; scene.add(m); }
  const sheet = new THREE.Mesh(new THREE.PlaneGeometry(SHEET.x1 - SHEET.x0, SHEET.z1 - SHEET.z0), mat);
  sheet.rotation.x = -Math.PI / 2; sheet.position.set((SHEET.x0 + SHEET.x1) / 2, SHEET.y, (SHEET.z0 + SHEET.z1) / 2); sheet.castShadow = true; scene.add(sheet);
  scene.updateMatrixWorld(true);
  const textures0 = renderer.info?.memory?.textures ?? 0;
  // spacing 1 m: probes at k + 0.5 on every axis, so no box face or sheet edge sits on a lattice point; 4 cells up = 17 rows
  const size = 128, spacing = 1, texel = spacing / TEXELS_PER_SPACING, heights = coverHeights(renderer, size), kinds = [];
  const ring = new CoverRing({ size, texel, lat0: spacing / 2 - texel / 2, rows: 4 * (TEXELS_PER_SPACING) + 1 }, {
    draw: (r, o) => { kinds.push(o.solidOnly); return heights.draw(scene, r, ring, 2, undefined, o); },
  });
  const settle = async () => { for (let i = 0; i < 300 && (ring.queue.length || !ring.at); i++) { await new Promise(res => setTimeout(res, 16)); ring.advance(); } };
  const compare = () => {
    const at = /** @type {any} */ (ring.at), L = TEXELS_PER_SPACING;
    let points = 0, wrong = 0, buried = 0, sheetN = 0, firstWrong = null;
    for (let Z = at.z / L; Z < (at.z + size) / L; Z++) for (let X = at.x / L; X < (at.x + size) / L; X++) for (let k = 0; k < ring.rows; k++) {
      const x = X * spacing + spacing / 2, z = Z * spacing + spacing / 2, y = (at.y + k) * spacing + spacing / 2, got = ring.solidAt(x, y, z), want = solidTruth(x, y, z);
      points++;
      if (got !== want) { wrong++; firstWrong ??= { x, y, z, got, want }; }
      if (got > 0) buried++;
      if (got < 0) sheetN++;
    }
    return { points, wrong, buried, sheet: sheetN, firstWrong };
  };
  ring.moveTo(-size / 2, -size / 2, -5); await settle();
  const a = compare();
  ring.moveTo(-size / 2, -size / 2, -1); await settle();   // one cell up: only the counts are redrawn
  const b = compare();
  heights.dispose(); mat.dispose();
  for (const m of scene.children) /** @type {any} */ (m).geometry.dispose();
  return { ...a, wrongAfterMove: b.wrong, buriedAfterMove: b.buried, solidOnlyDrawn: kinds.at(-1) === true && kinds.length === 2,
    texturesLeft: (renderer.info?.memory?.textures ?? 0) - textures0 };
}
