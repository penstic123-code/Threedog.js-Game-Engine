// Native palette, authored buffers and quality ownership, with actual raster samples.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import sharp from 'sharp';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const dir='out/m3';mkdirSync(dir,{recursive:true});
const variant=process.argv[2] || 'palette', width=variant==='wide'?640:320,height=180;
const sample=variant==='shift'||variant==='wide';
const e=createEngine({headless:true,width,height,picture:false,
  ...(variant==='hard'?{antialias:false}:{}),
  quality:{rt:false,upscaler:'off',log:false,preset:'high',...(sample?{
    sceneColor:(color,c)=>{
      assert.ok(c.uv && c.pixelSize && c.sample && c.projectWorld);
      return c.sampleOffset(12,0);
    }}:{})}});
const {scene,camera,gfx}=e;
const rgb=[203,85,147], blue=[32,96,160];
function polygon(x,color){
  const positions=new Float32Array([-1,-1,0,1,-1,0,1,1,0,-1,1,0]), indices=new Uint16Array([0,1,2,2,3,0]);
  const m=new T.MeshBasicMaterial({vertexColors:true});
  const mask=new T.Float32BufferAttribute([0,0,1,1],1);
  const raw={positions,indices,colors:Uint8Array.from([...color,...color,...color,...color]),attributes:{windWeight:mask}};
  const a=gfx.mesh(raw,m);
  assert.equal(a.material,m);assert.equal(a.geometry.attributes.position.array,positions);
  assert.equal(a.geometry.attributes.windWeight,mask);
  assert.equal(a.geometry.attributes.normal,undefined);
  assert.throws(()=>gfx.mesh({...raw,attributes:{position:mask}},m),/reserved/);
  assert.throws(()=>gfx.mesh({...raw,colors:new Uint8Array(9)},m),/channels/);
  const g=new T.PlaneGeometry().deleteAttribute('normal');
  const b=gfx.mesh(g,m);
  const rgba=gfx.mesh({...raw,colors:new Uint8ClampedArray(Array(4).fill([...color,94]).flat())},m);
  assert.ok(Math.abs(rgba.geometry.attributes.color.getW(0)-94/255)<1e-6);
  rgba.geometry.dispose();
  assert.equal(b.geometry,g);assert.equal(g.attributes.normal,undefined);
  a.position.x=x;scene.add(a);
}
polygon(-1,rgb);polygon(1,blue);
camera.position.set(0,0,2);camera.lookAt(0,0,0);
const pixel=(buf,x,y)=>[...buf.subarray(4*(y*width+x),4*(y*width+x)+3)];
try{
  await e.start();await runFrames(e,5);
  const image=Buffer.from(e.renderer.readPixels());
  const aa=e.gfx.post.antialias;
  console.log(variant,{tone:e.renderer.toneMapping,aa,left:pixel(image,width/2-25,90),right:pixel(image,width/2+25,90)});
  await sharp(image,{raw:{width,height,channels:4}}).png().toFile(dir+'/'+variant+'.png');
  assert.equal(e.renderer.toneMapping,T.NoToneMapping);
  assert.equal(aa,variant==='hard'?'off':'fxaa');
  const split=width/2-(sample?12:0);
  for(const [x,expected] of [[split-3,rgb],[split+3,blue]]){
    assert.ok(pixel(image,x,90).every((v,i)=>Math.abs(v-expected[i])<=1),JSON.stringify({x,actual:pixel(image,x,90),expected}));
  }
}finally{await e.dispose()}
