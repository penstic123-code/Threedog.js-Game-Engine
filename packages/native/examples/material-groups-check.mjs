import '../src/register.js';
import assert from 'node:assert/strict';
import { tempProject, isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const T = await import('three');
const { createLightmapBaker } = await import('../src/lightmapBake.js');
const { collectRayDraws, geometryTriCount, isRayOptedOut } = await import('../src/raySceneRules.js');
const { EmitterTable, emitterOf } = await import('../src/emitters.js');

const scene = new T.Scene(), dir = tempProject('lightmap-groups-');
const g = new T.PlaneGeometry(2, 2);
g.setAttribute('uv1', g.attributes.uv.clone());
g.addGroup(0, 3, 0);
g.addGroup(3, 3, 1);
const lamp = new T.MeshStandardMaterial({ emissive: 0xff0000 });
const wall = new T.MeshStandardMaterial(), hidden = wall.clone();
hidden.visible = false;
const left = new T.Mesh(g, [lamp, hidden]), right = new T.Mesh(g, [hidden, wall]);
left.name = 'left';
right.name = 'right';
scene.add(left, right);
async function collect() {
  const job = createLightmapBaker({ scene }, { dir, page: 128, spp: 1 });
  job.cancel(); // inspect grouping and signatures before any GPU pass
  return job.done;
}
const report = await collect();
assert.equal(report.meshes, 2);
assert.equal(report.groups, 2, 'different visible ranges sharing a geometry need distinct bake inputs');
const sibling = new T.Mesh(g.clone(), left.material);
sibling.name = 'sibling';
scene.add(sibling);
assert.equal((await collect()).groups, 2, 'equal authored layouts share a bake group');
const charts = sibling.geometry.attributes.uv1;
for (let i = 0; i < charts.count; i++) charts.setX(i, 1 - charts.getX(i));
assert.equal((await collect()).groups, 3, 'mirrored charts need a distinct layout even with identical positions');
sibling.removeFromParent();
sibling.geometry.dispose();
right.material[0] = null;
assert.equal((await collect()).meshes, 2);
const draws = [];
collectRayDraws(left, draws);
collectRayDraws(right, draws);
const emit = new EmitterTable();
emit.begin(draws, draws.length);
assert.equal(emit.totalTris, 1);
assert.equal(emit.selected[0].objArea, 2);
assert.equal(geometryTriCount(draws[1].geometry), 1);
assert.equal(draws[1].geometry.drawRange.start, 3);
assert.equal(g.drawRange.start, 0);
assert.equal(g.drawRange.count, Infinity);

const scatterGeo = new T.PlaneGeometry(2, 2, 15, 10);
scatterGeo.addGroup(0, 600, 0);
scatterGeo.addGroup(600, 300, 1);
const scatter = new T.InstancedMesh(scatterGeo, [hidden, wall], 1000);
const instances = [];
assert.ok(collectRayDraws(scatter, instances), 'hidden triangles must not exhaust the scatter budget');
assert.equal(geometryTriCount(instances[0].geometry), 100);
scatter.material[0] = wall;
assert.equal(collectRayDraws(scatter, []), false);
scatter.dispose();

const dim = new T.MeshStandardMaterial({ emissive: 0x220000 });
const pair = new T.Mesh(g, [lamp, dim]);
const capped = new EmitterTable(1);
function brightest() {
  const items = [];
  collectRayDraws(pair, items);
  capped.begin(items, items.length);
  return capped.selected[0].mesh.material === lamp;
}
const before = brightest();
pair.material.reverse();
const after = brightest();
pair.material[0] = wall;
const laterGlow = emitterOf(pair);
pair.material = [wall, wall];
wall.userData.raytrace = false;
assert.deepEqual([before, after, laterGlow, isRayOptedOut(pair)], [true, true, true, true]);

const { materialsByPage } = await import('../../engine/render/lightmapSign.js');
const manifest = { pages: [{ chunk: [0, 0] }], meshes: [{ key: 'left', page: 0 }] };
const targets = new Map([['left', left]]);
const signature = () => materialsByPage(manifest, targets)[0];
const originalSignature = signature();
hidden.visible = true;
const all = signature();
g.setDrawRange(3, 3);
const clipped = signature();
g.setDrawRange(0, Infinity);
hidden.visible = false;
assert.equal(signature(), originalSignature);
assert.equal(new Set([originalSignature, all, clipped]).size, 3, 'receiver edits must invalidate the material signature');

// Sibling numbering includes non-mesh objects and belongs to one traversal only.
const { sceneMeshes, fnv } = await import('../../engine/render/lightmapSign.js');
const twins = new T.Scene(), other = new T.Group();
other.name = 'Mesh';
twins.add(other, new T.Mesh(g, wall), new T.Mesh(g, wall));
const paths = () => [...sceneMeshes(twins).keys()].map(k => k.split('@')[0]);
assert.deepEqual(paths(), ['Mesh#1', 'Mesh#2']);
other.name = 'elsewhere';
assert.deepEqual(paths(), ['Mesh#0', 'Mesh#1']);
const blocks = { pages: [-1, 0, 1, 0, 2.5].map(x => ({ chunk: [x, 0] })),
  meshes: ['b', 'a', 'c', 'd', 'e'].map((key, page) => ({ key, page })) };
assert.deepEqual(materialsByPage(blocks, new Map()), ['abd', 'abcd', 'acd', 'abcd', 'e'].map(keys =>
  fnv(JSON.stringify([...keys].map(key => [key, 'missing'])))));

// Linear colours may exceed the display gamut. Texture identity must survive changes to wrapping or a copied UUID.
const { applyEffects } = await import('../../engine/render/materials.js');
const { patchesOf } = await import('../../engine/render/patches.js');
const detail = options => patchesOf(applyEffects(new T.MeshStandardMaterial(), { clouds: false, detail: options }))[0].uniforms;
const tints = [1, 2, 2].map(red => detail({ tint: new T.Color(red, 0, 0) }).uDetailTint);
assert.deepEqual(tints.map(u => u.value.r), [1, 2, 2]);
assert.equal(tints[1], tints[2]);
const texture = new T.Texture(), copy = texture.clone();
copy.uuid = texture.uuid;
const first = detail({ texture }).uDetail;
assert.equal(detail({ texture }).uDetail, first);
assert.equal(detail({ texture: copy }).uDetail.value, copy);
