// Exercise the host renderer with the same Three inputs, with and without
// spatial work. Pixel comparisons cover the complete resolved image.
import '../src/register.js';
import assert from 'node:assert/strict';
import { optimizationPolicy } from '../src/scene/optimizationPolicy.js';
const { createEngine,runFrames,THREE:T,TSL }=await import('../src/index.js');
const { native }=await import('../src/addon.js');
const e=createEngine({headless:true,width:240,height:160,threads:0,urlState:false,lights:false,
  autoExposure:false,ao:false,antialias:false,quality:{preset:'medium',rt:false,ddgi:false,upscaler:'off'}});
const {renderer:r,scene,camera}=e;
r.render=r.compute=r.compileAsync=()=>assert.fail('Unexpected JS rendering');
camera.position.set(0,0,0);
camera.lookAt(0,0,-4);
const wall=new T.InstancedMesh(new T.PlaneGeometry(5,4),new T.MeshStandardMaterial(),1);
const items=new T.InstancedMesh(new T.BoxGeometry(.16,.16,.16),new T.MeshBasicMaterial({color:0xff2211}),32);
const move=(o,i,x,z)=>{
  o.setMatrixAt(i,new T.Matrix4().makeTranslation(x,0,z));
  o.instanceMatrix.needsUpdate=true;
};
move(wall,0,0,-4);
for(let i=0;i<32;i++) move(items,i,(i-16)*.02,-6);
scene.add(wall,items);
const lamps=Array.from({length:33},(_,i)=>{
  const lamp=i===0?new T.SpotLight(0xffccaa,6,4):new T.PointLight(0xffffff,1,i===1?0:1.5);
  lamp.position.set(i===0?0:i===31?-1:i===32?1:2*i-3,0,-3);
  if(lamp.isSpotLight) {
    lamp.target.position.set(0,0,-4);
    scene.add(lamp.target);
  }
  lamp.visible=i<32;
  scene.add(lamp);
  return lamp;
});
async function render(mode) {
  r._nativeDrawing.policy=optimizationPolicy(mode);
  await runFrames(e,1);
  const state=r.frame.describe(), w=state.scene.renderWorld;
  assert.equal(w.owner,'native');
  assert.equal(state.memory.aliasViolations,0);
  assert.equal(state.scene.unreadyDraws,0);
  assert.equal(state.scene.optimizations.frame.localLighting.rejected,w.lightSkipped);
  const f=r.backend._frame;
  return {w,p:Uint8Array.from(native.readTexture(f.color,f.width,f.height))};
}
async function compare() {
  const a=await render('no-views'),b=await render('off');
  assert.equal(b.w.gridPasses+b.w.lightTiles+b.w.mirrorRejected,0);
  assert.equal(a.p.length,b.p.length);
  const pixel=a.p.findIndex((v,i)=>v!==b.p[i]);
  assert.equal(pixel,-1,'Spatial selection changed output at byte '+pixel);
  return a;
}
try {
  await e.start();
  const a=await compare();
  assert.ok(a.w.gridSources>0 && a.w.coveredInstances===32);
  assert.ok(a.w.lightSkipped>0 && a.w.lightTiles===40);
  lamps[31].position.x=14;
  const b=await compare();
  assert.ok(b.p.some((v,i)=>v!==a.p[i]),'moving a finite light must change illumination');
  // Updating a shared stream must retire stale coverage without republishing.
  const vertices=wall.geometry.attributes.position, original=vertices.array.slice();
  for(let i=0;i<vertices.count;i++) vertices.setX(i,vertices.getX(i)+6);
  vertices.needsUpdate=true;
  const edited=await compare();
  assert.equal(edited.w.rasterReads,0);
  assert.equal(edited.w.geometryWrites,1);
  assert.equal(edited.w.coveredInstances,0);
  vertices.array.set(original);
  vertices.needsUpdate=true;
  const restored=await compare();
  assert.equal(restored.w.rasterReads,0);
  assert.equal(restored.w.coveredInstances,32);
  move(wall,0,7,-4);
  const c=await compare();
  assert.equal(c.w.coveredInstances,0);
  assert.ok(c.p.some((v,i)=>v!==b.p[i]));
  move(wall,0,0,-4);
  lamps[32].visible=true;
  const full=await compare();
  assert.equal(full.w.fullLightViews,1);
  assert.equal(full.w.lightTiles,0);
  assert.equal(full.w.coveredInstances,32);
  lamps[32].visible=false;
  const mirror=TSL.reflector({resolutionScale:.5,bounces:false});
  const glass=new T.MeshBasicNodeMaterial();
  glass.colorNode=mirror;
  const receiver=new T.Mesh(new T.PlaneGeometry(3,9),glass);
  for(const o of [mirror.target,receiver]) {
    o.position.set(0,-.65,-3);
    o.rotation.x=-Math.PI/2;
    scene.add(o);
  }
  const below=new T.Mesh(items.geometry,items.material);
  below.position.set(0,-1,-3);
  scene.add(below);
  const d=await compare();
  assert.ok(d.w.mirrorPixels>0 && d.w.mirrorPixels<d.w.mirrorTargetPixels);
  assert.ok(d.w.mirrorRejected>0);
  assert.equal(d.w.gridPasses,2);
  assert.equal(d.w.lightTiles,80);
  console.log('spatial parity',a.w.coveredInstances,a.w.lightSkipped,d.w.mirrorRejected,d.w.mirrorPixels,d.w.mirrorTargetPixels);
} finally {
  await e.dispose();
  const receipt=native.gpuValidationReceipt(false);
  console.log('validation',receipt.observed,receipt.counts,receipt.liveHandles,receipt.outstanding.total,receipt.unreleasedAtShutdown.total);
  assert.equal(receipt.counts.error+receipt.counts.corruption,0);
  assert.equal(receipt.liveHandles+receipt.outstanding.total+receipt.unreleasedAtShutdown.total,0);
}
