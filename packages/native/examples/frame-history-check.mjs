import '../src/register.js';
import assert from 'node:assert/strict';
const {createEngine,runFrames,THREE:T,TSL:t}=await import('../src/index.js');
const {native}=await import('../src/addon.js');
const engine=createEngine({headless:true,width:96,height:64,lights:false,threads:0,urlState:false,
  autoExposure:false,antialias:false,quality:{preset:'medium',upscaler:'off',ddgi:false}});
const r=engine.renderer;
const source=new T.StorageBufferAttribute(new Float32Array([1,0,0,1]),4);
const m=new T.MeshBasicNodeMaterial();
m.colorNode=t.storage(source,'vec4').toReadOnly().element(0);
const mesh=new T.Mesh(new T.PlaneGeometry(2,2),m);
engine.camera.position.set(0,0,3);
engine.camera.lookAt(0,0,0);
engine.scene.add(mesh);
const history=engine.gfx.post.add({name:'previous',slot:'hdr',node:(c,{scenePass})=>scenePass.getPreviousTextureNode()});
async function frame(red) {
  await runFrames(engine,1);
  const f=r.backend._frame;
  const pixels=native.readTexture(f.color,f.width,f.height);
  const i=(f.width*(f.height>>1)+(f.width>>1))*4;
  const delta=pixels[i]-pixels[i+1];
  assert.ok(red?delta>30:delta< -30,JSON.stringify([...pixels.slice(i,i+3)]));
}
try {
  await engine.start();
  await frame(true);
  const builds=engine.quality.describe().pipeline.builds;
  source.array.set([0,1,0,1]);
  source.needsUpdate=true;
  engine.scene.add(new T.Group());
  await frame(true);
  assert.equal(engine.quality.describe().pipeline.builds,builds);
  await frame(false);
  history.remove();
  await frame(false);
  source.array.set([1,0,0,1]);
  source.needsUpdate=true;
  await frame(true);
  assert.equal(r.frame.describe().scene.renderWorld.rasterReads,0);
  console.log('resident storage read and history across scene edits passed');
} finally {
  source.dispose();
  await engine.dispose();
  const v=native.gpuValidationReceipt(false);
  console.log('validation',v.observed,v.counts,v.liveHandles,v.outstanding.total,v.unreleasedAtShutdown.total);
  assert.equal(v.counts.error+v.counts.corruption+v.liveHandles+v.outstanding.total+v.unreleasedAtShutdown.total,0);
}
