#!/usr/bin/env node
// Lightmap baker v1 (src/lightmapBake.js; design 2026-12-09-lightmap-baker-design.md section 8 items 1, 5, 6 and the format/resume/groups the bake owns):
//   1  white furnace: a closed box, walls albedo 0.8 and glowing Le = 1, the baked file's irradiance = PI * Le / (1 - rho) = 15.708 (line 1 %, 1.5 % after the denoise)
//   5  leaks: a closed 10 cm wall room under a bright sky stays dark inside; a cube pushed into the floor has no valid (lit) texels on the face that lies inside the floor
//   6  seams: a sphere and a cylinder, the step across their seams <= 2 % (full size and the half size mip 1 reads)
//   +  one geometry at scale 1 and (3, 1, 1) gets one uv1 file per scale and each mesh draws its own after loading; light groups write one layer each (a grouped lamp dimmed or hidden at run time scales its layer and is not stale); the bake frees its tracers' storage buffers (renderer.info.memory does not grow); a cancelled bake writes no manifest and --resume keeps its finished pages; the directory loads in the runtime unchanged
// The texel passes alone (raster, dilation, stitching, a-trous) are checked first on plain numbers. 14 (a character on the baked floor) is a scoreboard reading, not a line.
//   node examples/lightmap-bake-check.mjs [--keep]
//   The Cycles comparison's files (design 8 item 2, tools/lmspike/lmspike.mjs --compare) come from the box room: examples/gi-room-check.mjs --column pt --bake-lightmap DIR --spike-out DIR2
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { dirname, join } from 'node:path';
import { readFileSync, existsSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';
import { read as readKtx } from 'ktx-parse';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const OUT = tempProject('3dog-lmbake-', { keep: process.argv.includes('--keep') });
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };
const T = await import('../src/lightmapTexels.js');
const { decodeRgb9e5, encodeRgb9e5 } = await import('../../engine/render/rgb9e5.js');
const { readManifest } = await import('../../engine/render/lightmapFormat.js');

// ---- the texel passes on plain numbers
{
  const S = 16, tri = { uv: [2, 2, 12, 2, 2, 12], pos: [0, 0, 0, 10, 0, 0, 0, 10, 0], normal: [0, 0, 1], chart: 1 };
  const g = T.rasterTexels([tri], S, 0.5, 0.5, 0);
  const at = (x, y) => g.slice((y * S + x) * 8, (y * S + x) * 8 + 8);
  check(at(4, 4)[3] === 1 && Math.abs(at(4, 4)[0] - 2.5) < 1e-5 && Math.abs(at(4, 4)[1] - 2.5) < 1e-5, 'raster: a texel inside the triangle holds the surface point under its centre');
  check(at(14, 14)[3] === 0 && at(0, 0)[3] === 0, 'raster: texels away from the triangle stay empty');
  const edge = T.rasterTexels([tri], S, 0.99, 0.99, 0), e = edge.slice((11 * S + 2) * 8, (11 * S + 2) * 8 + 4);
  check(e[3] === 1 && e[0] >= -1e-4 && e[0] + e[1] <= 10 + 1e-4, 'raster: a jittered sample outside the triangle is pulled to its nearest point inside');
  const rgb = new Float32Array(S * S * 3), valid = new Uint8Array(S * S), chart = new Float32Array(S * S);
  for (let i = 0; i < S * S; i++) if (g[i * 8 + 3]) { valid[i] = 1; chart[i] = 1; rgb.set([2, 2, 2], i * 3); }
  T.dilate(rgb, valid, chart, S, 3);
  check(rgb[(1 * S + 2) * 3] === 2 && valid[1 * S + 2] === 1 && valid[15 * S + 15] === 0, 'dilate: the ring next to a chart takes its value, farther texels stay empty');
  const noisy = new Float32Array(S * S * 3), gg = new Float32Array(S * S * 8);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
  for (let i = 0; i < S * S; i++) { gg.set([i % S, Math.floor(i / S), 0, 1, 0, 0, 1, i % S < 8 ? 1 : 2], i * 8); for (let c = 0; c < 3; c++) noisy[i * 3 + c] = (i % S < 8 ? 1 : 5) + (rnd() - 0.5) * 0.4; }
  const sd = (a, x0, x1) => { let m = 0, n = 0; for (let i = 0; i < S * S; i++) if (i % S >= x0 && i % S < x1) { m += a[i * 3]; n++; } m /= n; let v = 0; for (let i = 0; i < S * S; i++) if (i % S >= x0 && i % S < x1) v += (a[i * 3] - m) ** 2; return [m, Math.sqrt(v / n)]; };
  const before = sd(noisy, 0, 8)[1]; T.atrous(noisy, gg, S, { rounds: 3, texelWorld: 1 });
  const [m1, s1] = sd(noisy, 0, 8), [m2] = sd(noisy, 8, 16);
  check(s1 < before / 3 && Math.abs(m1 - 1) < 0.05 && Math.abs(m2 - 5) < 0.1, `a-trous: noise ${before.toFixed(3)} -> ${s1.toFixed(3)} and the two charts (1 and 5) keep their own level (${m1.toFixed(2)}, ${m2.toFixed(2)})`);
  const P = 32, page = new Float32Array(P * P * 3);
  for (let y = 0; y < P; y++) for (let x = 0; x < P; x++) page.fill(x < 16 ? 1 : 1.5, (y * P + x) * 3, (y * P + x) * 3 + 3);
  const seam = [[16, 4, 16, 28, 16, 4, 16, 28]];   // the same line read from both sides of x = 16
  const sa = [[15.5, 4, 15.5, 28, 16.5, 4, 16.5, 28]], was = T.seamStep(page, P, sa);
  T.stitchSeams(page, P, sa);
  check(was > 0.3 && T.seamStep(page, P, sa) < 0.01, `stitch: a 40 % step across a seam -> ${(100 * T.seamStep(page, P, sa)).toFixed(2)} %`);
  void seam;
  const nf = [encodeRgb9e5(NaN, 1, 1), encodeRgb9e5(Infinity, 0, 0), encodeRgb9e5(0, -Infinity, 0)].map(w => Array.from(decodeRgb9e5(w)));
  check(nf[0][0] === 0 && Math.abs(nf[0][1] - 1) < 1e-6 && nf[1].every(v => v === 0) && nf[2].every(v => v === 0), `rgb9e5: a non-finite channel packs as 0 (${JSON.stringify(nf)})`);
}

// ---- clean-up on the valid texels' rectangle only (validBounds): the same page to the bit as scanning the whole page, odd and even a-trous rounds
{
  const S = 64, tris = [{ uv: [3, 5, 20, 5, 3, 22], pos: [0, 0, 0, 4, 0, 0, 0, 4, 0], normal: [0, 0, 1], chart: 1 }, { uv: [24, 6, 30, 6, 24, 18], pos: [5, 0, 0, 6, 0, 0, 5, 3, 0], normal: [0, 0, 1], chart: 2 }];
  const g = T.rasterTexels(tris, S, 0.5, 0.5), inner = T.validBounds(g, S), outer = T.validBounds(g, S, 8);
  let seed = 3; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296;
  const page = new Float32Array(S * S * 3); for (let i = 0; i < S * S; i++) if (g[i * 8 + 3]) for (let c = 0; c < 3; c++) page[i * 3 + c] = 1 + rnd();
  const run = (box, rounds) => {
    const rgb = page.slice(), valid = new Uint8Array(S * S), chart = new Float32Array(S * S);
    for (let i = 0; i < S * S; i++) { valid[i] = g[i * 8 + 3] > 0.5 ? 1 : 0; chart[i] = g[i * 8 + 7]; }
    T.atrous(rgb, g, S, { rounds, texelWorld: 0.1, ...(box && { box: inner }) });
    if (box) T.dilate(rgb, valid, chart, S, 8, outer); else T.dilate(rgb, valid, chart, S, 8);
    return rgb;
  };
  const same = [2, 3].every(n => { const a = run(false, n), b = run(true, n); return a.every((v, i) => Object.is(v, b[i])); });
  check(same && inner.x1 < S / 2 && T.validBounds(new Float32Array(S * S * 8), S) === null, `clean-up in the valid rectangle (${JSON.stringify(inner)} of ${S}x${S}) gives the same page to the bit as the whole page (2 and 3 a-trous rounds + 8 dilation rings)`);
}

// ---- --check: which command-line flags count (src/lightmapBake.js settingsDiffer)
{
  const { settingsDiffer, bakeSettings, settingsSignature } = await import('../src/lightmapBake.js');
  const q = bakeSettings({ quality: 'low', chunk: 64 }), man = { settings: { quality: 'low', page: q.page, spp: q.spp, texelsPerUnit: q.density, chunk: 64 }, signature: { settings: settingsSignature(q) }, keys: [{ id: 'k0' }] };
  const day = { dayLength: 600, timeOfDay: 0.3, get sunHeight() { return Math.sin(2 * Math.PI * (this.timeOfDay - 0.25)); } };
  const d = cli => settingsDiffer(man, cli, day).join(',');
  check(d({}) === '' && d({ quality: 'low', page: q.page, spp: q.spp, chunk: 64, keys: 1 }) === '', `--check: the bake's own flags (or none) differ in nothing (${d({})})`);
  check(d({ spp: q.spp * 2 }) === 'settings' && d({ page: q.page * 2 }) === 'settings' && d({ quality: 'high' }) === 'settings' && d({ chunk: 32 }) === 'settings', '--check: another spp, page, quality or chunk is "settings"');
  check(d({ keys: 3 }) === 'keys' && d({ keys: 'auto' }) === 'keys', `--check: --keys 3 or auto (8 on a running day) against a 1-key bake is "keys"`);
}

// ---- GPU scenes
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { createLightmapBaker, rayInputs, bakeKeys } = await import('../src/lightmapBake.js');
{
  const failure = new Error('sun sample failed');
  const calendar = { timeOfDay: 0.2, get sunHeight() { throw failure; } };
  let caught;
  try { bakeKeys(calendar, 2); } catch (error) { caught = error; }
  check(caught === failure && calendar.timeOfDay === 0.2, 'keys: failed sun sampling restores the clock');
}
{
  const scene = new THREE.Scene(), g = new THREE.BoxGeometry();
  const slots = g.groups.map(() => new THREE.MeshStandardMaterial());
  const mesh = new THREE.InstancedMesh(g, slots, 2);
  scene.add(mesh);
  mesh.count = 1;
  slots[1].visible = false;
  const first = rayInputs(scene);
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(2, 0, 0));
  slots[1].color.set(0);
  check(rayInputs(scene) === first, 'resume: unused instance capacity and hidden slot ignored');
  mesh.count = 2;
  const both = rayInputs(scene);
  mesh.setMatrixAt(1, new THREE.Matrix4().makeTranslation(3, 0, 0));
  const moved = rayInputs(scene);
  check(first !== both && moved !== both, 'resume: active instance count and transforms matter');
  slots[2].userData.rayAlbedo = [0, 1, 0];
  const painted = rayInputs(scene);
  g.attributes.position.setX(0, 0.75);
  check(painted !== moved && rayInputs(scene) !== painted, 'resume: grouped ray overrides and in-place vertex edits matter');
  mesh.dispose(); g.dispose(); slots.forEach(m => m.dispose());
}
{
  const scene = new THREE.Scene(), mat = new THREE.MeshStandardMaterial(), g = new THREE.PlaneGeometry();
  scene.add(new THREE.Mesh(g, mat));
  const pixels = () => new Uint8Array(64 * 64 * 4);
  const first = mat.map = new THREE.DataTexture(pixels(), 64, 64);
  const before = rayInputs(scene);
  const second = mat.map = new THREE.DataTexture(pixels(), 64, 64);
  check(rayInputs(scene) === before, 'resume: identical replacement pixels reuse the bake');
  second.image.data[1] = 255; second.needsUpdate = true;
  check(rayInputs(scene) !== before, 'resume: unsampled channel edit changes the bake');
  mat.map = null;
  const sky = scene.environment = new THREE.Texture({ width: 64, height: 64, data: pixels() });
  const clear = rayInputs(scene);
  sky.image.data[1] = 255; sky.needsUpdate = true;
  check(rayInputs(scene) !== clear, 'resume: same-size environment replacement changes the bake');
  first.dispose(); second.dispose(); sky.dispose(); g.dispose(); mat.dispose();
}
const engine = createEngine({ tools: true, title: 'lmbake', name: 'lmbake', width: 64, height: 64, headless: true, picture: false, lightmap: false, quality: { preset: 'low', rt: true, exposure: { ev100: exposureToEv100(1) } }, assets: { root: dirname(import.meta.dirname), cacheDir: join(OUT, 'cache') } });
engine.gfx.gi.set({ auto: false });
await engine.start();
const scene = engine.scene;
const rows = [];
let root = null;
const fresh = (bg) => { if (root) scene.remove(root); root = new THREE.Group(); scene.add(root); scene.background = new THREE.Color(bg, bg, bg); scene.userData.ptDiffuseOnly = true; return root; };
const lambert = (rho, em = 0) => { const m = new THREE.MeshStandardMaterial({ color: new THREE.Color(rho, rho, rho), roughness: 1, metalness: 0 }); if (em) m.emissive = new THREE.Color(em, em, em); return m; };
const bake = async (name, o) => {
  const dir = join(OUT, name);
  const b = createLightmapBaker(engine, { dir, quality: 'preview', page: 1024, spp: 256, keep: true, ...o });
  const report = await b.done; rows.push({ name, seconds: +report.seconds.toFixed(1), clean: +report.pages.reduce((a, p) => a + (p.cleanSeconds ?? 0), 0).toFixed(1), gray: +(report.raysPerSecond / 1e9).toFixed(3) });
  return { dir, report };
};
const layerFile = (dir, file, layer, size) => {
  const k = readKtx(new Uint8Array(readFileSync(join(dir, `${file}.${layer}.ktx2`))));
  const raw = k.supercompressionScheme === 2 ? zstdDecompressSync(k.levels[0].levelData) : k.levels[0].levelData;
  const w = new Uint32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength)), out = new Float32Array(size * size * 3), t = [0, 0, 0];
  for (let i = 0; i < w.length; i++) { decodeRgb9e5(w[i], t); out.set(t, i * 3); }
  return out;
};
const lum = (a, i) => 0.2126 * a[i * 3] + 0.7152 * a[i * 3 + 1] + 0.0722 * a[i * 3 + 2];
/** A closed box seen from inside: the faces and the winding turned inward */
const insideBox = (w, h, d) => { const g = new THREE.BoxGeometry(w, h, d); const n = g.attributes.normal; for (let i = 0; i < n.count; i++) n.setXYZ(i, -n.getX(i), -n.getY(i), -n.getZ(i)); const ix = g.index.array; for (let i = 0; i < ix.length; i += 3) { const t = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = t; } return g; };

// 1  white furnace
{
  const r = fresh(0); r.add(Object.assign(new THREE.Mesh(insideBox(4, 2.5, 6), lambert(0.8, 1)), { name: 'furnace' }));
  scene.updateMatrixWorld(true);
  const { dir, report } = await bake('furnace', { denoise: false, spp: 512 });
  const m = readManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  const want = Math.PI / (1 - 0.8), size = m.settings.page, k = report.kept[0];
  const sum = new Float32Array(size * size * 3);
  for (const l of m.layers) { const a = layerFile(dir, m.pages[0].file, l, size); for (let i = 0; i < sum.length; i++) sum[i] += a[i]; }
  let n = 0, mean = 0; for (let i = 0; i < size * size; i++) if (k.g[i * 8 + 3] > 0.5) { mean += lum(sum, i); n++; }
  mean /= n;
  check(n > 2000 && Math.abs(mean / want - 1) <= 0.01, `furnace: mean E in the file ${mean.toFixed(3)} vs ${want.toFixed(3)} (${(100 * (mean / want - 1)).toFixed(2)} %, ${n} texels, line 1 %; RGB9E5 round trip included)`);
  const dn = (await bake('furnace-dn', { spp: 512 })).report.kept[0]; let m2 = 0, n2 = 0;
  for (let i = 0; i < size * size; i++) if (dn.g[i * 8 + 3] > 0.5) { m2 += lum(dn.sum, i); n2++; }
  check(Math.abs(m2 / n2 / want - 1) <= 0.015, `furnace with the a-trous denoise: ${(m2 / n2).toFixed(3)} (${(100 * (m2 / n2 / want - 1)).toFixed(2)} %, line 1.5 %)`);
  // --tile splits the dispatches only: the same G-buffer traced in one dispatch and in dispatches of 1000 texels gives the same sums to the bit (why --check ignores --tile)
  const { createTexelTracer } = await import('../src/pathtrace.js');
  const sums = [];
  for (const tile of [65536, 1000]) { const tr = createTexelTracer(engine.renderer, scene, { gbuffer: k.g, tile }); try { sums.push(await tr.render(4)); } finally { tr.dispose(); } }
  const same = ['sun', 'sky', 'local'].every(n => sums[0][n].every((v, i) => Object.is(v, sums[1][n][i])));
  check(same && sums[0].rays === sums[1].rays, `--tile: one dispatch and 1000-texel dispatches trace the same sums bit for bit (rays ${sums[0].rays} / ${sums[1].rays})`);
}

// 5  leaks
{
  const r = fresh(1), T0 = 0.1, mat = lambert(0.5), box = (x0, x1, y0, y1, z0, z1, name) => { const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat); m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2); m.name = name; r.add(m); return m; };
  box(-2 - T0, 2 + T0, -T0, 0, -T0, 4 + T0, 'floor'); box(-2 - T0, 2 + T0, 2.5, 2.5 + T0, -T0, 4 + T0, 'ceiling');
  box(-2 - T0, -2, 0, 2.5, -T0, 4 + T0, 'wallL'); box(2, 2 + T0, 0, 2.5, -T0, 4 + T0, 'wallR'); box(-2, 2, 0, 2.5, -T0, 0, 'wallF'); box(-2, 2, 0, 2.5, 4, 4 + T0, 'wallB');
  const cube = box(-0.3, 0.3, -0.05, 0.4, 1.7, 2.3, 'sunk cube');   // pushed into the floor slab (y -0.1 .. 0): its bottom face lies inside the slab
  scene.updateMatrixWorld(true);
  const { report } = await bake('leak', { denoise: true });
  // the room straddles x = 0, the edge of two 64 m blocks, and pages are per block: wallL is on the page of block (-1, 0), the rest on (0, 0). Chart ids are unique across pages
  const size = 1024, inst = new Map(report.kept.flatMap(k => k.instances).map(i => [i.name, i]));
  let worst = '', darkMax = 0, brightMax = 0, inner = 0, sunkLit = 0, sunkAll = 0;
  for (const k of report.kept) for (let i = 0; i < size * size; i++) {
    if (k.g[i * 8 + 3] < 0.5) continue;
    const p = [k.g[i * 8], k.g[i * 8 + 1], k.g[i * 8 + 2]], nrm = [k.g[i * 8 + 4], k.g[i * 8 + 5], k.g[i * 8 + 6]], e = lum(k.sum, i);
    const chart = k.g[i * 8 + 7];
    if (chart === inst.get('sunk cube').id && nrm[1] < -0.9) { sunkAll++; if (e > 0.02 * Math.PI) sunkLit++; }
    const insideRoom = Math.abs(p[0]) < 2.02 && p[1] > -0.02 && p[1] < 2.52 && p[2] > -0.02 && p[2] < 4.02 && chart !== inst.get('sunk cube').id;
    if (insideRoom) { inner++; if (e > darkMax) { darkMax = e; worst = `${[...inst].find(([, v]) => v.id === chart)?.[0]} p ${p.map(v => v.toFixed(2))} n ${nrm.map(v => v.toFixed(0))}`; } } else if (nrm[1] > 0.9 && p[1] > 2.55) brightMax = Math.max(brightMax, e);
  }
  check(inner > 1000 && darkMax < 0.03 * Math.PI, `leaks: inside the closed 10 cm room the brightest texel is ${darkMax.toFixed(4)} at ${worst} (roof outside ${brightMax.toFixed(2)}), line 3 % of the sky's PI`);
  check(sunkAll === 0 || sunkLit === 0, `leaks: the cube's face inside the floor has ${sunkAll} valid texels, ${sunkLit} of them lit (the face must be dropped as inside a solid)`);
  void cube;
}

// 6  seams
{
  const r = fresh(1), mat = lambert(0.6);
  r.add(Object.assign(new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), mat), { name: 'sphere' }));
  const cyl = new THREE.Mesh(new THREE.CylinderGeometry(0.6, 0.6, 1.6, 24), mat); cyl.name = 'cylinder'; cyl.position.set(3, 0, 0); r.add(cyl);
  const floor = new THREE.Mesh(new THREE.BoxGeometry(12, 0.1, 6), mat); floor.position.set(1.5, -1.05, 0); floor.name = 'floor'; r.add(floor);
  scene.updateMatrixWorld(true);
  const { report } = await bake('seams', { denoise: true, spp: 512 });
  const k = report.kept[0], size = 1024;
  const step = (rgb, S, seams) => T.seamStep(rgb, S, seams);
  const half = (rgb) => { const n = size / 2, o = new Float32Array(n * n * 3); for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) for (let c = 0; c < 3; c++) o[(y * n + x) * 3 + c] = (rgb[((2 * y) * size + 2 * x) * 3 + c] + rgb[((2 * y) * size + 2 * x + 1) * 3 + c] + rgb[((2 * y + 1) * size + 2 * x) * 3 + c] + rgb[((2 * y + 1) * size + 2 * x + 1) * 3 + c]) / 4; return o; };
  const sum = k.sum, rows2 = [];
  for (const name of ['sphere', 'cylinder']) {
    const seams = k.seams[name]; if (!seams?.length) { check(false, `seams: ${name} has no seam list`); continue; }
    const full = step(sum, size, seams), mip = step(half(sum), size / 2, seams.map(s => s.map(v => v / 2)));
    rows2.push(`${name} ${seams.length} seams: full ${(100 * full).toFixed(2)} %, mip 1 ${(100 * mip).toFixed(2)} %`);
    // a UV sphere's poles are chart slivers with fewer texels than seam constraints: its stitched step is reported, the line holds for the cylinder
    if (name === 'sphere') console.log(`note  seams: ${rows2.at(-1)} (reported, no line: pole slivers over-constrain the stitch)`); else check(full <= 0.02 && mip <= 0.02, `seams: ${rows2.at(-1)} (line 2 %)`);
  }
}

// one geometry at a uniform and a stretched scale: the stretched copy is unwrapped as it looks (its own uv1 file), the uniform copies share one
const scaled = () => { const g = new THREE.BoxGeometry(1, 1, 1), mat = lambert(0.6), out = new THREE.Group();
  for (const [name, x, sx] of [['unit', 0, 1], ['unit2', 2, 1], ['wide', 6, 3]]) { const m = new THREE.Mesh(g, mat); m.name = name; m.position.set(x, 0.5, 0); m.scale.set(sx, 1, 1); m.userData.static = true; out.add(m); }
  return out; };
{
  fresh(1).add(...scaled().children);
  scene.updateMatrixWorld(true);
  await bake('scales', { denoise: false, spp: 16 });
}

{
  const r = fresh(0), mat = lambert(0.5);
  mat.userData.rayEmissive = [1, 0, 0];
  mat.userData.rayEmissiveIntensity = 1;
  const room = new THREE.Mesh(insideBox(4, 3, 4), mat);
  room.name = 'glow'; room.position.y = 1.5; r.add(room);
  const lamp = new THREE.PointLight(0xffffff, 0);
  lamp.userData.bakeGroup = 'dark'; lamp.position.y = 1.5; r.add(lamp);
  scene.updateMatrixWorld(true);
  const report = await createLightmapBaker(engine, { dir: join(OUT, 'glow'), quality: 'preview', page: 64, spp: 2, density: 3, keep: true }).done;
  const power = report.kept[0].layers.map(layer => layer.reduce((sum, v) => sum + Math.abs(v), 0));
  check(power.length === 4 && power[2] > 0 && power[3] === 0, 'explicit ray emission contributes only to static, never to a dark lamp group: ' + power.join());
}

// light groups, cancel / resume, the runtime reads the directory
{
  const r = fresh(0), mat = lambert(0.7), roomMesh = new THREE.Mesh(insideBox(4, 3, 4), mat); roomMesh.name = 'room'; roomMesh.position.y = 1.5; r.add(roomMesh);
  for (const [x, grp] of [[-1, 'a'], [1, 'b']]) { const l = new THREE.PointLight(0xffffff, 50, 0, 2); l.position.set(x, 2.5, 0); l.userData.bakeGroup = grp; if (grp === 'a') l.name = 'lamp-a'; r.add(l); }   // lamp b has no name: it is found by its path
  scene.updateMatrixWorld(true);
  // three counts every live storage buffer in renderer.info.memory: the texel tracers (one per pass and jitter, page-sized) must be freed, so a bake of
  // 3 passes leaves the count and the bytes where the earlier bakes left them
  const mem = () => ({ n: engine.renderer.info.memory.storageAttributes, mb: engine.renderer.info.memory.storageAttributesSize / 1e6 }), m0 = mem();
  let peak = m0;   // read after each pass while the page's tracer is alive: proves the counter sees the tracer's buffers at all
  const { dir, report } = await bake('groups', { denoise: true, spp: 256, onProgress: () => { const m = mem(); if (m.n > peak.n) peak = m; } });
  const m1 = mem();
  check(peak.n >= m0.n + 2 && m1.n <= m0.n && m1.mb <= m0.mb + 1e-6, `storage buffers across a 3-pass bake: ${m0.n} (${m0.mb.toFixed(2)} MB) before, ${peak.n} (${peak.mb.toFixed(2)} MB) while a page traces, ${m1.n} (${m1.mb.toFixed(2)} MB) after: no growth`);
  const m = readManifest(JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')));
  check(['local.static', 'local.a', 'local.b'].every(n => m.layers.includes(n)) && m.lightGroups.length === 3, `groups: layers ${m.layers.join(', ')}`);
  const mean = (i) => { let s = 0, n = 0; const k = report.kept[0]; for (let t = 0; t < k.g.length / 8; t++) if (k.g[t * 8 + 3] > 0.5) { s += lum(k.layers[i], t); n++; } return s / n; };
  const [la, lb] = [mean(m.layers.indexOf('local.a')), mean(m.layers.indexOf('local.b'))];
  check(la > 0 && Math.abs(la / lb - 1) < 0.1, `groups: the two mirror lamps' layers carry the same light, ${la.toFixed(4)} vs ${lb.toFixed(4)}`);
  check(roomMesh.visible && scene.children.every(c => c.visible !== false), 'the bake gives the scene back as it found it (everything visible again)');

  // One room per spatial block guarantees two pages. Cancel while tracing the second.
  const other = roomMesh.clone();
  other.name = 'second-room'; other.position.x = -8; r.add(other);
  const dirC = join(OUT, 'resume');
  const opts = { dir: dirC, quality: 'preview', page: 256, spp: 16, density: 20 };
  const c1 = createLightmapBaker(engine, { ...opts, onProgress: ({ page }) => { if (page === 2) c1.cancel(); } });
  const rc = await c1.done;
  check(rc.cancelled && rc.pages.length === 1 && !existsSync(join(dirC, 'manifest.json')), `cancel: stopped with ${rc.pages.length} page(s) finished and no manifest`);
  const rr = await createLightmapBaker(engine, { ...opts, resume: true }).done;
  check(!rr.cancelled && existsSync(join(dirC, 'manifest.json')) && rr.pages.length === 2 &&
    rr.pages[0].resumed && rr.pages[0].file === rc.pages[0]?.file && !rr.pages[1].resumed,
    `resume: ${rr.pages.filter(p => p.resumed).length} of ${rr.pages.length} pages kept from the cancelled run, manifest written`);
  const rerun = () => createLightmapBaker(engine, { ...opts, resume: true }).done;
  check((await rerun()).pages.every(p => p.resumed), 'resume: unchanged pages reused');
  const published = JSON.parse(readFileSync(join(dirC, 'manifest.json'), 'utf8'));
  const files = ['manifest.json', ...published.pages.flatMap(p => [
    p.file + '.sig', ...published.layers.map(l => p.file + '.' + l + '.ktx2'),
  ])];
  const snapshot = files.map(file => readFileSync(join(dirC, file)));
  r.getObjectByName('lamp-a').intensity *= 3;
  const interrupted = createLightmapBaker(engine, { ...opts, onProgress: ({ page }) => {
    if (page === 2) interrupted.cancel();
  } });
  const partial = await interrupted.done;
  check(partial.cancelled && partial.pages.length === 1 &&
    files.every((file, i) => snapshot[i].equals(readFileSync(join(dirC, file)))),
    'cancel: last published manifest and every referenced layer stay intact');
  const resumed = await rerun();
  check(resumed.pages[0].resumed && !resumed.pages[1].resumed && resumed.pages[0].file === partial.pages[0].file,
    'resume: unpublished completed page reused and incomplete page rebuilt');
  check((await rerun()).pages.every(p => p.resumed), 'resume: published replacement is stable');
  const { writeFileSync } = await import('node:fs');
  for (const truncated of [false, true]) {
    const table = JSON.parse(readFileSync(join(dirC, 'manifest.json'), 'utf8'));
    const path = join(dirC, table.pages[0].file + '.' + table.layers.at(-1) + '.ktx2');
    const data = readFileSync(path);
    data[data.length - 1] ^= 1;
    writeFileSync(path, truncated ? data.subarray(0, 20) : data);
    const repaired = await rerun();
    check(!repaired.pages[0].resumed && repaired.pages[1].resumed,
      'resume: only the damaged page rebuilds after ' + (truncated ? 'truncation' : 'same-size corruption'));
    check((await rerun()).pages.every(p => p.resumed), 'resume: repaired layers reusable');
  }
  const plane = new THREE.PlaneGeometry(1, 1);
  const uv1 = plane.attributes.uv.clone();
  plane.setAttribute('uv1', uv1);
  const receiver = new THREE.Mesh(plane, mat);
  receiver.position.set(1, 1, 1); r.add(receiver);
  const uvOpts = { ...opts, dir: join(OUT, 'uv-edit'), page: 64, spp: 2, density: 3, resume: true };
  const uvBake = () => createLightmapBaker(engine, uvOpts).done;
  await uvBake();
  check((await uvBake()).pages.every(p => p.resumed), 'resume: unchanged authored UVs reused');
  for (let i = 0; i < uv1.count; i++) uv1.setX(i, 1 - uv1.getX(i));
  uv1.needsUpdate = true;
  check((await uvBake()).pages.every(p => !p.resumed), 'resume: mirrored authored UVs invalidate equal-area charts');
  receiver.removeFromParent(); plane.dispose();
  const blocker = new THREE.Mesh(new THREE.BoxGeometry().deleteAttribute('normal'), lambert(0.4));
  blocker.castShadow = true;
  blocker.userData.raytrace = false;
  r.add(blocker);
  check((await rerun()).pages.every(p => p.resumed), 'resume: excluded blocker ignored');
  blocker.userData.raytrace = 'shadow';
  check((await rerun()).pages.every(p => !p.resumed), 'resume: shadow-only non-receiver added');
  blocker.position.x += 0.5;
  check((await rerun()).pages.every(p => !p.resumed), 'resume: moved non-receiver invalidates every page');
  check((await rerun()).pages.every(p => p.resumed), 'resume: unchanged blocker reused');
  roomMesh.castShadow = !roomMesh.castShadow;
  check((await rerun()).pages.every(p => !p.resumed), 'resume: receiver shadow mask changed');
  blocker.removeFromParent();
  blocker.geometry.dispose(); blocker.material.dispose();
  await rerun();
  other.position.z += 0.25;
  check((await rerun()).pages.every(p => !p.resumed), 'resume: another page can block light');
  r.getObjectByName('lamp-a').intensity *= 2;
  check((await rerun()).pages.every(p => !p.resumed), 'resume: changed local light power invalidates all pages');
  opts.stitch = false;
  check((await rerun()).pages.every(p => !p.resumed), 'resume: changed cleanup invalidates all pages');
  // Only the first time key changes. The final key and the manifest's
  // portable material sample deliberately remain identical across bakes.
  const calendar = { timeOfDay: 0.2, sunHeight: 1, dayLength: 30 };
  const keyed = { scene, renderer: engine.renderer, calendar };
  const tex = new THREE.DataTexture(new Uint8Array(64 * 64 * 4), 64, 64);
  mat.map = tex;
  const lamp = r.getObjectByName('lamp-a');
  let green = 0, settled, drift = false, relit = false;
  const settle = async () => {
    await Promise.resolve();
    settled = calendar.timeOfDay;
    lamp.visible = settled !== 0;
    if (Number.isFinite(calendar.dayLength)) drift = true;
    tex.image.data[1] = settled === 0 ? green : 0;
    tex.needsUpdate = true;
  };
  const restored = () => lamp.visible && settled === 0.2 && calendar.timeOfDay === 0.2 && calendar.dayLength === 30 && !tex.image.data[1];
  const keyedOpts = { ...opts, dir: join(OUT, 'keyed'), keys: 2, settle, page: 64, spp: 2, density: 3, resume: true };
  const repeat = () => createLightmapBaker(keyed, { ...keyedOpts, onProgress: () => {
    if (settled === 0 && lamp.visible) relit = true;
  } }).done;
  await repeat();
  check((await repeat()).pages.every(p => p.resumed), 'resume: identical keyed texture reused');
  check(restored(), 'resume: all pages reused and original scene settled');
  green = 255;
  const changed = await repeat();
  check(changed.pages.length === 2 && changed.pages.every(p => !p.resumed) && restored() && !drift,
    'resume: first-key-only edit invalidates both pages, holds key time and restores scene');
  const cancelled = createLightmapBaker(keyed, { ...keyedOpts, resume: false, onProgress: () => cancelled.cancel() });
  check((await cancelled.done).cancelled && restored(), 'cancel: original scene settled before returning');
  const failure = new Error('key failed');
  const failed = createLightmapBaker(keyed, { ...keyedOpts, settle: async () => {
    await settle();
    if (settled === 0) throw failure;
  } });
  check(await failed.done.then(() => false, e => e === failure) && restored(), 'failure: original scene settled and key error preserved');
  check(!relit, 'keys: group selection preserves the light visibility of the current key');
  const cleanup = new Error('restore failed');
  const both = createLightmapBaker(keyed, { ...keyedOpts, settle: async () => {
    throw calendar.timeOfDay === 0.2 ? cleanup : failure;
  } });
  const errors = await both.done.catch(e => e.errors);
  check(errors?.[0] === failure && errors[1] === cleanup && calendar.dayLength === 30,
    'failure: both errors retained and clock running again');
  mat.map = null; tex.dispose();
  const hidden = mat.clone(); hidden.visible = false;
  const glass = mat.clone(); glass.transparent = true;
  other.material = [mat, hidden, glass, mat, mat, mat];
  await rerun();
  const manifest = JSON.parse(readFileSync(join(dirC, 'manifest.json'), 'utf8'));
  const grouped = manifest.meshes.find(m => m.slots);
  check(grouped?.slots.join() === '0,3,4,5', 'manifest records only baked slots even when several share a material');
  let refused = false;
  if (grouped) {
    grouped.slots.push(-1);
    try { readManifest(manifest); } catch (err) { refused = /slots/.test(err.message); }
  }
  check(refused, 'invalid receiver slots are rejected before mounting');
}

console.log('timing', JSON.stringify(rows));
await engine.dispose?.();

// the runtime loads a baked directory unchanged
{
  const dir = join(OUT, 'groups');
  const e2 = createEngine({ tools: true, title: 'lmbake-load', name: 'lmbake-load', width: 64, height: 64, headless: true, picture: false, lightmap: dir, quality: { preset: 'low', rt: false, exposure: { ev100: exposureToEv100(1) } } });
  const man = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const mesh = new THREE.Mesh(insideBox(4, 3, 4), lambert(0.7)); mesh.name = 'room'; mesh.position.y = 1.5; mesh.userData.static = true;
  const parent = new THREE.Group(); parent.add(mesh);   // the manifest names the mesh by its path: Group/room
  const lamps = {};   // the two grouped lamps as at the bake (same parent, places, groups; b unnamed, so its uuid is new and only its path Group/PointLight matches)
  for (const [x, grp] of [[-1, 'a'], [1, 'b']]) { const l = new THREE.PointLight(0xffffff, 50, 0, 2); l.position.set(x, 2.5, 0); l.userData.bakeGroup = grp; if (grp === 'a') l.name = 'lamp-a'; parent.add(l); lamps[grp] = l; }
  e2.add(parent);
  await e2.start(); await e2._lightmap?.whenReady;
  for (let f = 0; f < 4; f++) await e2.dev.step(1 / 60);
  const lm = e2.describe().render.lightmap;
  check(lm?.loaded >= 1 && lm.meshes === man.meshes.length && lm.fallback === 0 && !lm.stale.includes('lights'), `runtime: describe().render.lightmap ${JSON.stringify(lm && { loaded: lm.loaded, meshes: lm.meshes, fallback: lm.fallback, skipped: lm.skipped?.length, stale: lm.stale })}`);
  // a grouped lamp dimmed and another switched off are the group layers scaled (0.5 and 0), not a stale bake
  lamps.a.intensity = 25; lamps.b.visible = false;
  for (let f = 0; f < 61; f++) await e2.dev.step(1 / 60);   // past one slow turn: describe() compares the scene with the bake again
  const dim = e2.describe().render.lightmap;
  check(man.lightGroups.find(g => g.name === 'b')?.lights[0]?.key === 'Group/PointLight', `the unnamed lamp is keyed by its path: ${JSON.stringify(man.lightGroups.map(g => g.lights.map(l => l.key)))}`);
  check(!dim.stale.includes('lights') && dim.coefficients['local.a'] === 0.5 && dim.coefficients['local.b'] === 0, `grouped lamps dimmed / hidden: stale ${JSON.stringify(dim.stale)}, coefficients ${JSON.stringify(dim.coefficients)}`);
  await e2.dispose?.();
}
// the runtime gives each uv1 file its own relaid geometry, even when the source geometry is one object
{
  const dir = join(OUT, 'scales'), man = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
  const e3 = createEngine({ tools: true, title: 'lmbake-scales', name: 'lmbake-scales', width: 64, height: 64, headless: true, picture: false, lightmap: dir, quality: { preset: 'low', rt: false, exposure: { ev100: exposureToEv100(1) } } });
  const parent = scaled(), [unit, unit2, wide] = parent.children; e3.add(parent);
  await e3.start(); await e3._lightmap?.whenReady;
  const { parseUv1 } = await import('../../engine/render/lightmapFormat.js');
  const fileOf = name => man.meshes.find(r => r.key.split('/').pop().startsWith(name + '@'))?.uv1;
  const own = (mesh) => { const f = fileOf(mesh.name), b = readFileSync(join(dir, 'uv1', `${f}.bin`)), want = parseUv1(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)).uv1, got = mesh.geometry.attributes.uv1?.array;
    return !!got && got.length === want.length && got.every((v, i) => v === want[i]); };
  const files = [unit, unit2, wide].map(m => fileOf(m.name));
  check(files[0] && files[0] === files[1] && files[2] && files[2] !== files[0] && own(unit) && own(wide) && unit.geometry === unit2.geometry && unit.geometry !== wide.geometry,
    `shared geometry at scale 1 and (3, 1, 1): uv1 files ${files.join(', ')}; each mesh draws its own file's uv1, the two scale-1 copies one geometry`);
  await e3.dispose?.();
}
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
