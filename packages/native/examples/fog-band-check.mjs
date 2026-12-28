import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { fog } = await import('@threedog/kits');
const warp = process.argv.includes('--warp');
const e = createEngine({headless:true,warp,width:128,height:96,renderProfile:{lighting:'default',toneMapping:'none',exposure:'fixed',ao:false},
  quality:{preset:'high',rt:false,upscaler:'off',log:false}});
const card = new T.Mesh(new T.PlaneGeometry(60,60),new T.MeshBasicMaterial({color:0xffffff}));
card.position.z=-20;
e.camera.position.set(0,0,0); e.camera.lookAt(0,0,-1);
e.scene.add(card);
try {
  assert.throws(()=>fog({bandCenter:2}),/bandWidth/);
  e.use(fog({bandWidth:6,bandCenter:-30,density:.32,albedo:0,falloff:0,distance:40}));
  await e.start();
  const air=e.gfx.fog;
  const sample=async (bandCenter,bandAngle=0)=>{
    air.set({bandCenter,bandAngle});
    await runFrames(e,5);
    return e.renderer.readPixels()[4*(48*128+64)];
  };
  const clear=await sample(-30), within=await sample(0), through=await sample(-10),
    past=await sample(10), beside=await sample(10,Math.PI/2), along=await sample(0,Math.PI/2);
  air.set({density:0});
  const reset=await sample(-10);
  console.log({volumetric:air.volumetric,clear,within,through,past,beside,along,reset});
  assert.equal(air.volumetric,!warp,air._why().join());
  assert.ok(clear>245 && within<clear-20 && through<within-20 && along<through-20);
  assert.ok(Math.min(past,beside,reset)>245);
} finally {await e.dispose();card.geometry.dispose();card.material.dispose()}
