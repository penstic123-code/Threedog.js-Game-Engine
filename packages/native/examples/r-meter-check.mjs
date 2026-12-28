import {createEngine,runFrames,THREE as T} from 'threedog-native/core';
import {managedScene,settleDaylight} from '../src/picturePolicy.js';
import assert from 'node:assert/strict';
const e=createEngine({width:240,height:160,[managedScene]:true,headless:true,argv:[],quality:{rt:false,ddgi:false,upscaler:'off',log:false},renderProfile:{ao:false}});
const mat=new T.MeshBasicMaterial();
const plane=new T.Mesh(new T.PlaneGeometry(100,100),mat);
e.scene.add(plane);e.camera.position.set(0,0,5);e.camera.lookAt(0,0,0);
settleDaylight(e);
try{
await e.start();
const values=[];
for(const l of [.001,.01,.04,.09,.18,.25,.4,.55,.8,1,1.5,4,100,1000]){
 mat.color.setScalar(l);e.quality.resetExposure();await runFrames(e,5);
 values.push(e.renderer.readPixels()[4*(80*240+120)]);
}
console.log('full-field ramp',values);
assert.ok(values.every((v,i)=>i===0||v>=values[i-1]-1));
assert.ok(values[1]<55 && values[4]>=110 && values[4]<=140);
assert.ok(values[8]-values[4]>60 && values[9]<230);
mat.color.setScalar(.01);
await runFrames(e,2);
const partial=e.renderer.readPixels()[4*(80*240+120)];
e.quality.resetExposure();
await runFrames(e,4);
const restored=e.renderer.readPixels()[4*(80*240+120)];
console.log({partial,restored});
assert.ok(partial<restored && Math.abs(restored-values[1])<3);
}finally{plane.geometry.dispose();mat.dispose();await e.dispose()}
