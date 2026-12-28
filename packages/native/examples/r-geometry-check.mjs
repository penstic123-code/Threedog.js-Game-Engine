// Stock geometry contracts required by the author recipes. No GPU or engine setup.
import * as T from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { LoftGeometry } from 'three/addons/geometries/LoftGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import assert from 'node:assert/strict';
const shape=new T.Shape([[-1,-1],[1,-1],[1,.8],[0,1],[-1,.8]].map(([x,y])=>new T.Vector2(x,y)));
const rings=[1,.6,.9].map((r,y)=>Array.from({length:16},(_,j)=>new T.Vector3(r*Math.sin(j*Math.PI/8),y,r*Math.cos(j*Math.PI/8))));
const original=new T.BoxGeometry(2,1,2);
const round=new RoundedBoxGeometry(2,1,2,2,.05);
const profile=new T.ExtrudeGeometry(shape,{depth:.8,bevelSize:.05,bevelThickness:.05,bevelSegments:2});
const loft=new LoftGeometry(rings);
const turned=new T.LatheGeometry([new T.Vector2(.5,0),new T.Vector2(1,1),new T.Vector2(.5,2)]);
const meshes=[original,round,profile,loft,turned];
for(const g of meshes){
 const {position,normal}=g.attributes;
 assert.equal(position.count,normal.count);
 assert.ok(normal.array.every(Number.isFinite));
 g.computeBoundingBox();
 console.log(g.type,(g.index?.count??position.count)/3,'triangles',g.groups.length,'groups');
}
assert.ok(original.boundingBox.equals(round.boundingBox));
const parts=[profile,profile.clone().translate(3,0,0)];
for(const groups of [true,false]){
 const merged=mergeGeometries(parts,groups);
 assert.equal(merged.attributes.position.count,2*profile.attributes.position.count);
 assert.equal(merged.groups.length,groups?2:0);
 merged.dispose();
}
for(const g of new Set([...meshes,...parts]))g.dispose();

// A static prop with varying elliptical cross sections and a painted collar.
// Both routes start with the same authored dimensions. Prefer the addon
// directly for arbitrary oriented 3D rings, and loft for axial dimensions.
const { loft: axial, mergeColored } = await import('threedog');
const sections = [
  {y:0,width:1,height:.85}, {y:.25,width:1.35,height:1},
  {y:1.1,width:.7,height:.6,x:.12}, {y:1.23,width:.8,height:.68,x:.12}
];
function threeBody() {
  const rings = sections.map(({y,width,height,x=0}) =>
    Array.from({length:24}, (_,i) => {
      const a = 2*Math.PI*((24-i)%24)/24;
      return new T.Vector3(x+width*.5*Math.cos(a), y, height*.5*Math.sin(a));
    }));
  return new LoftGeometry(rings,{capStart:true,capEnd:true});
}
const direct=threeBody(), axialBody=axial(sections,{axis:'y'});
for (const name of ['position','normal','uv']) {
  assert.deepEqual(axialBody.attributes[name].array,direct.attributes[name].array);
}
assert.deepEqual(axialBody.index.array,direct.index.array);
const prop=new T.Group();
prop.add(new T.Mesh(axialBody,new T.MeshStandardMaterial({color:0x448888})));
const collar=new T.Mesh(new T.CylinderGeometry(.42,.42,.06,24),new T.MeshStandardMaterial({color:0xffcc88}));
collar.position.set(.12,1.23,0); collar.scale.z=.85; prop.add(collar);
const merged=mergeColored(prop);
assert.equal(merged.index.count,direct.index.count+collar.geometry.index.count);
assert.equal(merged.attributes.color.count,merged.attributes.position.count);
assert.ok(merged.attributes.normal.array.every(Number.isFinite));
console.log('axial / addon identical, static parts 2 -> 1, triangles',merged.index.count/3);
for (const mesh of prop.children) {mesh.geometry.dispose();mesh.material.dispose();}
direct.dispose();merged.dispose();
