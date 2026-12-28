// No renderer required. Exercise real Three.js transforms, callbacks and scene events.
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Batching } from '../packages/engine/core/stream/Batching.js';
import { drawRoots, freezeContent, FROZEN } from '../packages/engine/render/staticGeometry.js';
const scene = new T.Scene(), boxes = new Map();
const occlusion = { watch([mesh], box) { boxes.set(mesh,box); return { remove: () => boxes.delete(mesh) }; } };
const B = new Batching({scene, gfx:{occlusion}});
const geometry = new T.BoxGeometry(), mat = new T.MeshStandardMaterial();
const make = (i,material=mat) => { const m = new T.Mesh(geometry,material); m.position.set(i % 24,0,Math.floor(i / 24)); return m; };
const items = Array.from({length:384}, (_,i)=>make(i));
const manual = make(25), dynamic = make(29);
dynamic.userData.static = false;
const ownDraw = make(88);
ownDraw.onAfterRender = () => {};
const ownShadow = make(87);
ownShadow.onBeforeShadow = () => {};
const ts = new T.MeshStandardNodeMaterial();
const shader = make(89,ts);
const group = new T.Group();
group.userData.batch = true;
for(let i=0; i<20; i++) group.add(make(i));
scene.add(manual,group);
for(const obj of [...items,dynamic,ownDraw,ownShadow,shader]) { scene.add(obj); freezeContent(obj); }
const list = scene.children, sublist = group.children;
const extra = new T.Group(), flag = new T.Object3D();
let inserted = false;
const hook = new T.Group();
hook.updateMatrixWorld = function(force) {
  assert.equal(scene.children,list);
  assert.equal(group.children,sublist);
  if (!inserted) { inserted = true; scene.add(extra); group.add(flag); }
  T.Group.prototype.updateMatrixWorld.call(this,force);
};
scene.add(hook);
function frame() {
  B.update();
  B.skip();
  try { scene.updateMatrixWorld(); }
  finally { B.unskip(); }
  assert.ok(!drawRoots.has(scene) && !drawRoots.has(group));
  assert.equal(Object.hasOwn(scene,'updateMatrixWorld'),false);
}
function pose(m) {
  const [{mesh,index}] = B.of(m);
  const inst = new T.Matrix4();
  mesh.getMatrixAt(index,inst); inst.premultiply(mesh.matrixWorld);
  assert.ok(inst.elements.every((v,i)=>Math.abs(v-m.matrixWorld.elements[i])<1e-5),'the batch applies the scene transform once');
  assert.ok(boxes.get(mesh)().containsPoint(new T.Vector3().setFromMatrixPosition(inst)));
}
scene.position.set(300,8,-50); scene.rotation.y = 0.45;
frame(); frame();
assert.ok(inserted && scene.children.includes(extra) && group.children.includes(flag));
assert.equal(B.stats.instances, items.length+20);
for (const obj of [manual,dynamic,ownDraw,ownShadow,shader]) assert.deepEqual(B.of(obj),[]);
assert.ok(dynamic.matrixAutoUpdate && !items[1].matrixAutoUpdate);
pose(items[0]); pose(group.children[2]);
scene.position.x += 100; group.position.x = 15;
frame(); pose(items[0]); pose(group.children[2]);
items[377].material = mat.clone();
items[378].layers.set(3);
items[379].onBeforeRender = () => {};
items[380].visible = false;
items[381].castShadow = true;
items[382].userData.batch = false;
frame();
for(let i=377; i<=382; i++) assert.deepEqual(B.of(items[i]),[]);
assert.equal(items[378].layers.mask,8);
assert.equal(B.of(items[383]).length,1);
assert.equal(B.stats.instances,items.length+20-6);
items[380].visible = true;
frame();frame();frame();
assert.equal(B.of(items[380]).length,1);
const kept = group.children[4];
group.remove(kept); manual.add(kept);
for(let i=0;i<4;i++)frame();
assert.equal(kept.layers.mask,1);
assert.equal(B.of(kept).length,0);
assert.equal(B.of(group).length,19);
assert.equal(B.skips.get(group).drawn.length,1);
assert.equal(B.skips.get(group).drawn[0],flag);
assert.equal(kept.parent,manual);
group.removeFromParent(); frame();
assert.ok(!B.skips.has(group));
assert.ok(!group.hasEventListener('childremoved',B._childrenChanged));
scene.add(group); frame();
for (let i=0;i<3;i++) {
  B.enabled=false;
  assert.ok(!boxes.size && !B.held.size && !B.groups.size && !B.skips.size);
  assert.ok(!scene.hasEventListener('childadded',B._childrenChanged));
  assert.ok(!group.hasEventListener('childremoved',B._childrenChanged));
  B.enabled=true;frame();
}
scene.clear();
frame();
B.dispose();
assert.equal(FROZEN.size,0);
assert.ok(items.every(o=>o.matrixAutoUpdate && !o.userData.batched));
assert.equal(items[378].layers.mask,8);
assert.equal(B.held.size,0);
assert.equal(boxes.size,0);
assert.equal(B.roots.size,0);
console.log('PASS draw hooks, world-space culling, edited layers, late topology, unbatch, disable, leave and re-enable');
