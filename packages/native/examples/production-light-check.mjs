// Managed lighting and a second camera layer. Project materials, TSL, a changed sky and withdrawal.
import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { createEngine, THREE as T, TSL, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';
const dir=process.argv[2] ?? 'out/R13/light';
await mkdir(dir,{recursive:true});
const e=createEngine({[managedScene]:true,width:640,height:360,headless:true,saveDir:dir,
 renderProfile:{exposure:'fixed',sun:{direction:[-4,6,3]}},
 quality:{preset:'high',rt:false,ddgi:false,upscaler:'off',log:false}});
const {scene,camera,gfx}=e, sun=gfx.lights.sun;
const ground=gfx.mesh(new T.PlaneGeometry(18,10),{color:0xc2d5e3,roughness:.8});
ground.rotation.x=-Math.PI/2;
const geo=new T.SphereGeometry(.72,64,32);
const colors=[0xcc5533,0x086575,0xf6ba54];
const paint=new T.MeshStandardNodeMaterial({metalness:.5,roughness:.25});
paint.colorNode=TSL.mix(TSL.color(0x082754),TSL.color(0x0cc5b2),TSL.uv().y);
const balls=colors.map((color,i)=>{
  const mat=i===1 ? paint : i===2 ? new T.MeshBasicMaterial({color}) : new T.MeshStandardMaterial({color,roughness:.33});
  const m=new T.Mesh(geo,mat);
  m.castShadow=m.receiveShadow=true; m.position.set((i-1)*1.75,.72,0);
  return m;
});
scene.add(ground,...balls);camera.position.set(2,2.3,6.6);camera.lookAt(0,.68,0);
const fill=new T.HemisphereLight(0xc7f0ff,0x557799,1.3), key=new T.DirectionalLight(0xffffee,3.1);
key.name='rim';
key.position.set(5,2,3);
for(const l of [key,fill])l.layers.set(4);
const records=[];
const frame=async name=>{
  await runFrames(e,6);
  const {sun:effective,shadowLights,surfaces,attribution,path}=e.inspectLighting();
  const source=attribution.sun;
  assert.equal(source.requested,'renderProfile.sun');
  assert.equal(source.effective,name==='project-lights'?'project':'engine');
  if(name==='project-lights'){
    assert.match(source.reason,/DirectionalLight.*rim/);
    assert.match(source.fix,/lights:\s*true/);
    assert.match(source.fix,/castShadow/);
    assert.equal(path.sunShadow,'off');
  }else assert.equal(source.fix,null);
  const info={name,sun:sun.parent===scene,environment:!!scene.environment,shadowLights,effective,source,basic:surfaces.basic};
  e.writePng(dir+'/'+name+'.png');
  records.push(info);
  assert.deepEqual(e.faults.describe().last,[]);
  return Uint8Array.from(e.renderer.readPixels());
};
const difference = (a,b)=>a.reduce((n,v,i)=>n+Math.abs(v-b[i]),0)/a.length;
try {
  settleDaylight(e);await e.start();
  const ref=await frame('base'), env=scene.environment;
  scene.add(key,fill);
  const off=await frame('other-layer');
  camera.layers.enable(4);
  const own=await frame('project-lights');
  camera.layers.disable(4);
  const back=await frame('restored');
  const handle=gfx.terms.overrideDiffuseResponse({bands:3},{mesh:balls[0]});
  const artistic=await frame('bands');
  handle.remove();const reset=await frame('reset');
  scene.remove(key,fill);
  const bg=new T.Color(0x283a4a);scene.background=bg;
  await frame('own-background');
  assert.equal(scene.background,bg);assert.equal(scene.backgroundNode,null);
  assert.equal(scene.environment,env);
  const delta={hidden:difference(ref,off),takeover:difference(ref,own),restore:difference(ref,back),art:difference(back,artistic),reset:difference(back,reset)};
  await writeFile(dir+'/result.json',JSON.stringify({records,delta},null,2));
  console.log(JSON.stringify(delta));
  assert.deepEqual(records.map(x=>[x.sun,x.environment]),records.map(x=>x.name==='project-lights'?[false,false]:[true,true]));
  assert.ok(delta.hidden<.5&&delta.takeover>3&&delta.restore<.5&&delta.art>.01&&delta.reset<.5);
  assert.equal(balls[1].material,paint);
  assert.equal(balls[2].material.color.getHex(),colors[2]);
  const point=new T.PointLight();
  scene.add(point);await runFrames(e,1);
  const report=e.inspectLighting();
  assert.equal(report.lights.PointLight,1);
  assert.equal(report.attribution.sun.effective,'engine');
  assert.equal(report.path.sunShadow,'shadow maps');
  scene.remove(point);
} finally {
 await e.dispose();
 for(const o of [ground,...balls]) o.material.dispose();
 ground.geometry.dispose();geo.dispose();
}
