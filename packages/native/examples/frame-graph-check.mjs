// Managed C++ owner, with no Three draw/compute escape hatch.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine,runFrames,THREE:T,TSL:t }=await import('../src/index.js');
const { native }=await import('../src/addon.js');
const { verifyMaterialCandidate }=await import('../src/hotMaterialVerify.js');
const game=createEngine({
  headless:true,width:128,height:96,lights:false,threads:0,urlState:false,autoExposure:false,antialias:false,
  quality:{preset:'medium',upscaler:'off',ddgi:false,sceneColor:(c,{uv})=>c.mul(uv.y.mul(.2).add(.8))}
});
const r=game.renderer;
r.render=r.compute=r.compileAsync=()=>assert.fail('Unexpected JavaScript rendering');
const g=new T.PlaneGeometry(2,2);
g.setAttribute('weight',new T.Float32BufferAttribute([1,1,1,1],1));
const map=new T.DataTexture(new Uint8Array([255,0,0,255]),1,1);
map.needsUpdate=true;
const m=new T.MeshBasicNodeMaterial();
const shift=t.uniform(0),alpha=t.uniform(1);
m.positionNode=t.positionLocal.add(t.vec3(t.attribute('weight','float').mul(shift),0,0));
const sample=t.texture(map);
m.colorNode=sample.mul(t.varying(t.uv().x.add(.5)));
m.alphaTest=.5;
m.opacityNode=alpha;
const mesh=new T.Mesh(g,m);
mesh.position.z=-3;
mesh.castShadow=true;
const sun=new T.DirectionalLight(0xffffff,2);
sun.castShadow=true;
sun.shadow.mapSize.set(128,128);
game.scene.add(mesh,sun);
game.camera.position.set(0,0,0);
game.camera.lookAt(0,0,-3);
async function draw(stable=false) {
  await runFrames(game,1);
  const work=r.frame.describe().scene.renderWorld;
  if(stable) assert.equal(work.rasterReads,0,'incremental edit republished the world');
  const f=r.backend._frame;
  const bytes=native.readTexture(f.color,f.width,f.height);
  const i=(Math.floor(f.height/2)*f.width+Math.floor(f.width/2))*4;
  const pixel=Array.from(bytes.slice(i,i+3));
  console.log('pixel',pixel);
  return pixel;
}
const red=p=>assert.ok(p[0]>p[1]+30,JSON.stringify(p));
const green=p=>assert.ok(p[1]>p[0]+30,JSON.stringify(p));
try {
  await game.start();
  g.setAttribute('uv1',new T.Float32BufferAttribute([1,0,1,0,1,0,1,0],2));
  const uvMaterial=new T.MeshBasicNodeMaterial();
  uvMaterial.colorNode=t.vec3(t.uv(1).x,t.uv(1).x.oneMinus(),0);
  uvMaterial.positionNode=t.positionLocal.add(t.vec3(t.uv(1).x.oneMinus().mul(8),0,0));
  mesh.material=uvMaterial;
  red(await draw());
  mesh.material=m;
  uvMaterial.dispose();
  const first=await draw();
  red(first);
  shift.value=4;
  const clear=await draw(true);
  assert.notDeepEqual(clear,first);
  shift.value=0;
  alpha.value=.1;
  assert.deepEqual(await draw(true),clear);
  alpha.value=1;
  red(await draw(true));
  map.image.data.set([0,255,0,255]);
  map.needsUpdate=true;
  green(await draw(true));
  const replacement=new T.DataTexture(new Uint8Array([255,0,0,255]),1,1);
  replacement.needsUpdate=true;
  sample.value=replacement;
  red(await draw(true));
  sample.value=map;
  green(await draw(true));
  replacement.dispose();
  const pbr=new T.MeshStandardNodeMaterial();
  pbr.emissiveNode=t.vec3(1,0,0);
  pbr.metalnessNode=t.float(.7);
  pbr.roughnessNode=t.uv().y;
  pbr.normalNode=t.vec3(0,0,1);
  pbr.colorNode=t.vec3(0);
  mesh.material=pbr;
  red(await draw());
  const candidate=pbr.clone();
  candidate.depthNode=t.float(.1);
  assert.equal((await verifyMaterialCandidate(game,candidate,[{object:mesh,next:candidate}],3)).ok,false);
  candidate.dispose();
  mesh.material=m;
  const fx=game.gfx.post.add({
    name:'graph-sample',slot:'hdr',needsBuffers:['normal','velocity','metalRough','diffuse'],
    node(color,{buffer,display,scenePass}) {
      const at=t.screenUV;
      const source=display.texture(color);
      const copy=display.texture(source.sample(at).mul(.95));
      const old=scenePass.getPreviousTextureNode();
      const z=scenePass.getLinearDepthNode();
      const normal=buffer('normal'), mv=buffer('velocity'), mr=buffer('metalRough'), base=buffer('diffuse');
      return t.vec4(copy.sample(at).grb.mul(.7).add(old.grb.mul(.2)).add(base.grb.mul(.05)),
        z.add(normal.z).add(mv.x).add(mr.y).add(1));
    }
  });
  red(await draw());
  red(await draw(true));
  fx.remove();
  const normalOnly=game.gfx.post.add({
    name:'single-guide',slot:'hdr',needsBuffers:['normal'],
    node(color,{buffer}) { return color.mul(buffer('normal').z.abs().mul(.1).add(.9)); }
  });
  green(await draw());
  const targets=game.quality.picture.targets;
  assert.ok(targets.normalRoughness && !targets.velocity && !targets.albedo && !targets.specularAlbedo);
  normalOnly.remove();
  green(await draw());
  assert.ok(!game.quality.picture.targets.normalRoughness);
  mesh.material=new T.MeshBasicNodeMaterial();
  mesh.material.fragmentNode=t.vec4(1,0,0,1);
  red(await draw());
  mesh.material.dispose();
  pbr.dispose();
  console.log('resident surface, motion, texture, post attachments, history, RTT and retirement passed');
} finally {
  await game.dispose();
  const receipt=native.gpuValidationReceipt(false);
  console.log('validation',receipt.observed,receipt.counts,receipt.liveHandles,receipt.outstanding.total,receipt.unreleasedAtShutdown.total);
  assert.equal(receipt.counts.error+receipt.counts.corruption,0);
  assert.equal(receipt.liveHandles+receipt.outstanding.total+receipt.unreleasedAtShutdown.total,0);
}
