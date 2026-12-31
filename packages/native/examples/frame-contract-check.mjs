// One resident program. A direct write and an Edit must have identical impact.
import '../src/register.js';
import assert from 'node:assert/strict';
import { optimizationPolicy } from '../src/scene/optimizationPolicy.js';
import { drawOnly } from '../../engine/core/scene/drawOnly.js';
const { createEngine, runFrames, THREE:T, TSL, setReflectionView }=await import('../src/index.js');
const { native }=await import('../src/addon.js');
const e=createEngine({headless:true,width:200,height:128,threads:0,urlState:false,lights:false,
  autoExposure:false,ao:false,antialias:false,quality:{ddgi:true,rt:false,preset:'high',upscaler:'off'}});
const {scene,camera,renderer:r}=e;
camera.position.set(0,0,0);
camera.lookAt(0,0,-4);
r.render=r.compute=r.compileAsync=()=>assert.fail('JS draw');
scene.background=new T.Color(0x010101);
const mirror=TSL.reflector({resolutionScale:1,bounces:false});
mirror.target.position.z=-4;
const glass=new T.MeshBasicNodeMaterial();
glass.colorNode=mirror;
const pane=new T.Mesh(new T.PlaneGeometry(4,3),glass);
pane.position.z=-4;
function box(color,z) {
  const mesh=new T.Mesh(new T.BoxGeometry(2,2,.2),new T.MeshBasicMaterial({color}));
  mesh.position.z=z;
  scene.add(mesh);
  return mesh;
}
const red=box(0xff0000,2),green=box(0x00ff00,1);
green.layers.set(1);
const sun=new T.DirectionalLight(0xffffff,3);
sun.position.set(3,8,5);
sun.castShadow=true;
red.castShadow=true;
scene.add(mirror.target,pane,sun);
const failures=[];
const expect=(ok,message)=>{if(!ok)failures.push(message);};
function center() {
  const f=r.backend._frame;
  const i=(Math.floor(f.height/2)*f.width+Math.floor(f.width/2))*4;
  return native.readTexture(f.color,f.width,f.height).slice(i,i+3);
}
async function frame(n=1) {
  await runFrames(e,n);
  const f=r.frame.describe(), w=f.scene.renderWorld;
  assert.equal(f.memory.aliasViolations,0);
  assert.equal(w.owner,'native');
  assert.equal(w.nativeSegments,1);
  return w;
}
try {
  await e.start();
  const stable=await frame(3);
  const a=center();
  expect(a[0]>a[1]+40,'default reflection inherits camera layers');
  expect(stable.reusedCascades===4 && stable.frameShadowDraws===0,'static depth reuse');
  expect(stable.reusedReflections===1 && stable.frameReflectionDraws===0,'unlit reflection reuse');
  const pipe=r._nativeDrawing;
  pipe.policy=optimizationPolicy('off');
  expect(!!pipe.worldFor(scene),'turning off optional work must keep the resident owner');
  const manual=await frame();
  expect(manual.reusedCascades+manual.reusedReflections===0 && manual.frameShadowDraws>0 && manual.frameMirrorViews===1,'manual bypass');
  expect(Math.abs(center()[0]-a[0])<3,'cached and uncached views agree');
  pipe.policy=optimizationPolicy('auto');
  const resumed=await frame(2);
  expect(resumed.reusedCascades===4 && resumed.reusedReflections===1,'automatic reuse resumes');
  camera.position.x+=.002;
  const pan=await frame();
  expect(pan.reusedCascades===4 && pan.frameMirrorViews===1,'covered splits survive a pan while mirror refreshes');
  camera.layers.enable(1);
  await frame();
  const b=center();
  expect(b[1]>b[0]+40,'new camera mask reaches reflected view');
  setReflectionView(mirror,{layers:new T.Layers()});
  await frame();
  const c=center();
  expect(c[0]>c[1]+40,'explicit reflection layers override camera');
  const edit=e.renderWorld.edit(red);
  edit.setVisible(false);
  const hidden=await frame();
  expect(hidden.rasterReads===0 && hidden.slotWrites===1,'setVisible must not republish the scene');
  expect(hidden.reusedCascades===0 && hidden.reusedReflections===0,'removed caster invalidates both');
  red.visible=true;
  red.scale.x=-1;
  const restored=await frame();
  const d=center();
  expect(restored.rasterReads===0 && d[0]>d[1]+40,'negative determinant restores front faces');
  expect(restored.opaqueDepthDraws>0,'opaque caster uses depth-only pipeline');
  red.material.alphaTest=.4;
  red.material.opacity=.2;
  const cutout=await frame();
  expect(cutout.maskedDepthDraws>0 && center()[0]<d[0]-40,'cutout discards in both passes');
  red.material.opacity=1;
  await frame();
  expect(center()[0]>d[0]-20,'opacity invalidates cached depth and color');
  const flat=box(0x0000ff,-2);
  flat.geometry=new T.PlaneGeometry(2,2);
  flat.scale.x=-1;
  await frame();
  expect(center()[2]>center()[0]+40,'flipped front-only triangle');
  flat.material.side=T.BackSide;
  await frame();
  expect(center()[2]>center()[0]+40,'back-only face remains visible in the mirror');
  // Restrict the blue surface to the primary camera before judging winding.
  flat.layers.set(1);
  await frame();
  expect(center()[0]>center()[2]+40,'flipped back-only triangle');
  flat.material.side=T.DoubleSide;
  await frame();
  expect(center()[2]>center()[0]+40,'two sided triangle');
  const previous=flat.geometry.attributes.position;
  const replacement=previous.clone();
  for(let i=0;i<replacement.count;i++)replacement.setX(i,replacement.getX(i)+6);
  flat.geometry.setAttribute('position',replacement);
  e.renderWorld.edit(flat).touch();
  await frame();
  expect(center()[0]>center()[2]+40,'touch refreshes replaced vertex buffer');
  const opaque=box(0xaaaaaa,-6);
  opaque.material=new T.MeshStandardMaterial();
  const decoration=drawOnly(opaque.clone());
  const excluded=opaque.clone();
  excluded.material=opaque.material.clone();
  excluded.material.userData.raytrace=false;
  scene.add(decoration,excluded);
  const lit=await frame(3);
  if(e.quality.caps.rayHardware) {
    expect(lit.frameRayInstances===1,'material and drawOnly exclusions');
    red.position.x+=.01;
    const outside=await frame();
    expect(outside.raysReused===1 && outside.rayScans===0 && outside.rayUpdates===0,'non-ray motion avoids TLAS scan');
    opaque.position.x+=.01;
    const motion=await frame();
    expect(motion.rayScans===0 && motion.rayPatches===1 && motion.rayUpdates===1,'one ray pose reaches TLAS without enumeration');
    opaque.material.color.setHex(0x2288aa);
    const tint=await frame();
    expect(tint.hitUploadBytes===128 && tint.rayUpdates===0 && tint.rayScans===0,'patch only the changed hit material');
    opaque.userData.raytrace=false;
    expect((await frame()).frameRayInstances===0,'first assignment of raytrace flag');
    opaque.userData.raytrace=true;
    expect((await frame()).frameRayInstances===1,'return to rays');
  }
} finally {
  await e.dispose();
  const receipt=native.gpuValidationReceipt(false);
  assert.equal(receipt.counts.error+receipt.counts.corruption,0);
  assert.equal(receipt.liveHandles+receipt.outstanding.total+receipt.unreleasedAtShutdown.total,0);
  console.log('native frame contract',receipt.observed,receipt.counts,failures);
}
assert.deepEqual(failures,[]);
