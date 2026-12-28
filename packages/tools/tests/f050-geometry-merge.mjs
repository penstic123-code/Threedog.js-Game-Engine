// F-050 differential contract check (HLOD vs vegetation fromModel vs mergeColored)
// and sceneDelta Object3D.prototype.attach() 5-topology + patch-off check.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three/webgpu';
import { mergeColored } from 'threedog';
import { ENGINE } from '../paths.mjs';

const engineMod = rel => import(pathToFileURL(join(ENGINE, rel)).href);
const { mergeCommon, cloneTransformedGeometry } = await engineMod('render/mergeCommon.js');
const { fromModel } = await engineMod('modules/vegetation/modelGeometry.js');
const { sceneVisitor, onSceneRoot } = await engineMod('core/scene/sceneDelta.js');

export const name = 'f050-geometry-merge: HLOD/vegetation/mergeColored differential contract and sceneDelta attach()';
export const serial = true;

function makeHeterogeneousTree({ includeUv1 = true } = {}) {
  const root = new THREE.Group();

  // Part A (Trunk): Indexed geometry with normalized Int16Array positions (Meshopt KHR_mesh_quantization layout),
  // normal + uv, NO color, NO uv1, NO windWeight, translated to world (500, 0, -250).
  const geoA = new THREE.BufferGeometry();
  const int16Pos = new Int16Array([
    0, 0, 0,
    32767, 0, 0,
    0, 32767, 0,
  ]);
  geoA.setAttribute('position', new THREE.BufferAttribute(int16Pos, 3, true));
  geoA.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geoA.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  geoA.setIndex([0, 1, 2]);
  const matA = new THREE.MeshStandardMaterial({ color: 0x804020 });
  const meshA = new THREE.Mesh(geoA, matA);
  meshA.name = 'trunk';
  meshA.position.set(500, 0, -250);

  // Part B (Mirrored Canopy): Non-indexed Float32 positions, normal, uv, optional uv1,
  // RGBA color (itemSize 4, alpha = 0.5), windWeight (itemSize 1), negative scale (-1, 1, 1).
  const geoB = new THREE.BufferGeometry();
  geoB.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    0, 0, 0,
    2, 0, 0,
    0, 2, 0,
  ]), 3));
  geoB.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geoB.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([0.25, 0.25, 0.75, 0.25, 0.25, 0.75]), 2));
  if (includeUv1) {
    geoB.setAttribute('uv1', new THREE.BufferAttribute(new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]), 2));
  }
  geoB.setAttribute('color', new THREE.BufferAttribute(new Float32Array([
    1, 1, 1, 0.5,
    1, 1, 1, 0.5,
    1, 1, 1, 0.5,
  ]), 4));
  geoB.setAttribute('windWeight', new THREE.BufferAttribute(new Float32Array([0.8, 0.9, 1.0]), 1));
  const matB = new THREE.MeshStandardMaterial({ color: 0x40a040, vertexColors: true });
  const meshB = new THREE.Mesh(geoB, matB);
  meshB.name = 'canopy';
  meshB.position.set(10, 4, 0);
  meshB.scale.set(-1, 1, 1);

  root.add(meshA, meshB);
  root.updateMatrixWorld(true);
  return { root, meshA, meshB, geoA, geoB, matA, matB };
}

function triangleNormalZ(posAttr, indexAttr, triStartVertex) {
  const idx = k => (indexAttr ? indexAttr.getX(triStartVertex + k) : triStartVertex + k);
  const a = new THREE.Vector3().fromBufferAttribute(posAttr, idx(0));
  const b = new THREE.Vector3().fromBufferAttribute(posAttr, idx(1));
  const c = new THREE.Vector3().fromBufferAttribute(posAttr, idx(2));
  return new THREE.Vector3().subVectors(b, a).cross(new THREE.Vector3().subVectors(c, a)).z;
}

export async function run({ check }) {
  // 1. HLOD contract: world-space dequantized merge, mirrored (det < 0) excluded, groups = false.
  const f1 = makeHeterogeneousTree();
  let disposedA = 0;
  f1.geoA.addEventListener('dispose', () => { disposedA++; });
  const hlodCandidates = [f1.meshA, f1.meshB].filter(m => m.matrixWorld.determinant() >= 0);
  check('HLOD excludes negative-determinant mirrored mesh', hlodCandidates.length === 1 && hlodCandidates[0] === f1.meshA);
  const hlodMerged = mergeCommon(hlodCandidates.map(m => cloneTransformedGeometry(m.geometry, m.matrixWorld)), false);
  const hlodPos = hlodMerged.attributes.position;
  check('HLOD unpacks normalized Int16 before world translation (x=500..501, z=-250)',
    Math.abs(hlodPos.getX(0) - 500) < 1e-3 &&
    Math.abs(hlodPos.getX(1) - 501) < 1e-3 &&
    Math.abs(hlodPos.getZ(0) - (-250)) < 1e-3,
    `got (${hlodPos.getX(0)}, ${hlodPos.getY(0)}, ${hlodPos.getZ(0)}) -> (${hlodPos.getX(1)}, ${hlodPos.getY(1)}, ${hlodPos.getZ(1)})`);
  check('HLOD keeps single-material bucket without groups and leaves caller geometry undisposed',
    hlodMerged.groups.length === 0 && disposedA === 0);
  hlodMerged.dispose();

  // 2. vegetation fromModel contract: 2 material groups, padded uv/uv1 + RGBA color, flipped mirrored winding, soft-omitted windWeight.
  const f2 = makeHeterogeneousTree({ includeUv1: true });
  const veg = fromModel(f2.root, 'f050-tree');
  check('vegetation preserves 1 group and 1 cloned material per mesh',
    veg.geometry.groups.length === 2 && veg.materials.length === 2 &&
    veg.materials[0] !== f2.matA && veg.materials[1] !== f2.matB);
  check('vegetation completes missing uv1 and widens color to RGBA (alpha 1 on trunk, 0.5 on canopy)',
    veg.geometry.attributes.uv?.itemSize === 2 &&
    veg.geometry.attributes.uv1?.itemSize === 2 &&
    veg.geometry.attributes.color?.itemSize === 4 &&
    Math.abs(veg.geometry.attributes.color.getW(0) - 1) < 1e-6 &&
    Math.abs(veg.geometry.attributes.color.getW(3) - 0.5) < 1e-6);
  check('vegetation flips mirrored canopy winding so geometric normal still faces +Z',
    triangleNormalZ(veg.geometry.attributes.position, veg.geometry.index, 3) > 0);
  check('vegetation records omitted windWeight channel',
    Array.isArray(veg.geometry.userData.omitted?.channels) &&
    veg.geometry.userData.omitted.channels.includes('windWeight'));
  veg.geometry.dispose();
  for (const m of veg.materials) m.dispose();

  // 3. mergeColored contract: rejects uv1 strictly, bakes material colors into RGBA vertex colors, preserves windWeight & index, borrows inputs.
  const f3Bad = makeHeterogeneousTree({ includeUv1: true });
  let uv1Code = null;
  try { mergeColored(f3Bad.root); } catch (err) { uv1Code = err?.code ?? String(err); }
  check('mergeColored strictly rejects unsupported uv1 attribute', uv1Code === 'material-option', String(uv1Code));

  const f3 = makeHeterogeneousTree({ includeUv1: false });
  let borrowedDisposed = 0;
  f3.geoA.addEventListener('dispose', () => { borrowedDisposed++; });
  f3.geoB.addEventListener('dispose', () => { borrowedDisposed++; });
  const colored = mergeColored(f3.root);
  check('mergeColored produces indexed single-material geometry (0 groups) even with mixed indexed/non-indexed parts',
    colored.index !== null && colored.groups.length === 0);
  check('mergeColored preserves windWeight (0-padded on trunk, original on canopy) and RGBA vertex color',
    colored.attributes.windWeight?.itemSize === 1 &&
    colored.attributes.windWeight.getX(0) === 0 &&
    Math.abs(colored.attributes.windWeight.getX(3) - 0.8) < 1e-5 &&
    colored.attributes.color?.itemSize === 4 &&
    Math.abs(colored.attributes.color.getW(0) - 1) < 1e-5 &&
    Math.abs(colored.attributes.color.getW(3) - 0.5) < 1e-5);
  check('mergeColored flips mirrored canopy winding and never disposes borrowed caller geometries',
    triangleNormalZ(colored.attributes.position, colored.index, 3) > 0 && borrowedDisposed === 0);
  colored.dispose();

  // 4. sceneDelta Object3D.prototype.attach() 5 topologies without duplicates
  const scene = new THREE.Scene();
  const groupA = new THREE.Group();
  const groupB = new THREE.Group();
  const offGroup = new THREE.Group();
  scene.add(groupA, groupB);

  const events = [];
  const rootEvents = [];
  const visitor = sceneVisitor(scene, {
    enter: o => { if (o.name) events.push('enter:' + o.name); },
    leave: o => { if (o.name) events.push('leave:' + o.name); },
  });
  const roots = onSceneRoot(
    scene,
    o => { if (o.name) rootEvents.push('root+:' + o.name); },
    o => { if (o.name) rootEvents.push('root-:' + o.name); },
  );
  visitor.sync();
  events.length = 0;

  const box = new THREE.Object3D();
  box.name = 'box';
  const child = new THREE.Object3D();
  child.name = 'child';
  box.add(child);

  // Topology 1: off-scene -> watched scene root via scene.attach(box)
  scene.attach(box);
  visitor.sync();
  check('off-scene -> scene.attach fires root+ and visitor enter once for subtree',
    rootEvents.join(',') === 'root+:box' &&
    events.filter(x => x === 'enter:box').length === 1 &&
    events.filter(x => x === 'enter:child').length === 1,
    `roots=${rootEvents} events=${events}`);

  // Topology 2: scene root -> groupA via groupA.attach(box)
  events.length = 0; rootEvents.length = 0;
  groupA.attach(box);
  visitor.sync();
  check('scene -> groupA.attach fires root-, visitor leave + enter, and no root+',
    rootEvents.join(',') === 'root-:box' &&
    events.filter(x => x === 'leave:box').length === 1 &&
    events.filter(x => x === 'enter:box').length === 1,
    `roots=${rootEvents} events=${events}`);

  // Topology 3: groupA -> groupB within watched scene via groupB.attach(box)
  events.length = 0; rootEvents.length = 0;
  groupB.attach(box);
  visitor.sync();
  check('groupA -> groupB.attach fires 1 leave + 1 enter and 0 root events',
    rootEvents.length === 0 &&
    events.filter(x => x === 'leave:box').length === 1 &&
    events.filter(x => x === 'enter:box').length === 1 &&
    events.filter(x => x === 'enter:child').length === 1,
    `roots=${rootEvents} events=${events}`);

  // Topology 4: watched scene -> off-scene -> re-enter watched scene root
  events.length = 0; rootEvents.length = 0;
  offGroup.attach(box);
  visitor.sync();
  check('groupB -> offGroup.attach fires leave only',
    events.filter(x => x === 'leave:box').length === 1 &&
    events.filter(x => x === 'enter:box').length === 0);

  events.length = 0; rootEvents.length = 0;
  groupA.attach(box);
  groupB.add(box); // attach followed by add before sync(): zero duplicate enters!
  visitor.sync();
  check('attach + add before sync() produces exactly 1 enter per node (zero duplicates)',
    events.filter(x => x === 'enter:box').length === 1 &&
    events.filter(x => x === 'enter:child').length === 1,
    `events=${events}`);

  // Topology 5: groupB -> scene root + self-attach scene.attach(box)
  events.length = 0; rootEvents.length = 0;
  scene.attach(box);
  visitor.sync();
  check('groupB -> scene.attach fires root+ and 1 leave + 1 enter',
    rootEvents.join(',') === 'root+:box' &&
    events.filter(x => x === 'leave:box').length === 1 &&
    events.filter(x => x === 'enter:box').length === 1);

  events.length = 0; rootEvents.length = 0;
  scene.attach(box);
  visitor.sync();
  check('same-parent scene.attach(box) pairs root- with root+ and leave with enter 1:1',
    rootEvents.join(',') === 'root-:box,root+:box' &&
    events.filter(x => x === 'leave:box').length === 1 &&
    events.filter(x => x === 'enter:box').length === 1);

  visitor.remove();
  roots.remove();
}
