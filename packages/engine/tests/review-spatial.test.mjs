import test from 'node:test';
import assert from 'node:assert/strict';
import {sampleGrid,decodePng} from '../core/scene/grid.js';
import {deflateSync} from 'node:zlib';
import {createTerrain} from '../modules/terrain/terrainGen.js';
import {Colliders} from '../modules/collision/Collision.js';
import {ChunkStream} from '../core/stream/chunkStream.js';
import {Source} from '../core/stream/streamSources.js';
test('grid clamps sample coordinates before interpolation',()=>{
  for(const interp of ['linear','cubic','nearest']){
    const opt={width:2,height:1,cellSize:1,interp};
    const f=sampleGrid([0,1],opt);
    assert.equal(f(-.5,0),0);assert.equal(f(Infinity,0),1);
    assert.equal(sampleGrid([0,1],{...opt,outside:-1})(-.5,0),-1);
  }
});
test('PNG rows must be complete, with valid filters',async()=>{
  const chunk=(name,data)=>{const len=Buffer.alloc(4);len.writeUInt32BE(data.length);return Buffer.concat([len,Buffer.from(name),data,Buffer.alloc(4)]);};
  const png=row=>Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',Buffer.from('00000001000000010800000000','hex')),chunk('IDAT',deflateSync(Buffer.from(row))),chunk('IEND',Buffer.alloc(0))]);
  assert.equal((await decodePng(png([0,12]))).samples[0],12);
  for(const row of [[0],[5,1],[0,1,2]])await assert.rejects(decodePng(png(row)),{code:'grid-data'});
});
test('terrain resolution has to form a finite cell grid',()=>{
  assert.equal(createTerrain({resolution:8}).CELL,8);
  for(const resolution of [0,-1,2.5,Infinity,'4',NaN])assert.throws(()=>createTerrain({resolution}),{code:'terrain-option'});
});
test('chunk planning expands with cover, respecting source radius',()=>{
  const plan=new ChunkStream({chunks:new Map(),_want:[]},{inArea:()=>false});
  const s={x:0,z:0,reach:Source.prototype.reach,_cover:0};
  const follow=()=>plan.follow([s],32,1);
  assert.equal(follow(),true);assert.equal(follow(),false);
  s._cover=320;assert.equal(follow(),true);assert.ok(plan.centers[0].R>=10);
  s.radius=32;follow();assert.equal(plan.centers[0].R,1);
  assert.throws(()=>plan.follow([{x:1,z:1}],Number.MIN_VALUE,1),{code:'stream-option'});
});
test('vertical intersections clip both cylinders and boxes and return cap normals',()=>{
  for(const _b of [true,false]){
    const item={_b,x:0,z:0,y:0,r:1,h:2,c:1,s:0,hw:1,hd:1};
    const ctx={engine:{ground:{height:()=>0}},_grid:{query:()=>[item]}};
    const hit=(a,b)=>Colliders.prototype._sweepGrid.call(ctx,{x:0,y:a,z:0},{x:0,y:b,z:0},0);
    assert.equal(hit(10,0).distance,8);assert.equal(hit(10,0).normal.y,1);
    assert.equal(hit(-2,1).normal.y,-1);assert.equal(hit(2,3),null);
  }
});
import { collidersNear, collidersStamp } from '../core/stream/chunkStream.js';
test('a solid overhanging an adjacent chunk participates in collisions and invalidation',()=>{
  const c={solid:true,colliders:{trees:new Float32Array([32.1,10,4])},treeToken:{}};
  const chunks=new Map([['1,0',c]]);
  const hits=[];
  collidersNear(chunks,32,29,10,.5,(...a)=>hits.push(a));
  assert.equal(hits.length,1);
  assert.ok(collidersStamp(chunks,32,29,10,.5).includes(c.treeToken));
  c.solid=false;
  collidersNear(chunks,32,29,10,.5,(...a)=>hits.push(a));
  assert.equal(hits.length,1);
});
const colliders=mode=>new Colliders({ground:{height:()=>0},movement:{height:2,radius:0.4}},{cameraOcclusion:mode});
test('sweeps starting inside give a unit normal along the nearest exit',()=>{
  const c=colliders();
  const circle=c.add({shape:'circle',radius:2,position:[0,0,0]});
  assert.deepEqual(c.sweep([0,1,0],[3,1,0]).normal.toArray(),[1,0,0]);
  circle.remove();
  c.add({shape:'box',position:[0,0,0],size:[20,6,2]});
  assert.deepEqual(c.sweep([9.5,1,0.9],[9.5,1,2],{radius:0}).normal.toArray(),[0,0,1]);
});
test('a point inside a box leaves via the nearest edge, contact alone does not push',()=>{
  const c=colliders(), pos={x:0,y:1,z:0.5};
  c.add({shape:'box',position:[0,0,0],size:[4,6,4]});
  assert.equal(c.resolve(pos,0),true);
  assert.equal(pos.z,2);
  assert.equal(c.resolve(pos,0),false);
});
test('unobstructed short camera arms never extend beyond request',()=>{
  for(const mode of ['colliders','both','meshes']){
    const c=colliders(mode);
    assert.equal(c.cameraDistance({x:0,y:0,z:0},{x:0.5,y:0,z:0},0.5),0.5);
  }
});
test('an overhead box blocks a vertical camera arm',()=>{
  const c=colliders('colliders');
  c.add({shape:'box',position:[0,3,0],size:[4,1,4],y:3});
  assert.equal(c.cameraDistance({x:0,y:1,z:0},{x:0,y:8,z:0},7,0),2);
});
