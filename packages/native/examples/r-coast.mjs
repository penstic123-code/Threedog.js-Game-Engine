// Same scene and camera path for stock Three materials, managed lighting and an author's takeover.
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight, nativeDaylight } from '../src/picturePolicy.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const [dir='out/R/active', style='lit', mode='managed'] = process.argv.slice(2);
mkdirSync(dir,{recursive:true});
const width=960, height=540, tag=style+'-'+mode;
const manual=mode==='plain', raw=mode==='native', flat=style==='flat';
const fixed = mode.startsWith('fixed');
const experiment = {
  equal:nativeDaylight(), direction:{sun:{direction:[-5,3,4]}}, tint:{sun:{color:0xff8637}},
  ambient:{ambient:{sky:0x91b4cf}}, fixed:{}, fixedBands:{}, fixedFlat:{}, fixedNoAO:{ao:false}, fixedNoGI:{},
  fixedNoFill:{ambient:{intensity:0}}, fixedNoSun:{sun:{intensity:0}}, fixedDark:{sun:{intensity:0},ambient:{intensity:0}},
};
const e=createEngine({ title:'R coastal foundry', headless:true, width,height, argv:[], saveDir:join(dir,'save'),
  [managedScene]: !manual, ...(manual?{lights:false,ao:false,autoExposure:false}:{}),
  ...(mode in experiment?{renderProfile:{...experiment[mode],...(fixed?{exposure:'fixed'}:{})}}:{}),
  ...(style==='ink'?{renderProfile:'unlit-flat'}:{}),
  quality:{ log:false,rt:false,...(mode==='force'?{ddgi:true}:{}),...(mode==='scaled'?{upscaler:'dlss'}:{}),...(manual||raw?{ddgi:false,upscaler:'off'}:{}),...(mode==='noGI'||mode==='fixedNoGI'?{ddgi:false}:{}) } });
const {scene,camera}=e;
if(manual){
  const sun=new T.DirectionalLight(0xfff5e7,5.6);sun.position.fromArray(nativeDaylight().sun.direction);sun.castShadow=true;
  scene.add(sun,new T.HemisphereLight(0xc4dfff,0x978a7d,2.4));scene.background=new T.Color(0x91a7be);
}
const mats=new Map();
function material(color,extra={}){
  const key=JSON.stringify([color,extra]); if(mats.has(key))return mats.get(key);
  const M=flat||style==='ink'?T.MeshBasicMaterial:style==='toon'?T.MeshToonMaterial:style==='lambert'?T.MeshLambertMaterial:T.MeshStandardMaterial;
  const m=new M({color,...(M===T.MeshStandardMaterial?extra:{})});mats.set(key,m);return m;
}
function add(g,c,x,y,z,extra){
  const mesh=new T.Mesh(g,c?.isMaterial?c:material(c,extra));mesh.position.set(x,y,z);
  mesh.castShadow=mesh.receiveShadow=true;scene.add(mesh);return mesh;
}
const box=(x,y,z,w,h,d,c,ext)=>add(new T.BoxGeometry(w,h,d),c,x,y,z,ext);
const white=0xffebca, wood=0x9e5432, dark=0x20374a, roof=0x286c77;
box(0,-.22,-2,17,.44,10,0xcba675);
box(0,-.66,-23,160,.16,58,0x4285a3,{roughness:.19,metalness:.18}).castShadow=false;
for(let i=0;i<13;i++){
  const hill=add(new T.IcosahedronGeometry(1,1),i%2?0x719499:0x68869b,(i-6)*6,-2,-26-5*Math.sin(i));
  hill.scale.set(8,4+3*Math.cos(i*1.62),6);
}
box(-3.4,1.8,-5,6,.24,4,roof).position.y=3.65;
box(-6.25,1.8,-5,.25,3.6,4,white);
box(-3.4,1.8,-7,5.8,3.6,.18,white);
for(const x of [-6,-3.35,-.75])box(x,1.8,-3.17,.16,3.6,.16,wood);
for(let i=0;i<14;i++)box(-6.1+i*.42,3.42,-4.82,.1,.23,4.2,wood);
box(-3.6,.7,-5,3,.15,1,wood);for(const x of [-4.9,-2.3])box(x,.35,-5,.15,.7,.8,dark);
for(const x of [-1.35,0,1.35])add(new T.SphereGeometry(.61,48,30),x<0?0xe0aa53:x?0x468e98:white,x,.61,-.15,{metalness:x<0?.92:.02,roughness:x===0?.82:.2});
for(let i=0;i<24;i++)box(-.2+i*.32,.62,-6.7,.045,1.24,.045,dark);
box(3.5,1.25,-6.7,7.6,.08,.09,dark);
for(let i=0;i<5;i++){
 const x=3.4+Math.sin(i*2)*1.3,z=-3.45+Math.cos(i*2)*1.68;
 add(new T.CylinderGeometry(.09,.15,2.7,8),wood,x,1.35,z);
 for(let j=0;j<3;j++)add(new T.IcosahedronGeometry(1,1),[0x315e47,0x558249,0x96ad50][j],x+.27*j,2+.48*j,z).scale.set(1.1,.78,1.04);
}
const grass=new T.InstancedMesh(new T.ConeGeometry(.045,.56,3),material(0x6d8a3b),1300);
const tmp=new T.Object3D();
for(let i=0;i<grass.count;i++){
 tmp.position.set(2.7+3.7*((i*.61803399)%1),.17,-5+6*((i*.39782)%1));
 tmp.rotation.z=.42*Math.sin(i);tmp.scale.y=.65+.4*Math.cos(i*2.1);tmp.updateMatrix();
 grass.setMatrixAt(i,tmp.matrix);
}
grass.castShadow=grass.receiveShadow=true;scene.add(grass);
box(-4,.55,.2,2.5,.59,1.25,0xc44322);box(-4.25,1.15,.2,1.16,.7,1.14,roof);
for(const x of [-4.85,-3.15])for(const z of [-.46,.86])add(new T.CylinderGeometry(.36,.36,.25,28),dark,x,.36,z).rotation.x=Math.PI/2;
add(new T.CylinderGeometry(.13,.19,1.14,12),dark,.08,1.28,-2.36);
add(new T.SphereGeometry(.19,20,14),0xb47250,.08,2,-2.36);
for(const x of [-.04,.2])box(x,.37,-2.36,.16,.74,.2,wood);
const glass=material(0xa1d9e9,{roughness:.12});
glass.transparent=true;glass.opacity=.42;glass.depthWrite=false;
box(-4.64,1.64,-3.22,2.5,1.68,.04,glass).castShadow=false;
function pose(i){
 const x=i/60;
 camera.position.set(3.1*Math.sin(x),2.45+.25*Math.sin(x),8.5);
 camera.lookAt(-.2,1.54,-2.6);camera.updateMatrixWorld();
}
camera.fov=49;camera.updateProjectionMatrix();pose(0);
if(!manual)settleDaylight(e);
const look=style==='bands'?e.gfx.terms.overrideDiffuseResponse({bands:3},{root:scene}):null;
const samples=[],sum={style,mode,width,height};
try{
 await e.start();
 for(let i=0;i<96;i++)await runFrames(e,1);
 e.writePng(join(dir,tag+'.png'),{allowBlank:mode==='fixedDark'});
 if(mode in experiment){
   assert.ok(scene.environment?.userData.managedDaylight);
   assert.equal(scene.background,scene.environment);
   assert.ok(e.gfx.lights.sun.parent);
 }
 const before=e.renderer.readPixels().slice();
 for(let i=0;i<96;i++){
   pose(i);await runFrames(e,1);
   const frame=e.renderer.frame?.describe();
   if(frame?.gpuMs>0)samples.push(frame.gpuMs);
   if(i===47||i===95)e.writePng(join(dir,tag+'-'+i+'.png'),{allowBlank:mode==='fixedDark'});
 }
 samples.sort((a,b)=>a-b);
 Object.assign(sum,{samples:samples.length,gpuMedian:samples[Math.floor(samples.length*.5)],gpuP95:samples[Math.floor(samples.length*.95)],ddgi:!!e.renderer.engineGI?.ddgi,upscale:e.quality?.upscaleMode,ratio:e.quality?.upscaler?.ratio??1,scale:e.quality?._lv?.renderScale,requested:e.mod.get("render.upscaler").value(),native:e.quality?._nativeAA,profile:e._renderProfile?.name,background:scene.background?.type??scene.background?.getHexString?.(),env:!!scene.environment});
 if(mode==='fixedDark')assert.ok(before.every((x,i)=>i%4===3||x<=3));
 else assert.ok(before.some((x,i)=>i%4!==3&&x>30));
 if(sum.native && sum.ratio===1 && sum.requested==='auto'){
   const step=e.quality.resolutionStep();
   assert.ok(step.down()); await runFrames(e,5); assert.equal(e.quality.upscaler.ratio,1.5);
   step.up(); await runFrames(e,5); assert.equal(e.quality.upscaler.ratio,1);
   sum.recovered=true;
 }
 console.log('RESULT',JSON.stringify(sum));
 writeFileSync(join(dir,tag+'.json'),JSON.stringify(sum,null,2));
}finally{look?.remove();await e.dispose();}

