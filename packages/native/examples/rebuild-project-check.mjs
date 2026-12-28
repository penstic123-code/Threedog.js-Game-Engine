// Materialize each edit independently. Only the project owner changes, never a runtime switch.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';

const source={
  'main.mjs':`import { drive } from './drive.mjs';
import { weather, npc } from './traffic.mjs';
import { camera, paint } from './view.mjs';
import { persist } from './save.mjs';
export function game(T,createEngine,withState){
  const scene = new T.Scene(), car = new T.Mesh(new T.BoxGeometry(),paint(T));
  scene.add(car);
  const e=createEngine({scene,camera:camera(T),headless:true,width:160,height:90,lights:false,
    quality:{preset:'low',rt:false,ddgi:false,upscaler:'off',log:false},
    state:withState && {files:false,restart:false}});
  const round={points:0};
  if(withState) persist(e,round);
  e.input.bind({go:['KeyN']});
  let active=false;
  const log=[];
  e.onFixed(()=>{
    if(e.input.pressed('go')) active=true;
    const rain=weather(e.time.tick);
    if(active){ round.points++; car.position.x+=drive(rain); }
    log.push([rain,npc(rain),car.position.x]);
  });
  return {e,log,round,car};
}`,
  'drive.mjs': 'export const drive = rain => .01*(1-rain*.8);',
  'traffic.mjs': 'export const weather = tick => tick%4/4; export const npc = rain => 1-rain;',
  'view.mjs': `export function camera(T){ const view=new T.PerspectiveCamera(42,16/9,.1,100); view.position.z=3; return view; }
export const paint = T => new T.MeshBasicMaterial({color:0xff2200});`,
  'save.mjs': `export function persist(e,round){
  e.saves.define('round',{version:2,state:round,migrate:{1:old=>({points:old.score})}});
}`
};
if (process.argv.includes('--original')) source['main.mjs']=source['main.mjs'].replace('state:withState && {files:false,restart:false}','');
const variants={minimal:null,base:null,grip:['drive.mjs','rain*.8','rain*.4'],
  camera:['view.mjs','Camera(42','Camera(61'],paint:['view.mjs','0xff2200','0x0044ff'],
  save:['save.mjs','old.score','old.score*2']};
const out=join(import.meta.dirname,'../out');
mkdirSync(out,{recursive:true});
const temp=mkdtempSync(join(out,'project-'));
const results={};
try {
  for(const [key,edit] of Object.entries(variants)){
    const dir=join(temp,key);mkdirSync(dir);
    for(const [file,src] of Object.entries(source)) {
      const text=edit?.[0]===file?src.replace(edit[1],edit[2]):src;
      assert.equal(text!==src,file===edit?.[0]);
      writeFileSync(join(dir,file),text);
    }
    const {game}=await import(pathToFileURL(join(dir,'main.mjs')));
    const {e,log,round,car}=game(T,createEngine,key!=='minimal');
    try{
      await e.start();
      await runFrames(e,16,{press:'KeyN:0-0'});
      assert.equal(round.points,16);
      const p=e.renderer.readPixels();
      const frame=Buffer.from(p).toString('base64');
      const mid=(45*160+80)*4;
      assert.ok(p[mid+(key==='paint'?2:0)]>100);
      if(key!=='minimal'){
        const old=e.saves.collect();old.versions.round=1;old.parts.round={score:7};
        assert.ok(await e.saves.apply(old));
        assert.equal(round.points,key==='save'?14:7);
      }
      const pose=log.at(-1)[2], lens=e.camera.fov;
      const reference=results.base??results.minimal;
      if(reference) {
        assert.deepEqual(log.map(r=>r.slice(0,2)),reference.log.map(r=>r.slice(0,2)));
        assert.equal(reference.pose!==pose,key==='grip');
        assert.equal(reference.lens!==lens,key==='camera');
        assert.equal(reference.frame!==frame,['camera','paint','grip'].includes(key));
      }
      results[key]={log,pose,lens,frame};
      console.log(JSON.stringify({key,edit,pose,lens,points:round.points,rgb:[...p.slice(mid,mid+3)],npc:log.reduce((s,r)=>s+r[1],0)}));
    }finally{await e.dispose();car.material.dispose();car.geometry.dispose();}
    assert.equal(e.phase,'disposed');
  }
}finally{rmSync(temp,{recursive:true,force:true});}
