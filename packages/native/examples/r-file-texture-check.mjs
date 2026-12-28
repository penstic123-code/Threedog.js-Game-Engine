import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import sharp from 'sharp';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';

const dir = resolve('out/file-textures');
mkdirSync(dir + '/public', {recursive:true});
const input = Buffer.from([255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,255,128]);
const png = await sharp(input, {raw:{width:2,height:2,channels:4}}).png().toBuffer();
const file = resolve(dir, '站 牌.png');
writeFileSync(file, png);
writeFileSync(dir + '/public/sign.png', png);
const e = createEngine({headless:true,warp:true,argv:[],devRoot:dir,width:128,height:128,
  renderProfile:'unlit-flat', antialias:false, quality:{ddgi:false,upscaler:'off',rt:false}});
const mat = new T.MeshBasicMaterial(), card = new T.Mesh(new T.PlaneGeometry(2,2),mat);
try {
  e.camera = new T.OrthographicCamera(-1,1,1,-1,.1,20);
  e.camera.position.z=2;
  e.scene.add(card);
  const [a,b]=await Promise.all([e.assets.texture(file),e.assets.texture(file)]);
  assert.equal(a,b);
  assert.equal(a.colorSpace,T.SRGBColorSpace);
  assert.deepEqual([...a.image.data],[...input]);
  for(const url of [pathToFileURL(file).href,'sign.png','站 牌.png','data:image/png;base64,'+png.toString('base64')]){
    const t=await e.assets.texture(url,{color:false,repeat:[2,3]});
    assert.equal(t.colorSpace,T.NoColorSpace);
    assert.deepEqual(t.repeat.toArray(),[2,3]);
    assert.equal(t.image.data[15],128);
  }
  writeFileSync(dir+'/sample.hdr', Buffer.concat([
    Buffer.from('#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 2 +X 2\n'),Buffer.from([128,64,32,129,128,64,32,129,128,64,32,129,128,64,32,129])
  ]));
  const hdr=await e.assets.texture('sample.hdr');
  assert.equal(hdr.type,T.HalfFloatType);
  assert.equal(hdr.colorSpace,T.LinearSRGBColorSpace);
  assert.ok(Math.abs(T.DataUtils.fromHalfFloat(hdr.image.data[0])-1)<.01);
  mat.map=await e.assets.texture(file,{pixelated:true});
  await e.start();await runFrames(e,4);
  const px=e.renderer.readPixels();
  for(const [x,y,k] of [[32,32,0],[96,32,1],[32,96,2]]){
    const rgb=px.slice((y*128+x)*4,(y*128+x)*4+3);
    console.log(x,y,[...rgb]);
    assert.ok(rgb[k]>245 && rgb[(k+1)%3]<10 && rgb[(k+2)%3]<10);
  }
  mat.map=null;
  let freed=0;a.addEventListener('dispose',()=>freed++);
  e.assets.release(file);
  assert.equal(freed,1);
  assert.notEqual(await e.assets.texture(file),a);
  console.log('PASS native file texture');
}finally{card.geometry.dispose();mat.dispose();await e.dispose()}
