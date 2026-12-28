// Same authored RGB rule, baked AO and indexed meshes. Count project code only.
import assert from 'node:assert/strict';
import * as T from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { bakeVertexAO, mergeColored } from 'threedog';
const root = new T.Group();
for (const x of [-.4,.4]) {
  const mesh = new T.Mesh(new T.BoxGeometry(.5,1,1,3,3,3), new T.MeshStandardMaterial({color:0x6680b8}));
  mesh.position.x=x;
  root.add(mesh);
}
function paint(p,n,c) { c.multiplyScalar(.9+.1*n.y); }
function raw() {
  root.updateMatrixWorld(true);
  const inv=root.matrixWorld.clone().invert(), parts=[];
  root.traverse(m=>{
    if (!m.isMesh) return;
    const g=m.geometry.clone().applyMatrix4(inv.clone().multiply(m.matrixWorld));
    const {position:p,normal:n}=g.attributes;
    const a=new T.BufferAttribute(new Float32Array(p.count*3),3);
    for(let i=0;i<p.count;i++) {
      const c=m.material.color.clone();
      paint(new T.Vector3().fromBufferAttribute(p,i),new T.Vector3().fromBufferAttribute(n,i),c);
      a.setXYZ(i,c.r,c.g,c.b);
    }
    g.setAttribute('color',a);
    parts.push(g);
  });
  return mergeGeometries(parts);
}
function current() {
  return mergeColored(root,{paint});
}
const a=raw(),b=current();
assert.deepEqual(a.index.array,b.index.array);
for(const k of ['position','normal','color','uv']) {
  const x=a.attributes[k].array, y=b.attributes[k].array;
  assert.equal(x.length,y.length);
  assert.ok(x.every((v,i)=>Math.abs(v-y[i])<1e-6),k);
}
const cfg={samples:16,radius:1,seed:3};
function previousAO(g) {
  const copy=g.clone();
  copy.deleteAttribute('color');
  bakeVertexAO(copy,{...cfg,strength:1});
  const c=copy.attributes.color;
  return Float32Array.from({length:c.count},(_,i)=>1-c.getX(i));
}
function currentAO(g) {
  return bakeVertexAO(g,{...cfg,output:'occlusion'});
}
const ao=currentAO(b);
assert.ok(Math.max(...ao)>0);
assert.deepEqual(previousAO(a),ao);
const count=f=>f.toString().split('\n').slice(1,-1).filter(s=>s.trim()).length;
console.log({raw:count(raw), current:count(current), previousAO:count(previousAO), currentAO:count(currentAO), vertices:ao.length});
