// Same pixel across numeric RPC, PNG view, real framebuffer and two independent MRT layouts.
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { spawnSync } from 'node:child_process';
if (process.env.THREEDOG_NATIVE_ALIAS !== 'off') {
  // The addon reads this setting once in native code. Supply it at process startup.
  const p = spawnSync(process.execPath,[process.argv[1]], {env:{...process.env,THREEDOG_NATIVE_ALIAS:'off'},stdio:'inherit'});
  process.exit(p.status ?? 1);
}
const { createEngine, runFrames, THREE: T } = await import('threedog-native/core');
const { createControlRegistry } = await import('../src/control/index.js');
const { registerCaptureMethods } = await import('../src/control/captureMethods.js');
const options = {lights:true,gameplay:true,headless:true,width:96,height:64,renderProfile:{exposure:'fixed'},quality:{preset:'low',rt:false,upscaler:'off',ddgi:false,log:false}};
for (const custom of [false,true]) {
  const e = createEngine({...options,...(custom && {draw:(s,c)=>e.renderer.render(s,c)})});
  const r = createControlRegistry(e);
  registerCaptureMethods(r,e,{});
  const get = async (x=48,y=32,withUI=false) => (await r.invoke('capture.pixel',{x,y,withUI})).value;
  const mat = new T.MeshStandardMaterial({color:0xcc5533,roughness:.6,metalness:.2});
  const geom = new T.BoxGeometry();
  try {
    await assert.rejects(get(),err=>err.kind==='state');
    e.camera.position.set(0,0,4); e.camera.lookAt(0,0,0);
    const front = new T.Mesh(geom,mat), behind = new T.Mesh(geom,mat);
    front.name='plain'; e.scene.add(front);
    behind.position.z=-2; e.add(behind,{id:'back'});
    const hidden = new T.Group(), skip = new T.Mesh(geom,mat);
    hidden.visible = false; hidden.position.z=1; hidden.add(skip); e.scene.add(hidden);
    const wrong = new T.Mesh(geom,mat); wrong.position.z=2; wrong.layers.set(15); e.scene.add(wrong);
    await e.start(); await runFrames(e,3);
    await assert.rejects(get(96,0),err=>err.kind==='arg.range');
    await assert.rejects(get(0.4,0));
    const count = e.renderCount;
    const empty = await get(0,0);
    assert.deepEqual(empty.candidates,[]);
    const plain = await get(48,32,true);
    assert.equal(plain.frame,count);
    assert.equal(plain.simTick,e.time.tick);
    assert.deepEqual(plain.composite,plain.rgba);
    assert.equal(e.renderCount,count);
    const full = e.renderer.readPixels();
    for (const {x,y,rgba} of [plain,empty,await get(45,29)]) {
      const i = (96*y+x)*4;
      assert.deepEqual(rgba,[...full.subarray(i,i+4)]);
    }
    if (custom) {
      assert.deepEqual(plain.scene,{}); assert.deepEqual(plain.candidates,[]);
      assert.equal(plain.current.owner,'game'); continue;
    }
    assert.equal(plain.alias,'off');
    assert(plain.scene.ao?.value[0]>=0 && plain.scene.ao.value[0]<=1,JSON.stringify(plain.missing));
    assert.equal(plain.candidates.length,2);
    assert.equal(plain.candidates[0].name,'plain');
    assert.equal(plain.candidates[0].nameKey,'name:plain');
    assert.equal(plain.candidates[1].thing.key,'thing:back');
    assert(plain.missing.view_normal && plain.missing.metallic);
    assert.equal(empty.scene.depth.value[0],0);
    const prior = e.quality.describe().postBuffers;
    const needsBuffers = ['normal','diffuse','velocity','metalRough'];
    const hook = e.gfx.post.add({name:'inspectPacked',slot:'hdr',needsBuffers,
      node:(input,{buffer})=>{for(const name of needsBuffers)buffer(name); return input;}});
    await runFrames(e,3);
    const p = await get();
    assert.deepEqual(p.rgba,plain.rgba);
    assert.equal(p.scene.metallic.texture,'velocity');
    assert(Math.abs(p.scene.metallic.value[0]-.2)<.01);
    assert(Math.abs(p.scene.roughness.value[0]-.6)<.01);
    assert(p.scene.view_normal.value[2]>.99);
    assert.deepEqual(p.scene.motion_vectors.value,[0,0]);
    for (const channel of ['roughness','metallic','view_normal','diffuse','linear_hdr','depth','ao']) {
      const {value} = await r.invoke('capture.frame',{base64:true,channel});
      const bytes = await sharp(Buffer.from(value.base64,'base64')).raw().toBuffer();
      const v = p.scene[channel].value[0];
      const t = channel==='linear_hdr' ? v/(1+v) : channel==='view_normal' ? v*.5+.5 : v;
      const {at:[x,y],size:[width,height]} = p.scene[channel];
      assert.deepEqual([x,y],[Math.floor(48.5*width/96),Math.floor(32.5*height/64)]);
      assert.equal(bytes.length,width*height*4);
      assert.equal(bytes[(y*width+x)*4],Math.round(255*t), channel);
    }
    hook.remove();
    await runFrames(e,2);
    assert.deepEqual(e.quality.describe().postBuffers,prior);
    assert((await get()).missing.roughness);
    // A controlled intervention. This is a measured response to the sun change, not a decomposition of the original pixel.
    const sun = e.gfx.lights.sun, initial = sun.intensity;
    sun.intensity = 0;
    await runFrames(e,3);
    const dark = await get();
    assert(dark.rgba[0] < plain.rgba[0]);
    assert.deepEqual(dark.scene.depth.value,plain.scene.depth.value);
    sun.intensity = initial;
    await runFrames(e,3);
    const restored = await get();
    assert.deepEqual(restored.rgba,plain.rgba);
    console.log('sun on/off/on, AO',plain.rgba,dark.rgba,restored.rgba,p.scene.ao.value);
    console.log('PASS packed scene channels, candidates, current frame, release',p.rgba);
  } finally {await e.dispose(); mat.dispose(); geom.dispose();}
}
console.log('PASS game-owned output');
