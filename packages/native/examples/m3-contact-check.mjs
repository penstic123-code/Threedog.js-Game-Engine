// Isolate a projected shadow on an authored palette. Separate color and depth motion.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import sharp from 'sharp';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const {loft}=await import('threedog');
const width=480,height=270, dir='out/m3';
mkdirSync(dir,{recursive:true});
const e=createEngine({width,height,headless:true,picture:false,quality:{preset:'high',upscaler:'off',rt:false,log:false}});
const {gfx,scene,camera}=e, sun=new T.DirectionalLight(0xffd094,2);
sun.position.set(-4,6,-3);sun.castShadow=true;sun.shadow.mapSize.set(1024,1024);
sun.shadow.normalBias=.01;
scene.add(sun,new T.AmbientLight(0xffbbbb,.34));
scene.background=new T.Color(0x489cbd);
camera.position.set(0,3,6);camera.lookAt(0,.4,0);
const mat=new T.MeshLambertMaterial({color:0xf1c566});
const ground=gfx.mesh(new T.PlaneGeometry(40,40),mat);ground.rotation.x=-Math.PI/2;ground.castShadow=false;scene.add(ground);
const prop=gfx.mesh(loft([{y:0,width:1.1,height:.85},{y:.92,points:a=>[.7*Math.cos(a),.65*Math.sin(a)]},{y:1.5,width:.55,height:.5}],{axis:'y'}),new T.MeshBasicMaterial({color:0xad485d}));
scene.add(prop);
const fabric=new T.MeshBasicNodeMaterial({color:0x136057,side:T.DoubleSide});
gfx.applyEffects(fabric,{wind:.42,clouds:false});
const flap=(x,weight)=>{
  const data={positions:[-.32,.5,0,.32,.5,0,.32,1.55,0,-.32,1.55,0],indices:[0,1,2,0,2,3]};
  if(weight)data.attributes={windWeight:new T.Float32BufferAttribute(weight,1)};
  const mesh=gfx.mesh(data,fabric);mesh.position.x=x;scene.add(mesh);return mesh;
};
const pin=flap(-2,[0,0,0,0]),moving=flap(-1,[0,0,1,1]),plain=flap(1.7);
const u=gfx.uniforms;u.uWind.value=0;u.uWindDir.value.set(1,0);
async function grab(name){
  await runFrames(e,4);
  const b=Buffer.from(e.renderer.readPixels());
  await sharp(b,{raw:{width,height,channels:4}}).png().toFile(dir+'/'+name+'.png');return b;
}
const delta=(a,b,x0=0,x1=width,y0=0,y1=height)=>{
  let count=0;
  for(let y=y0;y<y1;y++)for(let x=x0;x<x1;x++){
    const i=(y*width+x)*4;if(Math.abs(a[i]-b[i])>3)count++;
  }
  return count;
};
try{
  await e.start();
  const lit=await grab('lit');
  const look=gfx.terms.overrideDiffuseResponse({shadow:0x6676b1,light:sun},{mesh:ground});
  const base=await grab('shadow');
  const px=[...base.subarray(4*(225*width+30),4*(225*width+30)+3)];
  console.log('palette',px);
  assert.ok(px.every((v,i)=>Math.abs(v-[241,197,102][i])<2));
  sun.intensity=0;
  const off=await grab('shadowOff');
  assert.ok(delta(off,base)>50);
  sun.intensity=2;
  u.uWind.value=2;
  const sway=await grab('sway');
  // Three panels share one material. First pinned, second hinged, third uses height.
  assert.equal(delta(base,sway,120,175,80,140),0);
  assert.ok(delta(base,sway,180,210,85,108)>25);
  assert.ok(delta(base,sway,290,405,85,121)>200);
  assert.ok(delta(base,sway,300,445,145,180)>100);
  assert.equal(delta(base,sway,142,194,150,175),0);
  u.uWindDir.value.set(0,0);
  const calm=await grab('calm');
  assert.equal(delta(base,calm),0);
  moving.visible=plain.visible=pin.visible=false;
  const obj=await grab('prop');
  prop.visible=false;
  const blank=await grab('blank');
  prop.visible=true;
  moving.visible=plain.visible=pin.visible=true;
  look.remove();
  assert.equal(ground.material,mat);
  assert.equal(delta(lit,await grab('restore')),0);
  const projected=delta(off,base), wind=delta(base,sway), cast=delta(obj,blank);
  console.log({projected,wind,cast});
  assert.ok(wind>100 && cast>100);
}finally{await e.dispose()}
