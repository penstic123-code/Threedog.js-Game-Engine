import assert from 'node:assert/strict';
import { collectRayDraws, deriveTslColor, deriveTslScalar } from '../src/raySceneRules.js';
import { readFileSync } from 'node:fs';
import { MeshBasicMaterial, MeshStandardMaterial, BoxGeometry, Mesh } from 'three';
import { syncRayMaterial, emissiveOf } from '../src/raySceneRules.js';
import { emitterVerdict, EmitterTable } from '../src/emitters.js';
import { refreshMaterial } from '../src/ray/materials.js';

{
  const slots = [new MeshBasicMaterial(), new MeshStandardMaterial()];
  const mesh = new Mesh(new BoxGeometry(), slots);
  const draws = [];
  collectRayDraws(mesh, draws);
  assert.deepEqual(draws.map(d => d.material), slots);
  slots[0].visible = false;
  draws.length = 0;
  collectRayDraws(mesh, draws);
  assert.deepEqual(draws.map(d => d.material), [slots[1]]);
  const guide = JSON.parse(readFileSync(new URL('../bin/control.generated.json', import.meta.url))).topics['quality.ddgi'];
  assert.match(guide, /geometry groups/i);
}

const aNode = { value: 3 }, bNode = { value: 2 };
const smooth = { method: 'smoothstep', aNode: { value: 0 }, bNode: { value: 1 }, cNode: { value: 0.25 } };
assert.equal(deriveTslScalar(smooth), 0.15625);
assert.deepEqual(deriveTslColor(smooth), [0.15625, 0.15625, 0.15625]);
assert.equal(deriveTslScalar({ ...smooth, cNode: {} }), null);
for (const derive of [deriveTslColor, deriveTslScalar]) {
  for (const expr of [{ op: '%' }, { method: 'pow' }, { op: '-', aNode: {} }, { op: '/', bNode: {} },
    { method: 'mix', aNode: {}, bNode: {}, cNode: { value: 0.25 } }]) {
    assert.equal(derive({ aNode, bNode, ...expr }), null);
  }
}
assert.deepEqual(deriveTslColor({ op: '*', aNode, bNode: {} }), [3, 3, 3]);
assert.equal(deriveTslScalar({ op: '/', aNode, bNode }), 1.5);


const mat = new MeshBasicMaterial(), mesh = new Mesh(new BoxGeometry(), mat);
assert.equal(emitterVerdict(mesh), '');
syncRayMaterial(mat, { albedo: [1, 1, 1], emissive: [1, 0, 0], emissiveIntensity: 3 });
const matScratchF = new Float32Array(24);
const state = { matScratchF, matScratchU: new Uint32Array(matScratchF.buffer), matWords: new Uint32Array(24), ignoredNodes: { list: [] } };
refreshMaterial(state, {}, {}, {}, mat, {}, 0, 0);
const lamp = new MeshStandardMaterial(), record = {};
syncRayMaterial(lamp, { emissive: [1, 0.5, 0] });
for (const intensity of [1, 3, 0]) {
  lamp.emissiveIntensity = intensity;
  refreshMaterial(state, {}, {}, {}, lamp, record, 0, 0);
  assert.deepEqual([...matScratchF.slice(4, 7)], [intensity, intensity / 2, 0]);
}
refreshMaterial(state, {}, {}, {}, mat, {}, 0, 0);
const table = new EmitterTable();
table._choose([mesh], 1);
const lit = new MeshStandardMaterial({ emissive: 0xffffff });
lit.userData.rayEmissiveIntensity = 2;
const out = [];
emissiveOf(lit, out, 0);
assert.deepEqual([emitterVerdict(mesh), table.selected.length, ...matScratchF.slice(4, 7), ...out], ['yes', 1, 3, 0, 0, 2, 2, 2]);
