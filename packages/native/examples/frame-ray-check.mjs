// Exercise mode selection through the public engine options.
import '../src/register.js';
import assert from 'node:assert/strict';
const {createEngine,runFrames,THREE:T}=await import('../src/index.js');
const {native}=await import('../src/addon.js');
const kind=process.argv[2]??'pathtrace';
const aa=kind==='dlaa';
const scale=['fsr3','dlss','rr'].includes(kind);
const method=aa?'auto':kind==='rr'?'dlss':scale?kind:'off';
const quality={preset:'high',ddgi:aa || kind==='hybrid',rt:kind==='pathtrace'?kind:kind==='rr' || kind==='hybrid',upscaler:method};
const e=createEngine({headless:true,width:scale || aa?960:160,height:scale || aa?540:96,quality,lights:false,threads:0,autoExposure:false,urlState:false});
const r=e.renderer;
r.render=r.compute=r.compileAsync=()=>assert.fail('submitted through JS');
const g=new T.BoxGeometry(2,2,1);
g.setAttribute('uv1',g.attributes.uv.clone());
const tex=new T.DataTexture(new Uint8Array([150,140,150,255]),1,1);
tex.channel=1;
tex.needsUpdate=true;
if(aa) {
  e.gfx.post.antialias='taa';
  const pos=g.attributes.position;
  g.morphAttributes.position=[pos.clone()];
  for(let i=0;i<pos.count;i++) g.morphAttributes.position[0].setY(i,1.2*pos.getY(i));
}
const obj=new T.Mesh(g,new T.MeshStandardMaterial({aoMap:tex,lightMap:tex,roughness:.2}));
if(kind==='hybrid') {
  obj.userData.raytrace='alpha';
  obj.material.alphaTest=.5;
  obj.material.alphaMap=tex;
}
obj.position.z=-4;
obj.castShadow=obj.receiveShadow=true;
e.camera.position.set(0,0,0);
e.camera.lookAt(0,0,-4);
const light=new T.SpotLight(0xffffff,20);
light.position.set(1,2,0);
light.target=obj;
light.castShadow=true;
e.scene.add(obj,light);
const pane=new T.Mesh(new T.PlaneGeometry(2,2),new T.MeshStandardMaterial({
  transparent:true,opacity:.26,roughness:.1,depthWrite:false,side:T.DoubleSide
}));
if(kind==='pathtrace') {
  pane.position.z=-2;
  e.scene.add(pane);
}
async function draw() {
  await runFrames(e,1);
  const f=r.frame.describe();
  assert.equal(f.memory.aliasViolations,0);
  assert.equal(f.scene.renderWorld.nativeSegments,1);
  return e.quality.describe();
}
try {
  await e.start();
  const supported=aa?r.backend.probeUpscale({dlss:true}).dlaa===true && e.quality.caps.rayHardware:scale?r.backend.probeUpscale({fsr3:kind==='fsr3',dlss:method==='dlss',dlssRR:kind==='rr'})[kind==='rr'?'dlssRR':method]===true:e.quality.caps.rayHardware;
  if(!supported) console.log(kind,'skipped on this device');
  else {
    // Engine.start renders a hidden warm-up frame (core/engine/startup.js).
    const warm=e.quality.describe().path.samples;
    const first=await draw();
    const second=await draw();
    const screen=r.backend._frame;
    const pixels=native.readTexture(screen.color,screen.width,screen.height);
    const center=(Math.floor(screen.height/2)*screen.width+Math.floor(screen.width/2))*4;
    const rgb=Array.from(pixels.slice(center,center+3));
    assert.ok(rgb.some(x=>x>10),JSON.stringify(rgb));
    if(quality.rt) assert.ok(second.path.rtShadow && second.path.rtSpecular);
    if(kind==='hybrid') {
      assert.ok(second.ddgi);
      assert.equal(second.rayDiagnostics.alphaCutouts,1);
      // Opaque blocker between the spot and the receiver, outside the
      // center camera ray. Compare direct light without probe history.
      const block=new T.Mesh(new T.BoxGeometry(.55,.55,.55),new T.MeshStandardMaterial());
      block.position.set(.5,1,-1.75);
      block.castShadow=true;
      e.scene.add(block);
      e.quality.ddgi=false;
      const sample=async rt=>{
        e.quality.rt=rt;
        await draw();
        return native.readTexture(screen.color,screen.width,screen.height)[center+1];
      };
      const shaded=await sample({localShadows:true});
      const open=await sample({sunShadows:true});
      const back=await sample({localShadows:true});
      assert.ok(open>shaded+20 && Math.abs(back-shaded)<=2,JSON.stringify({shaded,open,back}));
      console.log('spot shadow green channel',shaded,open,back);
      assert.equal(r.frame.describe().scene.renderWorld.rayScans,0);
      e.scene.remove(block);
      e.quality.ddgi=true;
      e.quality.rt=true;
    }
    if(aa) {
      assert.equal(second.path.antialias,'dlaa');
      assert.equal(second.levers.renderScale,1);
      assert.equal(e.gfx.post.antialias,'taa');
      assert.ok(second.ddgi);
      obj.morphTargetInfluences[0]=.9;
      await draw();
      const state=r.frame.describe().scene.renderWorld;
      assert.equal(state.deformations,1);
      assert.equal(state.rasterReads,0);
      assert.equal(state.rayUpdates,1);
      e.gfx.post.antialias='fxaa';
      assert.equal((await draw()).path.antialias,'fxaa');
    } else if(scale) {
      assert.equal(second.levers.upscaleMode,kind==='rr'?'dlss-rr':method);
      assert.ok(second.levers.renderScale<1);
      const post=kind==='rr'?e.gfx.post.add({
        name:'rr-guides',slot:'hdr',needsBuffers:['normal','diffuse'],
        node(color,{buffer}) {
          return color.mul(buffer('normal').z.abs().add(buffer('diffuse').r).mul(.1).add(.8));
        }
      }):null;
      if(post) {
        assert.equal((await draw()).levers.upscaleMode,'dlss-rr');
        const screen=e.quality.picture.targets;
        assert.equal(screen.extras.length,2);
        assert.notEqual(screen.guides.viewNormal,screen.normalRoughness);
        assert.notEqual(screen.guides.diffuse,screen.albedo);
      }
      e.mod.get('render.upscaler').setBase('off');
      assert.equal((await draw()).levers.upscaleMode,null);
      e.mod.get('render.upscaler').setBase(method);
      assert.equal((await draw()).levers.upscaleMode,second.levers.upscaleMode);
      if(post) {
        post.remove();
        await draw();
        assert.equal(e.quality.picture.targets.extras.length,0);
      }
    } else if(kind==='pathtrace') {
      assert.equal(warm,1);
      assert.equal(first.path.samples,2);
      assert.equal(second.path.samples,3);
      e.camera.position.x+=.05;
      assert.equal((await draw()).path.samples,1);
      assert.equal(r.frame.describe().scene.renderWorld.pathReprojection,1);
      // Uniform surface behind a clear pane. A moving camera must still
      // transmit the diffuse color, without random bright/dark switches.
      const samples=[];
      for(let i=0;i<9;i++) {
        e.camera.position.x+=.001;
        await draw();
        const data=native.readTexture(screen.color,screen.width,screen.height);
        samples.push(data[center+1]);
      }
      const spread=Math.max(...samples)-Math.min(...samples);
      console.log('moving glass green channel',samples,'spread',spread);
      assert.ok(spread<=8 && Math.min(...samples)>10);
      obj.material.color.set(0x80c080);
      assert.equal((await draw()).path.samples,1);
      assert.equal(r.frame.describe().scene.renderWorld.pathReprojection,0);
      const transmitted=native.readTexture(screen.color,screen.width,screen.height);
      assert.ok(transmitted[center+1]>transmitted[center]+5,'opaque color remains visible through pane');
      e.camera.position.x+=3;
      await draw();
      assert.equal(r.frame.describe().scene.renderWorld.pathReprojection,0);
      e.camera.position.x=0;
    }
    if(quality.rt) {
      e.mod.get('render.rayTracing').setBase(false);
      assert.equal((await draw()).path.rtShadow,false);
      e.mod.get('render.rayTracing').setBase(true);
      assert.equal((await draw()).path.rtShadow,true);
    }
    console.log(kind,'native mode, history, toggle and color passed',rgb);
  }
} finally {
  await e.dispose();
  assert.equal(e._disposeErrors.length,0);
  const receipt=native.gpuValidationReceipt(false);
  console.log('validation',receipt.observed,receipt.counts,receipt.liveHandles,receipt.outstanding.total,receipt.unreleasedAtShutdown.total);
  assert.equal(receipt.counts.error+receipt.counts.corruption,0);
  assert.equal(receipt.liveHandles+receipt.outstanding.total+receipt.unreleasedAtShutdown.total,0);
}
