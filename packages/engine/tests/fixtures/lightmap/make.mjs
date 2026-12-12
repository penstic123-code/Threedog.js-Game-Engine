// Writes the lightmap fixture (committed next to this file): node packages/engine/tests/fixtures/lightmap/make.mjs
//   public/fixtures/lightmap/quads/   (public: the pages fetch it as /fixtures/lightmap/quads/) manifest.json, two pages x three layers (KTX2 RGB9E5 + zstd), uv1/<hash>.bin: the quads of scene.mjs, values from its analytic light function
import * as THREE from 'three';
import { fileURLToPath } from 'node:url';
import { writeLightmapDir } from '../../../bin/lightmapFiles.mjs';
import { geometryHash, meshKey, lightKey, PT_VERSION } from '../../../render/lightmapFormat.js';
import { lightsSignature, skySignature, materialsByPage } from '../../../render/lightmapSign.js';
import { PAGE, CHART, CHUNK, PAGE_CHUNK, ALBEDO, QUADS, LAYERS, DAY, PAGE_SCALE, light, quadGeometry, UNWRAP, dayLamp } from './scene.mjs';

const geometry = quadGeometry(THREE), hash = geometryHash(geometry), s = CHART / PAGE;
// one page per page index; a texel inside a chart (or in the ring just outside it, so the bilinear read at the chart's edge continues the same function) holds the light at the
// world point the texel centre maps to. The charts are 4 texels, the ring 1 more: nothing else in the page is read
const pagesOf = (/** @type {Record<string, number>} */ LAYERS) => PAGE_SCALE.map((scale, page) => {
  const layers = Object.fromEntries(Object.keys(LAYERS).map(n => [n, new Float32Array(PAGE * PAGE * 3)]));
  for (const q of QUADS.filter(q => q.page === page)) {
    for (let y = q.ty - 1; y < q.ty + CHART + 1; y++) for (let x = q.tx - 1; x < q.tx + CHART + 1; x++) {
      const u = (x + 0.5 - q.tx) / CHART, v = (y + 0.5 - q.ty) / CHART, l = light(q.x + u - 0.5, q.z + v - 0.5);   // uv1 = position + 0.5
      for (const [n, k] of Object.entries(LAYERS)) for (let c = 0; c < 3; c++) layers[n][(y * PAGE + x) * 3 + c] = l[c] * scale * k;
    }
  }
  return { layers };
});
// the scene the test pages build: one Lambert material shared by every quad, no lights, no sky (the signatures are taken from this scene with the loader's own functions)
const scene = new THREE.Scene(), material = new THREE.MeshLambertMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO) });
const objects = QUADS.map(q => { const m = new THREE.Mesh(geometry, material); m.name = q.name; m.position.set(q.x, 0, q.z); scene.add(m); return m; });
scene.updateMatrixWorld(true);
const rows = QUADS.map((q, i) => ({ key: meshKey(objects[i], scene), geometry: hash, page: q.page, st: [s, q.tx / PAGE, q.ty / PAGE], uv1: hash, matrix: Array.from(objects[i].matrixWorld.elements) }));
const pageRows = PAGE_SCALE.map((_, i) => ({ file: `p${PAGE_CHUNK[i][0]}_${PAGE_CHUNK[i][1]}_0`, chunk: PAGE_CHUNK[i], n: 0, occupancy: 0.5 }));
const materials = materialsByPage({ pages: pageRows, meshes: rows }, new Map(rows.map((r, i) => [r.key, objects[i]])));
pageRows.forEach((p, i) => { p.materials = materials[i]; });
const manifest = {
  settings: { quality: 'fixture', texelsPerUnit: CHART, spp: 0, page: PAGE, padding: 1, chunk: CHUNK }, pt: PT_VERSION,
  keys: [{ id: 'k0', time: null, sunDir: null, sunIlluminance: 0, skyIlluminance: 0, day: null }],
  lightGroups: [{ name: 'static', lights: [] }], layers: Object.keys(LAYERS),
  pages: pageRows, meshes: rows, signature: { lights: lightsSignature(scene), sky: skySignature(scene), settings: 'fixture' },
};
const uv1 = { [hash]: { vertices: UNWRAP.vertices, from: UNWRAP.from, index: UNWRAP.index, uv1: UNWRAP.uv1 } };
writeLightmapDir(fileURLToPath(new URL('../../../public/fixtures/lightmap/quads/', import.meta.url)), manifest, pagesOf(LAYERS), uv1);
// the time-of-day variant: same quads and pages, two keys and a light group; its lights are signed with the hall lamp in the scene, as the page has it
const lamp = dayLamp(THREE); scene.add(lamp); scene.updateMatrixWorld(true);
const day = { ...manifest, keys: DAY.keys.map(k => ({ ...k, sunDir: null, sunIlluminance: 0, skyIlluminance: 0, day: null })), layers: Object.keys(DAY.layers),
  lightGroups: [{ name: 'static', lights: [] }, { name: 'hall', lights: [{ key: lightKey(lamp, scene), intensity: lamp.intensity, color: lamp.color.getHex() }] }],
  signature: { ...manifest.signature, lights: lightsSignature(scene, true) } };
writeLightmapDir(fileURLToPath(new URL('../../../public/fixtures/lightmap/quads-day/', import.meta.url)), day, pagesOf(DAY.layers), uv1);
console.log(`wrote ${manifest.meshes.length} meshes, ${PAGE_SCALE.length} pages, twice (quads/, quads-day/)`);
