import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { LoftGeometry } from 'three/addons/geometries/LoftGeometry.js';
import { loft, mergeColored } from 'threedog';

const geo = new T.BoxGeometry(), map = new T.Texture();
const mat = new T.MeshStandardMaterial({color:0x3399aa,map});
const mesh = new T.Mesh(geo,mat);
const root = new T.Group();
root.add(mesh);
for (const material of [mat, new T.MeshBasicMaterial({transparent:true,opacity:.7}),
  new T.MeshStandardMaterial({emissive:0x100001}),new T.MeshBasicNodeMaterial(),new T.ShaderMaterial()]) {
  mesh.material = material;
  assert.throws(()=>mergeColored(root), /diffuseOnly/);
  assert.equal(mesh.material,material);
}
mesh.material=mat;
const extracted=mergeColored(root, {diffuseOnly:true});
assert.ok(Math.abs(extracted.attributes.color.getX(0)-mat.color.r)<1e-6);
assert.equal(geo.groups.length,6);
assert.equal(mat.map,map);
mesh.material=Array.from({length:6},()=>mat);
assert.throws(()=>mergeColored(root,{diffuseOnly:true}),/groups/);
const partial=geo.clone();partial.setDrawRange(3,6);
assert.throws(()=>mergeColored([[partial]]),/drawn/);
const moving=geo.clone();moving.morphAttributes.position=[geo.attributes.position.clone()];
assert.throws(()=>mergeColored([[moving]]),/morph/);
const rings=[0,2].map(z=>[[-1,-1],[1,-1],[1,1],[-1,1]].map(([x,y])=>new T.Vector3(x,y,z)));
const addon=new LoftGeometry(rings,{capStart:true,capEnd:true});
const axis=loft(rings.map(r=>({z:r[0].z,points:r.map(p=>[p.x,p.y])})));
for (const k of ['position','normal','uv']) assert.deepEqual(axis.attributes[k].array,addon.attributes[k].array);
assert.deepEqual(axis.index.array,addon.index.array);
const slots=[mat,new T.MeshStandardNodeMaterial()];
const grouped=new T.Mesh(mergeGeometries([axis,addon.translate(3,0,0)],true),slots);
assert.deepEqual(grouped.geometry.groups.map(g=>g.materialIndex),[0,1]);
assert.equal(grouped.material[0].map,map);
assert.ok(grouped.material[1].isNodeMaterial);
assert.equal(grouped.geometry.attributes.uv.count,2*axis.attributes.uv.count);
console.log('PASS vertex color extraction fails before loss, grouped addon route, matching loft geometry and materials');
