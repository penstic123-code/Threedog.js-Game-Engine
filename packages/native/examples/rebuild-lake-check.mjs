import {runFrames,THREE as T,TSL} from 'threedog-native/core';
import {startLake,view} from './lake/main.mjs';
import {writePng} from '../src/png.js';
import {join,resolve} from 'node:path';
import {mkdirSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';

const [folder='out/m0-rebuild-24/lake',mode='default',size='960',length='72',depth='scene']=process.argv.slice(2);
const dir=resolve(folder), width=Number(size),height=width*9/16,frames=Number(length);
mkdirSync(dir,{recursive:true});
const t0=performance.now(), report={mode,depth,width,height,frames,shots:{}};
// A project can replace just the light response or use independent surface colors.
function style(e,wind) {
  const {gfx,scene}=e;
  if(mode==='bands'){
    scene.traverse(m=>{if(m.isMesh && !m.material.transparent && !m.geometry.hasAttribute('sway'))
      gfx.applyEffects(m,{clouds:false});});
    const handle=gfx.terms.overrideDiffuseResponse(n=>
      TSL.smoothstep(.18,.21,n).mul(.46).add(TSL.smoothstep(.68,.71,n).mul(.48)));
    return ()=>handle.remove();
  }
  if(mode==='flat'){
    const original=new Map();
    scene.traverse(m=>{
      if(!m.isMesh || m.material.transparent)return;
      const {color,map,side,vertexColors}=m.material;
      original.set(m,m.material);
      m.material=new T.MeshBasicMaterial({color,map,side,vertexColors});
      if(m.geometry.hasAttribute('sway'))gfx.applyEffects(m.material,{clouds:false,wind:{amplitude:1,tsl:wind}});
    });
    return ()=>{for(const [m,mat] of original){m.material.dispose();m.material=mat;}};
  }
}
const {e,dispose}=await startLake({lights:false,width,height,headless:true,argv:[],saveDir:join(dir,'slots'),
  ...(mode==='fixed'&&{autoExposure:false}),
  // Change the diffuse law alone. Keep the same light transport and display transform.
  ...(mode==='flat'&&{renderProfile:'unlit-flat',autoExposure:false}),quality:{log:false,...(mode==='off'&&{ddgi:false})}},style,depth);
try{
  const quality=e.quality;
  assert.equal(quality.caps.path,'raster');
  assert.equal(quality.ddgiOn,mode!=='off'&&mode!=='flat'&&!!quality.caps.rayHardware);
  report.startMs=performance.now()-t0;
  report.ddgi=quality.ddgiOn;
  report.engineSun=!!e.gfx.lights.sun.parent;
  assert.equal(report.engineSun,false,'borrowed scene has its own sun');
  report.aa=e.gfx.post.antialias;
  console.log('LAKE',JSON.stringify(report));
  function capture(name){
    const pixels=e.renderer.readPixels();
    assert.equal(pixels.length,width*height*4);
    writePng(join(dir,name+'.png'),pixels,width,height);
    let lo=0,hi=0,Y=0;
    for(let i=0;i<pixels.length;i+=4){
      const k=.2126*pixels[i]+.7152*pixels[i+1]+.0722*pixels[i+2];
      Y+=k;lo+=k<6;hi+=k>249;
    }
    const n=width*height;
    assert.ok(Y/n>3&&Y/n<252,name+' blank');
    return {mean:Y/n,black:lo/n,white:hi/n};
  }
  for(const name of ['window','lounge','garden','lake','walk']){
    const moving=name==='walk', times=[], gpu=[], samples={};
    view(e.camera,name);quality.resetHistory();
    await runFrames(e,moving?frames:1);
    const first=capture(name+'-first');
    const n=moving?2*frames:frames-1;
    for(let i=1;i<=n;i++){
      if(moving)view(e.camera,name,i/n);
      const start=performance.now();
      await runFrames(e,1);
      times.push(performance.now()-start);
      const {gpuMs}=e.renderer.frame.describe();
      if(Number.isFinite(gpuMs) && gpuMs>0)gpu.push(gpuMs);
      if(i===n || moving && i%Math.max(1,Math.floor(n/8))===0){
        samples[i]={...capture(i===n?name:name+'-'+i),exposure:await quality.readExposure()};
      }
    }
    times.sort((a,b)=>a-b);
    gpu.sort((a,b)=>a-b);
    report.shots[name]={gpuSamples:gpu.length,gpuMedianMs:gpu[Math.floor(gpu.length*.5)]??null,gpuP95Ms:gpu[Math.floor(gpu.length*.95)]??null,first,samples,medianMs:times[Math.floor(n*.5)],p95Ms:times[Math.floor(n*.95)]};
    console.log(name,JSON.stringify(report.shots[name]));
  }
  report.memory=e.renderer.frame.describe().memory;
  writeFileSync(join(dir,'stats.json'),JSON.stringify(report,null,2));
} finally {await dispose();}
