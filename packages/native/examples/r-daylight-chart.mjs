import {THREE as T,createEngine,runFrames} from 'threedog-native/core';
import {managedScene,settleDaylight} from '../src/picturePolicy.js';
import sharp from 'sharp';
import assert from 'node:assert/strict';
import {mkdirSync} from 'node:fs';
mkdirSync('out/daylight',{recursive:true});
const set={default:{},aces:{toneMapping:'aces'}};
for(const [id,profile] of Object.entries(set)){
 const e=createEngine({headless:true,argv:[],width:640,height:320,[managedScene]:true,quality:{rt:false,ddgi:false,upscaler:'off',log:false},renderProfile:profile});
 try{
 const {scene,camera}=e;
 camera.position.set(0,6,0);camera.up.set(0,0,-1);camera.lookAt(0,0,0);camera.fov=2*Math.atan(2/6)*180/Math.PI;camera.updateProjectionMatrix();
 const swatches=[0x303030,0x767676,0xbcbcbc,0xe7e7e7,0xbb4736,0x28805a,0x235687,0xfac544];
 for(let i=0;i<8;i++){
  const m=new T.Mesh(new T.BoxGeometry(.998,.1,3.99),new T.MeshStandardMaterial({color:swatches[i],roughness:1}));
  m.position.x=i-3.5;scene.add(m);
 }
 settleDaylight(e);await e.start();await runFrames(e,90);
 const file='out/daylight/'+id+'.png';
 e.writePng(file);
 const rgb=await sharp(file).removeAlpha().raw().toBuffer();
 const patches=swatches.map((_,i)=>Array.from(rgb.subarray((160*640+40+i*80)*3,(160*640+41+i*80)*3)));
 console.log(id,patches);
 const [,mid,light,white,,,,gold]=patches;
 assert.ok(Math.max(...mid)-Math.min(...mid)<12,'neutral card cast');
 if(id==='default'){
  assert.ok(mid.every(v=>Math.abs(v-118)<13),'middle grey');
  assert.ok(white.every((v,i)=>v-light[i]>28),'highlight separation');
  assert.ok(gold[0]-gold[2]>145,'gold chroma');
 }else assert.ok(mid[1]>130 && white[1]-light[1]<28,'explicit ACES retained');
 }finally{await e.dispose()}
}
