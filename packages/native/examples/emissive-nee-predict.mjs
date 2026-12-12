#!/usr/bin/env node
// CPU prediction for the rtGI emissive NEE (docs/plans/done/2026-12-05-r4b-emissive-design.md, step 0): does one light sample beat the cosine ray by enough?
// On the floor receivers of scene/emissive.js (REGIONS.A / REGIONS.B, 8 x 8 points each) it runs, per point, two one-sample estimators of the irradiance that
// emissive meshes give, and their relative variance (variance / mean²):
//   (a) today's rtGI first bounce: a cosine ray, E = PI * Le of the first emissive surface it meets (rtGI.js: L * PI);
//   (b) the planned NEE: pick a mesh by power, a triangle by area, a uniform point on it (the √u map), E = Le cosθx |cosθy| / (d² pdf_A), cut at 100 m.
// R = median over the points of relVar(b) / relVar(a). The design's rule: R_A <= 0.25 keeps the plan; R_B > 1 means MIS goes into step 3.
// Mirrors of the GPU: the alias tables are the bytes buildAliasTable writes (lightStore.js) and are read the way _rtPickAlias reads them (cell from u.x, accept on u.y);
// the triangle table is one area-weighted segment per mesh with global alias indices; triangles come from the mesh's own index / position buffers times its
// matrixWorld; the cosine direction is _rtCosineDir; Le is emissive × intensity × emissiveMap (only with a map and uvs), zero where an alphaTest base map is
// cut out (_rtAlphaSolid reads the map's alpha at mip 0); random numbers come from _rtPcg.
// Occlusion: only emissive surfaces block (the design's "no occlusion" for the room and the props; emitters must still hide each other, or (a) and (b) would not
// have the same mean: the checker box's back faces). Both estimators share that rule, so their means agree; the script prints the gap as a self-check.
// Both estimators start at the ray origin P + N * 0.01 (rtGI's offset). Measuring NEE from P itself would bias the partition: the cosine ray sees the emitters
// from 1 cm higher (+0.8 % under a 2.6 m ceiling, more for emitters close to the surface), so NEE uses the same origin for d, ωi and its shadow ray.
// Differences left on purpose: textures are read nearest at mip 0 (the GPU filters at mip log2(1 + d)).
// --scenes also counts the emitters of the existing scenes with the same predicate (bedroom from the glb's JSON chunk: its textures cannot load in Node).
// Pure Node: three's math and geometry classes only, no renderer. Usage: node examples/emissive-nee-predict.mjs [--samples N] [--scenes]
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { buildAliasTable } from '../src/lightStore.js';

const argv = process.argv.slice(2);
const val = (f, d) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : d; };
const SAMPLES = Number(val('--samples', 1e5));
const GRID = 8;                 // 8 x 8 = 64 receivers per view
const EMIT_MAX_TRIS = 65536;    // the design's registration cap (3.1, S2)
const T_MAX = 100;              // rtGI's cosine ray length (rtGI.js); NEE is cut at the same distance (3.3, S7)
const PI = Math.PI;
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;   // _rtLum

// ---------------------------------------------------------------- the emitter predicate (design 3.1, copied here until step 2 makes it src/emitters.js)
/** Why a mesh is not an emitter, or null when it is. Same four rules as the design: the ray scene takes it (collectObject), the emissive colour is not black,
 *  not a glow stand-in (none of the scenes measured here pass `glow:` to a pool source; step 2 asks sources.js), not instanced / batched / skinned / morphed. */
function notEmitter(o) {
  const m = Array.isArray(o.material) ? o.material[0] : o.material;
  if (!m || m.transmission > 0 || m.transparent) return 'not in ray scene';
  if (!m.emissive || (m.emissive.r === 0 && m.emissive.g === 0 && m.emissive.b === 0)) return 'not emissive';
  if (o.isInstancedMesh || o.isBatchedMesh || o.isSkinnedMesh || o.morphTargetInfluences?.length) return 'instanced';
  return null;
}
const meshesOf = (scene) => { const out = []; scene.traverseVisible(o => { if (o.isMesh && o.geometry?.attributes?.position?.itemSize === 3) out.push(o); }); return out; };

// ---------------------------------------------------------------- random numbers: _rtPcg / _rtRand (rtNodes.js) in uint32 arithmetic
function pcg(v) {
  const state = (Math.imul(v >>> 0, 747796405) + 2891336453) >>> 0;
  const word = Math.imul(((state >>> (((state >>> 28) + 4) >>> 0)) ^ state) >>> 0, 277803737) >>> 0;
  return ((word >>> 22) ^ word) >>> 0;
}
function rng(seed) { let s = pcg(seed); return () => { s = pcg(s); return (s >>> 8) * (1 / 16777216); }; }

// ---------------------------------------------------------------- alias tables, read like _rtPickAlias(aliasIdx, base, count, u2)
function aliasView(bytes) { return { f: new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4), u: new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4) }; }
function pickAlias(t, base, count, ux, uy) {
  const k = base + Math.min(Math.floor(ux * count), count - 1);
  const y = uy < t.f[k * 4] ? k : t.u[k * 4 + 1];
  return { y, pdf: t.f[y * 4 + 2] };
}

// ---------------------------------------------------------------- textures: nearest texel at mip 0 (DataTexture RGBA8), sRGB decoded to linear
const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
function texel(tex, u, v, out) {
  const { data, width, height } = tex.image;
  const fx = u - Math.floor(u), fy = v - Math.floor(v);   // RepeatWrapping
  const i = (Math.min(height - 1, Math.floor(fy * height)) * width + Math.min(width - 1, Math.floor(fx * width))) * 4;
  const srgb = tex.colorSpace === 'srgb';
  for (let c = 0; c < 3; c++) out[c] = srgb ? srgbToLinear(data[i + c] / 255) : data[i + c] / 255;
  out[3] = data[i + 3] / 255;
  return out;
}

// ---------------------------------------------------------------- registration: the two-level table (design 3.1)
function register(scene) {
  scene.updateMatrixWorld(true);
  const all = meshesOf(scene), picked = [], dropped = [];
  for (const o of all) {
    const why = notEmitter(o);
    if (why === 'instanced') dropped.push({ name: o.name, why });
    if (why) continue;
    const g = o.geometry, pos = g.attributes.position, idx = g.index, triCount = idx ? idx.count / 3 : pos.count / 3;
    const areas = new Float64Array(triCount), a = [0, 0, 0].map(() => [0, 0, 0]);
    for (let t = 0; t < triCount; t++) {
      for (let k = 0; k < 3; k++) { const v = idx ? idx.getX(t * 3 + k) : t * 3 + k; a[k][0] = pos.getX(v); a[k][1] = pos.getY(v); a[k][2] = pos.getZ(v); }
      areas[t] = triArea(a[0], a[1], a[2]);
    }
    const objArea = areas.reduce((s, x) => s + x, 0);
    const e = o.matrixWorld.elements;
    const det = Math.abs(e[0] * (e[5] * e[10] - e[6] * e[9]) - e[4] * (e[1] * e[10] - e[2] * e[9]) + e[8] * (e[1] * e[6] - e[2] * e[5]));
    const worldArea = objArea * det ** (2 / 3);   // R3: exact for uniform scale; only the weights use it, the pdf divides by the true world area
    const m = Array.isArray(o.material) ? o.material[0] : o.material, k = m.emissiveIntensity ?? 1;
    const colorLum = lum(m.emissive.r, m.emissive.g, m.emissive.b);
    picked.push({ o, m, triCount, areas, power: colorLum * k * worldArea * PI, key: worldArea * colorLum * (k > 0 ? k : 1) });   // emissiveMap counts as its brightest texel (1)
  }
  // Largest key first; a whole mesh goes in if it fits, else it is skipped and the next one is tried (S2)
  picked.sort((x, y) => y.key - x.key);
  const meshes = [];
  let tris = 0;
  for (const p of picked) { if (tris + p.triCount > EMIT_MAX_TRIS) { dropped.push({ name: p.o.name, tris: p.triCount, why: 'over cap' }); continue; } p.triBase = tris; tris += p.triCount; meshes.push(p); }
  const meshAlias = aliasView(buildAliasTable(meshes.map(p => p.power)));
  // One area alias per mesh, end to end; alias indices made global (segment start + local index)
  const triBytes = new Uint8Array(Math.max(1, tris) * 16);
  for (const p of meshes) {
    const seg = buildAliasTable(Array.from(p.areas));
    triBytes.set(seg, p.triBase * 16);
    const u = new Uint32Array(triBytes.buffer, p.triBase * 16, p.triCount * 4);
    for (let i = 0; i < p.triCount; i++) u[i * 4 + 1] += p.triBase;
  }
  const triAlias = aliasView(triBytes);
  // World-space triangles of every registered mesh (the GPU reads index + position buffers and multiplies by emitXf; static scene, so once here)
  for (const p of meshes) p.world = worldTris(p.o);
  return { meshes, meshAlias, triAlias, tris, dropped, powerTotal: meshes.reduce((s, p) => s + p.power, 0) };
}

function triArea(a, b, c) {
  const e1 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], e2 = [c[0] - a[0], c[1] - a[1], c[2] - a[2]];
  return 0.5 * Math.hypot(e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]);
}

/** Per triangle: v0, e1, e2 in world space (9 floats) and the three vertex indices, from the geometry's index / position buffers times matrixWorld */
function worldTris(o) {
  const g = o.geometry, pos = g.attributes.position, idx = g.index, n = idx ? idx.count / 3 : pos.count / 3, e = o.matrixWorld.elements;
  const v = new Float64Array(n * 9), ids = new Uint32Array(n * 3), w = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
  for (let t = 0; t < n; t++) {
    for (let k = 0; k < 3; k++) {
      const vi = idx ? idx.getX(t * 3 + k) : t * 3 + k, x = pos.getX(vi), y = pos.getY(vi), z = pos.getZ(vi);
      ids[t * 3 + k] = vi;
      w[k][0] = e[0] * x + e[4] * y + e[8] * z + e[12]; w[k][1] = e[1] * x + e[5] * y + e[9] * z + e[13]; w[k][2] = e[2] * x + e[6] * y + e[10] * z + e[14];
    }
    for (let c = 0; c < 3; c++) { v[t * 9 + c] = w[0][c]; v[t * 9 + 3 + c] = w[1][c] - w[0][c]; v[t * 9 + 6 + c] = w[2][c] - w[0][c]; }
  }
  return { v, ids, n };
}

// ---------------------------------------------------------------- surface: Le luminance at barycentrics (w0, b1, b2), as _rtSurfaceAt will read it
const _tx = [0, 0, 0, 0];
function leLum(p, prim, b1, b2) {
  const m = p.m, k = m.emissiveIntensity ?? 1, uv = p.o.geometry.attributes.uv;
  let r = m.emissive.r * k, g = m.emissive.g * k, b = m.emissive.b * k;
  if (uv && (m.emissiveMap || (m.alphaTest > 0 && m.map))) {
    const ids = p.world.ids, w0 = 1 - b1 - b2;
    const u = uv.getX(ids[prim * 3]) * w0 + uv.getX(ids[prim * 3 + 1]) * b1 + uv.getX(ids[prim * 3 + 2]) * b2;
    const v = uv.getY(ids[prim * 3]) * w0 + uv.getY(ids[prim * 3 + 1]) * b1 + uv.getY(ids[prim * 3 + 2]) * b2;
    if (m.alphaTest > 0 && m.map && texel(m.map, u, v, _tx)[3] < m.alphaTest) return 0;   // cut out: rays pass, NEE gets Le = 0
    if (m.emissiveMap) { texel(m.emissiveMap, u, v, _tx); r *= _tx[0]; g *= _tx[1]; b *= _tx[2]; }
  }
  return lum(r, g, b);
}

// ---------------------------------------------------------------- rays against the registered emitters (Möller–Trumbore, double-sided, alpha cut-outs skipped)
const _hit = { t: 0, p: null, prim: 0, b1: 0, b2: 0 };
function trace(T, ox, oy, oz, dx, dy, dz, tMin, tMax, anyHit) {
  let best = tMax, found = false;
  for (const p of T.meshes) {
    const { v, n } = p.world, cut = p.m.alphaTest > 0 && p.m.map;
    for (let t = 0; t < n; t++) {
      const o9 = t * 9, ax = v[o9], ay = v[o9 + 1], az = v[o9 + 2], e1x = v[o9 + 3], e1y = v[o9 + 4], e1z = v[o9 + 5], e2x = v[o9 + 6], e2y = v[o9 + 7], e2z = v[o9 + 8];
      const px = dy * e2z - dz * e2y, py = dz * e2x - dx * e2z, pz = dx * e2y - dy * e2x;
      const det = e1x * px + e1y * py + e1z * pz;
      if (Math.abs(det) < 1e-12) continue;
      const inv = 1 / det, sx = ox - ax, sy = oy - ay, sz = oz - az;
      const b1 = (sx * px + sy * py + sz * pz) * inv;
      if (b1 < 0 || b1 > 1) continue;
      const qx = sy * e1z - sz * e1y, qy = sz * e1x - sx * e1z, qz = sx * e1y - sy * e1x;
      const b2 = (dx * qx + dy * qy + dz * qz) * inv;
      if (b2 < 0 || b1 + b2 > 1) continue;
      const tt = (e2x * qx + e2y * qy + e2z * qz) * inv;
      if (tt <= tMin || tt >= best) continue;
      if (cut && leLumCut(p, t, b1, b2)) continue;
      best = tt; found = true;
      _hit.t = tt; _hit.p = p; _hit.prim = t; _hit.b1 = b1; _hit.b2 = b2;
      if (anyHit) return true;
    }
  }
  return found;
}
/** True where an alphaTest base map is cut out at these barycentrics (the any-hit test _rtAlphaSolid makes) */
function leLumCut(p, prim, b1, b2) {
  const uv = p.o.geometry.attributes.uv, ids = p.world.ids, w0 = 1 - b1 - b2;
  if (!uv) return false;
  const u = uv.getX(ids[prim * 3]) * w0 + uv.getX(ids[prim * 3 + 1]) * b1 + uv.getX(ids[prim * 3 + 2]) * b2;
  const v = uv.getY(ids[prim * 3]) * w0 + uv.getY(ids[prim * 3 + 1]) * b1 + uv.getY(ids[prim * 3 + 2]) * b2;
  return texel(p.m.map, u, v, _tx)[3] < p.m.alphaTest;
}

// _rtBasis + _rtCosineDir: cosine-weighted direction around N
function cosineDir(N, ux, uy, out) {
  const sgn = N[2] >= 0 ? 1 : -1, a = -1 / (sgn + N[2]), b = N[0] * N[1] * a;
  const T = [1 + sgn * N[0] * N[0] * a, sgn * b, -sgn * N[0]], B = [b, sgn + N[1] * N[1] * a, -N[1]];
  const r = Math.sqrt(ux), phi = 2 * PI * uy, lx = r * Math.cos(phi), ly = r * Math.sin(phi), lz = Math.sqrt(Math.max(0, 1 - ux));
  for (let c = 0; c < 3; c++) out[c] = T[c] * lx + B[c] * ly + N[c] * lz;
  const l = Math.hypot(out[0], out[1], out[2]); out[0] /= l; out[1] /= l; out[2] /= l;
  return out;
}

// ---------------------------------------------------------------- the two estimators at one receiver
function receiver(T, P, N, seed) {
  const rnd = rng(seed), dir = [0, 0, 0];
  let sa = 0, qa = 0, sb = 0, qb = 0;
  const ox = P[0] + N[0] * 0.01, oy = P[1] + N[1] * 0.01, oz = P[2] + N[2] * 0.01;
  for (let s = 0; s < SAMPLES; s++) {
    // (a) cosine ray, first emissive surface met within 100 m
    cosineDir(N, rnd(), rnd(), dir);
    const ea = trace(T, ox, oy, oz, dir[0], dir[1], dir[2], 0.001, T_MAX, false) ? PI * leLum(_hit.p, _hit.prim, _hit.b1, _hit.b2) : 0;
    sa += ea; qa += ea * ea;
    // (b) one NEE sample: mesh by power, triangle by area, uniform point (√u)
    const u1 = rnd(), u2 = rnd(), u3 = rnd(), u4 = rnd(), u5 = rnd(), u6 = rnd();
    let eb = 0;
    if (T.powerTotal > 0) {
      const pm = pickAlias(T.meshAlias, 0, T.meshes.length, u1, u2), p = T.meshes[pm.y];
      const pt = pickAlias(T.triAlias, p.triBase, p.triCount, u3, u4), prim = pt.y - p.triBase, v = p.world.v, o9 = prim * 9;
      const e1 = [v[o9 + 3], v[o9 + 4], v[o9 + 5]], e2 = [v[o9 + 6], v[o9 + 7], v[o9 + 8]];
      const cx = e1[1] * e2[2] - e1[2] * e2[1], cy = e1[2] * e2[0] - e1[0] * e2[2], cz = e1[0] * e2[1] - e1[1] * e2[0], cl = Math.hypot(cx, cy, cz);
      const Aw = 0.5 * cl;
      if (Aw > 0) {
        const su = Math.sqrt(u5), b1 = 1 - su, b2 = u6 * su;   // uniform point on the triangle (PBRT / MeshSurfaceSampler √u map)
        const x = [v[o9] + b1 * e1[0] + b2 * e2[0], v[o9 + 1] + b1 * e1[1] + b2 * e2[1], v[o9 + 2] + b1 * e1[2] + b2 * e2[2]];
        let wx = x[0] - ox, wy = x[1] - oy, wz = x[2] - oz;   // from the ray origin P + N * 0.01, like the cosine ray (see the header)
        const d = Math.hypot(wx, wy, wz); wx /= d; wy /= d; wz /= d;
        const cosx = N[0] * wx + N[1] * wy + N[2] * wz;
        if (d < T_MAX && cosx > 0) {
          const Le = leLum(p, prim, b1, b2);
          const cosy = Math.abs((cx * wx + cy * wy + cz * wz) / cl);
          const pdfA = pm.pdf * pt.pdf / Aw;
          // _rtShadowRay( P + N * 0.01, ωi, d - 0.02 ), TMin 0.005, against the emitters only; d - 0.02 keeps the sampled triangle itself from blocking
          if (Le > 0 && !trace(T, ox, oy, oz, wx, wy, wz, 0.005, d - 0.02, true)) eb = Le * cosx * cosy / (d * d * pdfA);
        }
      }
    }
    sb += eb; qb += eb * eb;
  }
  const ma = sa / SAMPLES, mb = sb / SAMPLES, va = qa / SAMPLES - ma * ma, vb = qb / SAMPLES - mb * mb;
  return { ma, mb, rva: va / (ma * ma), rvb: vb / (mb * mb), sea: Math.sqrt(va / SAMPLES), seb: Math.sqrt(vb / SAMPLES) };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b), h = s.length >> 1; return s.length % 2 ? s[h] : (s[h - 1] + s[h]) / 2; };
const q = (xs, f) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(f * xs.length))];

async function predict() {
  const { build, REGIONS } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene/emissive.js')));
  const { scene } = build();
  const T = register(scene);
  console.log(`emissive scene: ${T.meshes.length} emitter meshes, ${T.tris} triangles, power share: ${T.meshes.map(p => `${p.o.name || '?'} ${(100 * p.power / T.powerTotal).toFixed(1)}%`).join(', ')}`);
  const out = {};
  for (const view of ['A', 'B']) {
    const R = REGIONS[view], ratios = [], gaps = [];
    const t0 = performance.now();
    for (let i = 0; i < GRID; i++) for (let j = 0; j < GRID; j++) {
      const P = [R.x[0] + (R.x[1] - R.x[0]) * i / (GRID - 1), 0, R.z[0] + (R.z[1] - R.z[0]) * j / (GRID - 1)];
      const r = receiver(T, P, [0, 1, 0], pcg(i * GRID + j + (view === 'A' ? 0 : 1000)));
      ratios.push(r.rvb / r.rva);
      gaps.push(Math.abs(r.ma - r.mb) / Math.hypot(r.sea, r.seb));   // mean gap in standard errors: (a) and (b) estimate the same integral
    }
    out[view] = median(ratios);
    console.log(`view ${view}: R_${view} = median relVar(NEE)/relVar(cosine) = ${out[view].toFixed(4)}  (10%..90%: ${q(ratios, 0.1).toFixed(4)}..${q(ratios, 0.9).toFixed(4)}, min ${Math.min(...ratios).toFixed(4)}, max ${Math.max(...ratios).toFixed(4)})`);
    console.log(`  mean agreement (a) vs (b): median ${median(gaps).toFixed(2)} SE, max ${Math.max(...gaps).toFixed(2)} SE over ${ratios.length} receivers x ${SAMPLES} samples (${((performance.now() - t0) / 1000).toFixed(1)} s)`);
  }
  console.log(`verdict: R_A ${out.A <= 0.25 ? '<=' : '>'} 0.25 -> ${out.A <= 0.25 ? 'keep the rtGI first-bounce NEE plan' : 'back to design (more samples or ReSTIR)'}; R_B ${out.B > 1 ? '> 1 -> MIS in step 3' : '<= 1 -> partition, MIS only if step 3 item 6 fails'}`);
}

// ---------------------------------------------------------------- emitter counts of the existing scenes (design step 0 item 4)
async function countScenes() {
  for (const name of ['nightlights', 'metal-gi', 'manylights']) {
    const { build } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene', `${name}.js`)));
    const { scene } = build({});
    const T = register(scene);
    console.log(`${name}: ${T.meshes.length} emitter meshes, ${T.tris} triangles${T.dropped.length ? `, dropped ${T.dropped.length} (${[...new Set(T.dropped.map(d => d.why))].join(', ')})` : ''}`);
  }
  // Bedroom: walk the glb's JSON (nodes -> meshes -> primitives -> materials); emissive = emissiveFactor not black, blend / transmission are not in the ray scene
  const glb = process.env.THREEDOG_BEDROOM || 'Z:/Lucent/scenes/imported/nc_bedroom_day/nc_bedroom_day.glb';
  if (!existsSync(glb)) { console.log(`bedroom: glb not found (${glb}), not counted`); return; }
  const buf = readFileSync(glb), len = buf.readUInt32LE(12), J = JSON.parse(buf.toString('utf8', 20, 20 + len));
  const emissiveMat = (i) => {
    const m = J.materials?.[i]; if (!m) return false;
    const f = m.emissiveFactor || [0, 0, 0];
    return (f[0] || f[1] || f[2]) && m.alphaMode !== 'BLEND' && !m.extensions?.KHR_materials_transmission;
  };
  let meshes = 0, tris = 0; const names = [];
  for (const n of J.nodes || []) {
    if (n.mesh === undefined) continue;
    const prims = J.meshes[n.mesh].primitives;
    // rays see only the first material of a multi-material three mesh; GLTFLoader turns each primitive into its own mesh, so each counts alone
    for (const p of prims) {
      if (!emissiveMat(p.material) || (p.mode ?? 4) !== 4) continue;
      meshes++; tris += (p.indices !== undefined ? J.accessors[p.indices].count : J.accessors[p.attributes.POSITION].count) / 3;
      names.push(J.materials[p.material].name);
    }
  }
  console.log(`bedroom: ${meshes} emitter meshes, ${tris} triangles${names.length ? ` (materials: ${[...new Set(names)].join(', ')})` : ''}`);
}

if (argv.includes('--scenes')) await countScenes();
else await predict();
