import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import {Character} from '../modules/characters/Character.js';
import {jumpOf,tryJump,water,ownState,finish} from '../modules/characters/movers/common.js';
import {endMove,beginMove} from '../modules/characters/movers/support.js';
function body(){
  const log=[];
  const engine={events:{emit:(k,x)=>log.push([k,x])},ground:{height:x=>x?0:10,water:x=>x?6:-Infinity},
    players:{list:()=>[]},mod:{has:()=>false,rule:()=>({decide:()=> 'rescue'})}};
  return Object.assign(Object.create(Character.prototype),{root:new THREE.Object3D(),engine,velocity:new THREE.Vector2(),
    log,swimDepth:1,stepHeight:0.3,grounded:false,canJump:true,maxJumps:2,jumpSpeed:5,_store(){}});
}
test('load clears null safety and transient jump release state',()=>{
  const c=body();Object.defineProperty(c,'mover',{value:null});c.safeGround=new THREE.Vector3(4,2,3);jumpOf(c).cut=true;
  c.loadMotion({safe:null,vy:4});
  assert.equal(c.safeGround,null);
  c.releaseJump();
  assert.equal(c.vy,4);
});
test('refilled airborne jumps consume exactly one charge each',()=>{
  const c=body(),j=jumpOf(c);
  j.used=2;c.resetJumps();
  for(let i=1;i<=2;i++){j.buffer=1;tryJump(c);assert.equal(j.used,i);}
  c.addJumps();j.buffer=1;tryJump(c);
  assert.deepEqual(c.log.map(x=>x[1].index),[1,2,2]);
});
test('a blocked attempt from dry ground never puts the character into water',()=>{
  const c=body();c.water='block';c.root.position.x=1;
  const a=water(c,0,0);
  let mode;c.states=(_,s)=>{mode=s.water;};ownState(c,'idle',0);
  assert.equal(a.ground,10);assert.equal(a.swimY,-Infinity);
  assert.equal(mode,null);
  water(c,0,0);
  assert.equal(c.log.length,0);
});
test('camera-facing uses the camera assigned to the controlled character',()=>{
  const c=body();c.facing=0;c.turnSpeed=10;c.faceMode='camera';
  c.engine.players.list=()=>[{id:'guest',character:c}];
  c.engine.cameras={forward:id=>id==='guest'?{x:1,z:0}:{x:0,z:1}};
  finish(c,1);assert.equal(c.facing,Math.PI/2);
});
test('fall cannot replace safety with the out-of-bounds landing',()=>{
  const c=body();c.fall={belowY:0};c.safeGround=new THREE.Vector3(1,2,3);c.grounded=true;
  c.root.position.y=-10;endMove(c,1,null);
  assert.deepEqual(c.root.position.toArray(),[1,2,3]);
  assert.equal(beginMove(c),true);
});
test('no rescue target emits one fall until the character returns',()=>{
  const c=body();c.fall={belowY:0};c.root.position.y=-4;
  endMove(c,1,null);endMove(c,1,null);
  assert.equal(c.log.length,1);
  assert.equal(c.grounded,false);
});
