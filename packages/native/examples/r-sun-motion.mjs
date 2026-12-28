// Render controller benchmark. Camera, resolution and exposure are fixed.
import {THREE as T, createEngine, runFrames} from 'threedog-native/core';
import {managedScene,settleDaylight} from '../src/picturePolicy.js';
import assert from 'node:assert/strict';
import {join} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
const dir=process.argv[2]??'out/verify/sun';
mkdirSync(dir,{recursive:true});

const e=createEngine({headless:true,width:640,height:360,argv:[],[managedScene]:true,renderProfile:{exposure:'fixed'},quality:{rt:false,ddgi:false,upscaler:'off',log:false},saveDir:join(dir,'saves')});
const {scene,camera}=e;
const lights=[new T.DirectionalLight(0xff8a30,3),new T.DirectionalLight(0x619cff,2)];
const [warm,cool]=lights;
warm.position.set(-5,2,-6);cool.position.set(4,2,-6);
scene.add(...lights);
for(let i=-1;i<=1;i++){
 const ball=new T.Mesh(new T.SphereGeometry(.75,48,24),new T.MeshStandardMaterial({color:0xc7c7c7,roughness:.08+.27*(i+1),metalness:i===0?.05:.95}));
 ball.position.x=i*1.8;scene.add(ball);
}
camera.position.set(0,1.3,5);camera.lookAt(0,.5,0);settleDaylight(e);
const frame=async(n=1)=>{for(let i=0;i<n;i++)await runFrames(e,1)};
const stats={};
const shot=async name=>{await frame(6);e.writePng(join(dir,name+'.png'));return e.renderer.readPixels().slice()};
const delta=(a,b)=>{let sum=0,max=0;for(let i=0;i<a.length;i++){const d=Math.abs(a[i]-b[i]);sum+=d;max=Math.max(d,max)}return {max,mean:sum/a.length}};
try{
 await e.start();await frame(40);
 const env=scene.environment,revision=()=>env.userData.daylightRevision??0;
 const first=await shot('both');
 scene.remove(warm);scene.add(warm);const reordered=await shot('reordered');
 stats.order=delta(first,reordered);
 const rev=revision();warm.position.x=5;await frame(4);
 stats.secondary=revision()-rev;
 await shot('moved');
 warm.position.x=-5;await frame(8);
 for(const [name,rate] of [['static',0],['slow',.0008],['fast',.025]]){
  const samples=[],gpu=[],r0=revision();
  for(let i=0;i<80;i++){
   const a=i*rate;
   cool.position.set(4*Math.cos(a)+6*Math.sin(a),2,-6*Math.cos(a)+4*Math.sin(a));
   const t=performance.now();await frame();samples.push(performance.now()-t);
   gpu.push(e.renderer.frame.describe().gpuMs);
  }
  const ms=xs=>xs.sort((a,b)=>a-b)[Math.ceil(xs.length*.95)-1];
  stats[name]={updates:revision()-r0,p95wall:ms(samples),p95gpu:ms(gpu)};
 }
 console.log(JSON.stringify(stats));
 writeFileSync(join(dir,'sun.json'),JSON.stringify(stats,null,2));
 assert.ok(stats.order.max<=2);assert.ok(stats.secondary>0);assert.equal(stats.static.updates,0);assert.ok(stats.slow.updates<30);
 const prev=revision();
 cool.position.x+=.001;await frame();
 assert.equal(revision(),prev);
 await frame();assert.equal(revision(),prev+1);
 cool.color.multiplyScalar(.5);cool.intensity*=2;await frame(2);
 assert.equal(revision(),prev+1,'same radiance must not rebake');
 cool.color.set(0);await frame(2);assert.equal(revision(),prev+2);
}finally{await e.dispose()}

