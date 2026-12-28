// Opaque smooth ramps must not look like creases. Compare against the unfiltered image.
import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { outline } = await import('@threedog/post-effects');

for (const ortho of [false,true]) {
  const camera = ortho ? new T.OrthographicCamera(-3,3,2,-2,.1,80) : new T.PerspectiveCamera(64,1.5,.1,80);
  const e = createEngine({ headless:true, width:300,height:200, camera, renderProfile:'unlit-flat',
    antialias:false, quality:{rt:false,upscaler:'off',log:false,...(ortho && {ddgi:true})} });
  const mesh = new T.Mesh(new T.PlaneGeometry(7,2),new T.MeshBasicMaterial({color:0xffffff,side:T.DoubleSide}));
  mesh.position.z=-4;
  mesh.rotation.y=1.31;
  e.scene.background=new T.Color(0xaaaaaa);
  e.scene.add(mesh);
  try {
    const edge=e.gfx.post.add(outline({color:0,strength:1,fadeWithDistance:false}));
    await e.start();
    const frame=async()=>{await runFrames(e,3);return Uint8Array.from(e.renderer.readPixels())};
    for(const offset of [0,.017,.041,.06]){
    mesh.position.x=offset;
    edge.enabled=true;
    const ink=await frame();
    edge.enabled=false;
    const raw=await frame();
    let interior=0,marked=0,rim=0,outside=0;
    for(let i=301;i<59999-300;i++){
      const face=raw[4*i]===255;
      const inside=face && [1,-1,300,-300].every(j=>raw[4*(i+j)]===255);
      if(inside)interior++;
      if(raw[4*i]-ink[4*i]>12){
        if(inside)marked++;else if(face)rim++;else outside++;
      }
    }
    console.log({ortho,marked,interior,rim,outside,ddgi:e.quality.ddgiOn});
    assert.ok(interior>500 && rim>40 && marked===0 && outside===0);
    }
    edge.enabled=false;
    const background=await frame();
    edge.enabled=true;
    let previous=-1;
    for(const thickness of [0,.25,.5,.75,1,1.25,1.5,1.75,2]){
      edge.set({thickness});
      const pixels=await frame();
      const area=background.reduce((s,x,i)=>i%4?s:s+Math.max(0,x-pixels[i]),0);
      assert.ok(area>previous && (thickness!==0 || area===0));
      previous=area;
    }
    assert.equal(e.quality.ddgiOn,ortho && !!e.quality.caps.rayHardware);
  } finally {await e.dispose();mesh.geometry.dispose();mesh.material.dispose()}
}
