// The shading point's layer share on a real GPU (render/giCoverRead.js coverShare, the function the GI light calls): a GIPool takes a cover window from an analytic height field
// (an open walkway: a 3 m deep roof slab over a floor, no walls, and a closed box house beside it), a fragment pass draws the share f and the sky share of a grid of world points
// as colour, and the readback is compared point by point with the share computed on the CPU copy of the cover maps (giCoverRead.js coverShareAt, the four texel
// neighbourhood). The browser backends and native run this one file; what it proves that the Node arithmetic cannot is that the layer a shading point gets on the GPU (the texel
// address with the ring offsets, the four loads, the weights, the sky average) is the layer the CPU criterion gives at the same point.
import * as THREE from 'three/webgpu';
import { vec2, vec3, vec4, uniform, texture, screenCoordinate } from 'three/tsl';
import { GIPool } from '../../render/giPool.js';
import { coverShare, coverShareAt } from '../../render/giCoverRead.js';
import { readLayer } from '../../render/backend.js';

/**
 * @param {any} renderer @param {{ size?: number, spacing?: number }} [o]
 * @returns {Promise<{ points: number, maxDiffF: number, maxDiffSky: number, maxDiffOpen: number, minOpen: number, mixed: number, edgeBand: number, texel: number, profile: number[], bandOk: boolean, monotone: boolean, hardOutside: boolean, backend: string }>}
 */
export async function coverShareCheck(renderer, { size = 128, spacing = 1 } = {}) {
  // the world: a walkway roof (x -4..4, z 0.0..3.0, slab 3.0..3.2 over a floor at 0) and a box house (x 5..9, z -4..0, roof 3.2, floor slab -0.2)
  const inWalk = (x, z) => x >= -4 && x <= 4 && z >= 0.013 && z <= 3.013, inHouse = (x, z) => x >= 5 && x <= 9 && z >= -4 && z <= 0;
  const world = { top: (x, z) => inWalk(x, z) || inHouse(x, z) ? 3.2 : 0, bottom: (x, z) => inHouse(x, z) ? -0.2 : 0 };
  const pool = new GIPool(renderer, { capacity: 4, spacing, window: [size / 16, 4, size / 16], cover: { size, draw: function* (r) {
    const t = pool.cover.texel, w = r.x1 - r.x0, h = r.z1 - r.z0, top = new Float32Array(w * h), bottom = new Float32Array(w * h);
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) { const x = pool.cover.lat0 + (r.x0 + i + 0.5) * t, z = pool.cover.lat0 + (r.z0 + j + 0.5) * t; top[j * w + i] = world.top(x, z); bottom[j * w + i] = world.bottom(x, z); }
    return Promise.resolve({ top, bottom });
  } } });
  const ring = pool.cover;
  ring.moveTo(-size / 2 + 3, -size / 2 + 5);   // an odd window origin: the ring offsets are not zero
  for (let i = 0; i < 200 && !ring.at; i++) { await new Promise(r => setTimeout(r, 16)); ring.advance(); }
  const t = ring.texel, step = 0.05, X0 = -8, Z0 = -6, W = 520, H = 220, Y = 1.5;   // sample points: 5 cm grid over x -8..18, z -6..5
  const m = { size: ring.size, texel: t, base: pool.coverBase };
  // screenCoordinate is the pixel centre already (x + 0.5)
  // an upward normal: open is the openness of the open texels as stored (giCoverRead.js coverShare)
  const share = coverShare(texture(pool.offset.texture), vec3(screenCoordinate.x.mul(step).add(X0), Y, screenCoordinate.y.mul(step).add(Z0)), vec3(0, 1, 0),
    uniform(new THREE.Vector2(ring.x0, ring.z0)), uniform(new THREE.Vector2(ring.ox, ring.oz)), m);
  const mat = new THREE.NodeMaterial(); mat.outputNode = vec4(share.f, share.sky, share.open, 1); mat.depthTest = mat.depthWrite = false;
  const rt = new THREE.RenderTarget(W, H, { type: THREE.FloatType, depthBuffer: false, generateMipmaps: false }), quad = new THREE.QuadMesh(mat);
  const prev = renderer.getRenderTarget();
  renderer.setRenderTarget(rt); quad.render(renderer); renderer.setRenderTarget(prev);
  const px = await readLayer(renderer, rt, W, H, 0);
  // the CPU's share: giCoverRead.js coverShareAt (the one CPU definition) on the CPU copy of the maps
  const maps = ring.maps(), cpu = (x, z) => coverShareAt(maps, [x, Y, z], [0, 1, 0], t, [ring.x0, ring.z0]);
  let worst = null, maxDiffF = 0, maxDiffSky = 0, maxDiffOpen = 0, minOpen = 1, mixed = 0, hardOutside = true;
  const profile = [], zs = [];
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x = X0 + (i + 0.5) * step, z = Z0 + (j + 0.5) * step, c = cpu(x, z), q = (j * W + i) * 4, f = px[q];
    if (Math.abs(f - c.f) > maxDiffF) worst = { x: +x.toFixed(3), z: +z.toFixed(3), gpu: f, cpu: c.f };
    maxDiffF = Math.max(maxDiffF, Math.abs(f - c.f));
    if (c.f > 0) maxDiffSky = Math.max(maxDiffSky, Math.abs(px[q + 1] - c.sky));
    maxDiffOpen = Math.max(maxDiffOpen, Math.abs(px[q + 2] - c.open)); minOpen = Math.min(minOpen, c.open);
    if (f > 1e-6 && f < 1 - 1e-6) mixed++; else if (f !== 0 && f !== 1) hardOutside = false;
    if (Math.abs(x - 0.025) < 0.01 && z > -1 && z < 1.2) { profile.push(+f.toFixed(3)); zs.push(z); }   // along z through the walkway's roof edge (z 0.013), x = 0
  }
  // the profile through the eave line: 0 outside, 1 under the roof, one texel of transition, rising only
  const inBand = profile.filter(v => v > 0 && v < 1).length, monotone = profile.every((v, i) => !i || v >= profile[i - 1] - 1e-6);
  const out = { worst, points: W * H, maxDiffF: +maxDiffF.toExponential(2), maxDiffSky: +maxDiffSky.toExponential(2), maxDiffOpen: +maxDiffOpen.toExponential(2), minOpen: +minOpen.toFixed(3), mixed, edgeBand: inBand * step, texel: t, profile: profile.filter((_, i) => i % 4 === 0),
    bandOk: inBand * step <= t + 2 * step && profile[0] === 0 && profile[profile.length - 1] === 1, monotone, hardOutside, backend: renderer.backend?.isWebGPUBackend ? 'webgpu' : 'webgl2' };
  mat.dispose(); rt.dispose(); pool.dispose();
  return out;
}
