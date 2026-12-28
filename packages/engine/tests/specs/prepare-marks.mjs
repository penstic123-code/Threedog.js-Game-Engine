// render/prepare.js marks: a failed compile leaves no "compiled" mark, the mark is per draw kind (plain / instanced / skinned / batch), and forgetAll drops them.
// Node test: the compile itself is replaced by a Promise the test settles, since what is judged is the bookkeeping around it.
import * as THREE from 'three/webgpu';
import { Prepare } from '../../render/prepare.js';

const url = '/tests/threads/';

function rig() {
  const engine = { camera: new THREE.PerspectiveCamera(), ready: true, phase: 'running', renderer: { initialized: true, initTexture() {} }, _runtime: { budget: { cost: { add() {} } } } };
  const prep = new Prepare(engine);
  const compiles = [];
  prep._compile = () => new Promise((res, rej) => compiles.push({ res, rej }));
  return { prep, compiles };
}
const mesh = m => new THREE.Mesh(new THREE.BoxGeometry(), m);

export const specs = [{
  name: 'prepare marks: a failed compile leaves no mark, a mark is per draw kind, forgetAll clears them',
  url,
  async run({ check }) {
    const { prep, compiles } = rig();
    const skipped = new THREE.MeshBasicMaterial(), concealed = mesh(skipped);
    concealed.visible = false;
    check('concealed meshes stay pending until revealed', prep.run(concealed) === null && prep.get(skipped, 'plain') === undefined);
    const multi = mesh([new THREE.MeshBasicMaterial(), skipped]);
    multi.geometry.clearGroups(); multi.geometry.addGroup(0, 3, 0);
    prep.mark(multi);
    check('unused material slots have no compile mark', !prep.get(skipped, 'plain') && prep.run(multi) === null);
    const m = new THREE.MeshBasicMaterial(), a = mesh(m);
    const w1 = prep.run(a);
    check('a new material waits for its compile and is marked pending', w1 instanceof Promise && prep.get(m, 'plain') instanceof Promise);
    compiles[0].rej(new Error('shader'));
    await w1;
    check('the Promise settles (never rejects) and a failed compile leaves no mark', prep.get(m, 'plain') === undefined);
    const w2 = prep.run(a); compiles[1].res(); await w2;
    check('a retry that succeeds marks the material compiled', prep.get(m, 'plain') === true && prep.run(a) === null);
    const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(), m, 2);
    const w3 = prep.run(inst);
    check('the same material on an instanced mesh is not known: it compiles again, under its own kind', w3 instanceof Promise && prep.get(m, 'instanced') instanceof Promise && prep.get(m, 'plain') === true);
    compiles[2].res(); await w3;
    check('then both kinds are marked', prep.get(m, 'instanced') === true && prep.get(m, 'plain') === true);
    const group = new THREE.Group(); group.add(mesh(m), mesh(m), inst);
    check('a group holding only known (material, kind) pairs needs no compile, and fresh pairs are deduplicated', prep.run(group) === null);
    const m2 = new THREE.MeshBasicMaterial(), g2 = new THREE.Group(); g2.add(mesh(m2), mesh(m2), mesh(m2));
    prep.run(g2);
    check('three meshes sharing one new material make one compile', compiles.length === 4, `compiles ${compiles.length}`);
    compiles[3].res();
    prep.mark(g2);
    prep.forgetAll();
    check('forgetAll drops every mark', prep.get(m, 'plain') === undefined && prep.get(m2, 'plain') === undefined);
  },
}];
