import assert from 'node:assert/strict';
import { THREE as T, TSL, createEngine, runFrames } from 'threedog-native/core';
const { outline } = await import('@threedog/post-effects');
const {loft}=await import('threedog');
const points=[[-1,-1],[1,-1],[1,1],[-1,1]];
const ring={points,z:0}, end={points,z:1};
for(const wrong of [[end,ring],[ring,{z:1,points:points.slice(1)}],[ring,{z:1,points:[...points].reverse()}]])
  assert.throws(()=>loft(wrong),/loft/);
for(const p of [points,[...points].reverse()]){
  const g=loft([{points:p,z:-1},{points:p,z:1}]);
  const {normal,position,uv}=g.attributes;
  assert.equal(g.index.count,36);
  const v=i=>new T.Vector3().fromBufferAttribute(position,g.index.getX(i));
  for(let i=0;i<36;i+=3){
    const a=v(i),b=v(i+1),c=v(i+2);
    assert.ok(b.sub(a).cross(c.sub(a)).dot(a)>0);
  }
  assert.equal(normal.getZ(10),-1);assert.equal(normal.getZ(14),1);
  assert.deepEqual(normal.array.slice(0,3),normal.array.slice(12,15));
  assert.equal(uv.getY(0),0);assert.equal(uv.getY(4),1);
  g.dispose();
}
const e=createEngine({headless:true,width:640,height:360,renderProfile:{lighting:'default',exposure:'fixed',toneMapping:'none'},
  quality:{rt:false,ddgi:false,upscaler:'off',log:false}});
try {
  const shape=loft([[-1.8,.48,.16],[-1,.86,.06],[.55,1,0],[1.25,.77,.09],[1.6,.34,.25]].map(([z,r,y])=>({
    z,width:2*r,height:1.44*r,y
  })),{segments:20});
  assert.equal(shape.attributes.position.count,145);
  const item=e.gfx.mesh(shape,{color:0x289292,roughness:.43});
  item.position.y=.74;
  const ground=e.gfx.mesh(new T.PlaneGeometry(40,40).rotateX(-Math.PI/2),{color:0xf1c891});
  e.scene.add(item,ground);
  e.camera.position.set(4,2.5,3);e.camera.lookAt(0,.8,0);
  const edge=e.gfx.post.add(outline({thickness:.7,mode:'both',color:0x112535}));
  await e.start();
  const read=async()=>{await runFrames(e,3);return Uint8Array.from(e.renderer.readPixels())};
  const a=await read();edge.enabled=false;const b=await read();
  assert.ok(a.some((x,i)=>x+15<b[i]));
  const paint=e.gfx.terms.overrideDiffuseResponse({surface:({albedo,cosine,visibility,indirect})=>
    albedo.mul(TSL.smoothstep(.25,.35,cosine.mul(visibility))).add(indirect.mul(.5))},{mesh:item});
  const c=await read();
  assert.ok(c.filter((x,i)=>Math.abs(x-b[i])>12).length>500);
  paint.remove();
  console.log('PASS winding, caps, seam, normals, lit and custom paint');
} finally {await e.dispose()}
