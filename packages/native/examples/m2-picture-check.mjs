// Shared scene and camera. Dynamic shadows, local changes and ownership after removal.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import sharp from 'sharp';
import { THREE as T, createEngine, runFrames, TSL } from 'threedog-native/core';
const { mergeColored, bakeVertexAO } = await import('threedog');
const width=480,height=270, dir='out/m2-picture';
mkdirSync(dir,{recursive:true});
const e=createEngine({headless:true,width,height,renderProfile:{exposure:'fixed',lighting:'none',toneMapping:'none',ao:false},quality:{preset:'high',upscaler:'off',rt:false,ddgi:false,log:false}});
const {scene,camera,gfx}=e, u=gfx.uniforms;
const sun=new T.DirectionalLight(0xffe5c1,3.2);
sun.position.set(-4,5,2);sun.castShadow=true;
sun.shadow.mapSize.set(1024,1024);
sun.shadow.normalBias=.018;
scene.background=new T.Color(0xabcfe3);
scene.add(sun,new T.HemisphereLight(0xc8e2ff,0x9d7386,1.12));
camera.position.set(0,2.2,6); camera.lookAt(0,.7,0);camera.fov=35;camera.updateProjectionMatrix();
const mat=new T.MeshStandardMaterial({color:0xc16a47,roughness:.76});
const group=new T.Group();scene.add(group);
const floor=new T.Mesh(new T.PlaneGeometry(18,18),new T.MeshLambertMaterial({color:0xead39a}));
floor.rotation.x=-Math.PI/2;floor.receiveShadow=true;scene.add(floor);
const sphere=new T.SphereGeometry(.66,32,18);
const instance=new T.InstancedMesh(sphere,mat,1);
const batch=new T.BatchedMesh(1,1000,4500,mat);
batch.addInstance(batch.addGeometry(sphere));
const plain=new T.Mesh(sphere,mat);
const objects=[instance,plain,batch];
objects.forEach((o,i)=>{o.position.set((i-1)*1.9,.66,0);o.castShadow=o.receiveShadow=true;group.add(o)});
const assembly=new T.Group();
for(const x of [-.8,0,.8]){
  const box=new T.Mesh(new T.BoxGeometry(.5,1.85,.5,3,8,3),new T.MeshLambertMaterial({color:0x4f7982}));
  box.position.set(x,.925,-1.75);assembly.add(box);
}
const geo=mergeColored(assembly);
const ao=bakeVertexAO(geo,{samples:12,radius:1,output:'occlusion'});
assert.ok(Math.max(...ao)>0);
bakeVertexAO(geo,{samples:12,radius:1});
const back=new T.Mesh(geo,new T.MeshLambertMaterial({vertexColors:true}));back.castShadow=back.receiveShadow=true;scene.add(back);
const plant=new T.BoxGeometry(.12,.8,.12).translate(0,.4,0);
const waving=new T.MeshLambertMaterial({color:0x5a943d});
gfx.applyEffects(waving,{wind:.62,clouds:false});
const stems=new T.InstancedMesh(plant,waving,6);
for(let i=0;i<6;i++){
  stems.setMatrixAt(i,new T.Matrix4().makeRotationY(i*.8).setPosition(i*.26-2.6,0,1.05));
}
const one=new T.Mesh(plant,waving);one.position.set(1.7,0,1.05);one.rotation.y=1.3;
for(const o of [one,stems]){o.castShadow=true;scene.add(o);}
u.uWind.value=0;
async function grab(name){
  await runFrames(e,4);
  const buf=Buffer.from(e.renderer.readPixels());
  await sharp(buf,{raw:{width,height,channels:4}}).png().toFile(dir+'/'+name+'.png');
  return buf;
}
function diff(a,b,left=0,right=width,top=0,bottom=height){
  let n=0;
  for(let y=top;y<bottom;y++)for(let x=left;x<right;x++){
    const i=(y*width+x)*4;
    if(Math.max(...[0,1,2].map(k=>Math.abs(a[i+k]-b[i+k])))>3)n++;
  }
  return n;
}
try {
  await e.start();
  const ref=await grab('lit');
  const variants={bands:{bands:3}, shade:{shade:0x8696ff,light:sun,strength:.85},
    ink:n=>TSL.smoothstep(.45,.49,n),flat:{surface:({albedo})=>albedo},paint:{surface:({albedo,cosine,visibility,indirect})=>albedo.mul(TSL.mix(TSL.vec3(.14,.12,.26),TSL.vec3(1,.93,.82),TSL.smoothstep(.1,.5,cosine.mul(visibility)))).add(indirect.mul(.35))}};
  for(const [name,rule] of Object.entries(variants)){
    const scope=gfx.terms.overrideDiffuseResponse(rule,{root:group});
    const image=await grab(name);
    const changes=[0,1,2].map(i=>diff(ref,image,i*160,(i+1)*160));
    console.log(name,changes);
    assert.ok(changes.every(n=>n>100));
    assert.equal(diff(ref,image,0,width,0,30),0);
    scope.remove();
    assert.ok(objects.every(o=>o.material===mat));
  }
  const local=gfx.terms.overrideDiffuseResponse({shade:0x7788ff,light:sun},{mesh:instance});
  const isolated=await grab('local');
  assert.ok(diff(ref,isolated,0,160)>100);
  assert.equal(diff(ref,isolated,180),0);
  local.remove();
  const restored=await grab('restored');
  console.log('restored',diff(ref,restored));assert.equal(diff(ref,restored),0);
  sun.intensity=0;
  const off=await grab('off');
  const tint=gfx.terms.overrideDiffuseResponse({shade:0xffffff,light:sun},{root:group});
  assert.equal(diff(off,await grab('offShade')),0);tint.remove();
  sun.intensity=3.2;
  u.uWind.value=2;u.uWindGust.value=.5;u.uWindDir.value.set(1,0);
  const sway=await grab('wind');
  u.uWindDir.value.set(0,0);
  const calm=await grab('calm');
  console.log('wind',diff(calm,sway,0,175),diff(calm,sway,300),diff(ref,calm));
  assert.ok(diff(calm,sway,0,175)>30 && diff(calm,sway,300)>30);
  assert.equal(diff(ref,calm),0);
} finally {await e.dispose();}
