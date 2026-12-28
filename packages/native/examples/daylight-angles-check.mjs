// Same geometry, four azimuths. Compare the two visible box faces away from edges.
import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { writeFileSync } from 'node:fs';
const e=createEngine({width:320,height:200,headless:true,renderProfile:'pbr-daylight',
  quality:{upscaler:'off',ddgi:false,rt:false,log:false}});
const {camera,scene,gfx}=e;
const cube=gfx.mesh(new T.BoxGeometry(2,2,2),{color:0xdd8844,roughness:.8});
const ground=gfx.mesh(new T.PlaneGeometry(40,40).rotateX(-Math.PI/2),{color:0xc2b599});
ground.position.y=-1;
scene.add(cube,ground);
const name=process.argv[2]??'current';
try{
  await e.start();
  const samples=[];
  for(const [x,z] of [[1,1],[-1,1],[-1,-1],[1,-1]]){
    camera.position.set(4*x,3,5*z);camera.lookAt(0,0,0);
    await runFrames(e,24,{shot:{24:'out/angle-'+name+'-'+samples.length+'.png'}});
    const data=e.renderer.readPixels();
    const value=(a,b)=>{
      const p=new T.Vector3(a,0,b).project(camera);
      const i=4*(320*Math.floor((1-p.y)*100)+Math.floor((1+p.x)*160));
      return Math.round(data[i]*.213+data[i+1]*.715+data[i+2]*.072);
    };
    const a=value(x,0),b=value(0,z);
    samples.push([a,b,Math.abs(a-b)]);
  }
  console.log(samples);
  assert.ok(samples.every(([a,b])=>a>10&&b>10&&a<250&&b<250));
  writeFileSync('out/angle-'+name+'.json',JSON.stringify(samples));
} finally {await e.dispose()}
