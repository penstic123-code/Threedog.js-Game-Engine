import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import {addProps} from '../modules/content/props.js';
import {IdCheck} from '../modules/content/ids.js';
import {settle} from '../modules/content/models.js';
function fixture(){
  const records=[];
  const e={world:{setOrigin(){},add:r=>{records.push(r);}},grids:{placement:()=>({kind:'bed',fields:{grid:{id:'g'},rot:0,position:{x:1},hp:10}})}};
  const st={propsPresenter:true,templates:new Map([['tree',{}]]),templateFields:new Map(),templateSrc:new Map()};
  const api={where:()=>({x:0,y:0,z:0}),_floorOf(){},_facingOf(){}};
  e.assets={_protoHolds:new WeakMap([[api,null]])};
  const ids=new IdCheck();
  return {records,load:p=>addProps(e,api,[p],st,()=>null,ids)};
}
for(const prop of [{model:'tree'},{template:'tree'}])test('duplicate generated identity '+JSON.stringify(prop),()=>{
  const {records,load}=fixture();
  load(prop);
  assert.throws(()=>load(prop),/content-id/);
  assert.throws(()=>load({...prop,id:records[0].id}),/content-id/);
  assert.equal(records.length,1);
});
test('placement owns identity and transform, custom fields override rule defaults',()=>{
  const {records,load}=fixture(), item={id:'a',grid:'g',item:'bed',cell:[0,0]};
  for(const key of ['id','kind','position','rot','grid','zone'])assert.throws(()=>load({...item,fields:{[key]:42}}),/content-misuse/);
  load({...item,fields:{hp:3}});
  assert.equal(records.length,1);
  assert.equal(records[0].hp,3);
});
test('mirror signs affect center and transform but never dimensions',()=>{
  const o=new THREE.Object3D(), added=[];
  o.userData={colliders:[],measure:{size:new THREE.Vector3(2,4,6),center:new THREE.Vector3(1,2,3),base:{width:2,x:1,z:3}}};
  const rec={position:{x:0,y:10,z:0},ground:false,scale:[-2,-1,1]};
  const e={colliders:{add:c=>{added.push(c);return {remove(){}};}}};
  settle(e,rec,o,{collide:true});
  assert.deepEqual(added[0].size,[4,4,6]);
  assert.deepEqual(added[0].position,{x:-2,z:3});
  assert.equal(added[0].y,6);
  assert.deepEqual(o.scale.toArray(),rec.scale);
  settle(e,rec,o,{collide:'circle'});
  assert.deepEqual(added[1].size,[4,4,4]);
});
