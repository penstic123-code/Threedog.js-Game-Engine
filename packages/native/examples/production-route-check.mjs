// Real window, real presents, one moving camera. Independent of any authored game.
// A short production exercise, not a soak. No readback or scene walk during timing.
import { THREE as T, createEngine } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const reference=process.argv.includes('--reference');
const reuse=process.argv.includes('--reuse'),locked=process.argv.includes('--locked');
const folder='out/R13/route/'+(locked?'locked-':'')+(reuse?'reuse':reference?'full':'shared');
mkdirSync(folder,{recursive:true});
const saveDir=mkdtempSync(join(tmpdir(),'ThreeDog route '));
const settings={width:1280,height:720,vsync:false,headless:false,frameGen:false,
  title:'ThreeDog | production route',saveDir,saveKey:'route',streaming:true,threads:0,
  gameplay:true,cameras:false,rays:true,state:true,data:true,capacity:1024,
  [managedScene]:true,far:80,quality:{preset:'high',rt:false,ddgi:false,upscaler:'off',log:false}};
if(locked) settings.quality.exposure={ev100:Math.log2(1000/1.2)};
const e=createEngine(settings);
if(reference) e.gfx.batching.warmup=()=>null;
const progress={visited:0,checkpoint:0};
e.saves.define('route',{state:progress,atomic:true});
const report={reference,reuse,locked,width:settings.width,height:settings.height,vsync:false,saveDir,visits:[],state:[]};
const file=()=>writeFileSync(folder+'/result.json',JSON.stringify(report,null,2));
const actors=new T.InstancedMesh(new T.CapsuleGeometry(.13,.45,2,6),new T.MeshStandardMaterial({color:0xc44339}),1024);
actors.name='agents'; actors.castShadow=actors.receiveShadow=true;
actors.instanceMatrix.setUsage(T.DynamicDrawUsage);
actors.boundingSphere=new T.Sphere(new T.Vector3(0,.5,0),22);
e.scene.add(actors);
e.data.define.component('Mover',{x:'f32'});
for(let i=0;i<1024;i++) e.data.spawn({Mover:{x:i%32*.58}});
e.data.system('walk',{writes:['Mover']},p=>{p.x=(p.x+.018)%18.56});
const pose=new T.Matrix4();
let still=false, district=0,step=0,arrivals=0,releases=0,delivered=0,selected=null;
const down=new T.Vector3(0,-1,0), probe=new T.Vector3();
e.onFrame(()=>{
  const indoor=district===1, x=district*200;
  const phase=still ? 0.5 : step++*.021;
  e.camera.position.set(x+Math.sin(phase)*(indoor?1.5:4),indoor?2.2:9,indoor?8:19+Math.cos(phase)*2);
  e.camera.lookAt(x,indoor?1.4:0,0);
  const col=e.data.columns.Mover.x;
  actors.position.x=x;
  actors.count=[128,64,1024][district];
  for(let i=0;i<actors.count;i++){
    pose.makeTranslation((still ? i%32*.58 : col[i])-9.28,.4,Math.floor(i/32)*.55-8.5);
    actors.setMatrixAt(i,pose);
  }
  actors.instanceMatrix.needsUpdate=true;
  selected=e.rays.cast(probe.set(x,4,0),down,{far:5})?.object?.name;
});
e.stream.radius=44;
// A project may choose to retain its small, frequently reused Three.js palette.
const kit=new Map();
const own=(key,build)=>{
  if(!reuse) return build();
  if(!kit.has(key)) kit.set(key,build());
  return kit.get(key);
};
const regions=[0,1,2].map((id)=>{
  const x=id*200;
  const bindings=new Map();
  return e.stream.add({position:[x,0,0],distance:44,build(){
    const root=new T.Group(); root.position.x=x;
    root.name='zone-'+id;
    const unit=own('unit',()=>new T.BoxGeometry());
    const stone=own('stone-'+id,()=>new T.MeshStandardMaterial({color:[0x267577,0xa96836,0x497d9e][id],roughness:.65}));
    const paint=own('paint',()=>new T.MeshStandardMaterial({color:0xe4d4b5,roughness:.9}));
    function put(mat,name,px,py,pz,a,b,c){
      const m=new T.Mesh(unit,mat);
      m.position.set(px,py,pz); m.scale.set(a,b,c);
      m.castShadow=m.receiveShadow=true; m.name=name; root.add(m); return m;
    }
    put(paint,'ground-'+id,0,-.3,0,40,.6,42);
    for(let k=0;k<512;k++){
      const a=(k%32)-15.5,z=Math.floor(k/32)*1.85-14;
      const y=.4+(k%7)*.27;
      put(stone,'post-'+k,Math.sign(a)*(8+Math.abs(a)*.62),y/2,z,.48,y,.84);
    }
    if(id===1){
      put(paint,'ceiling',0,6,0,16,.25,22);
      put(stone,'wall',-8,3,0,.3,6,22);
      put(stone,'end',0,3,-11,16,6,.25);
      for(let k=0;k<5;k++)put(paint,'pier',8,3,k*5-10,.5,6,.6);
    }
    const custom = id===2 ? own('coat',()=>new T.MeshPhysicalMaterial({color:0xffc258,clearcoat:.65})) : paint;
    put(custom,'marker',1.8,1.5,-2,1,3,1);
    root.updateMatrixWorld(true);
    const hit=e.rays.addStatic(root,{fixed:true,occluder:true});
    const event=e.events.on('route:arrive',n=>{assert.equal(n,id);delivered++});
    bindings.set(root,{hit,event}); arrivals++;
    return root;
  },dispose(root){
    const h=bindings.get(root);
    h.event.remove(); h.hit.remove(); bindings.delete(root);
    if(reuse) root.removeFromParent(); else e.remove(root);
    releases++;
  }});
});
settleDaylight(e);

// Count completed swaps. The engine can skip a draw without skipping onFrame.
let take=null, arrival=null;
const present=e.host.present;
e.host.present=(...args)=>{
  const value=present.apply(e.host,args);
  const at=performance.now();
  arrival?.push(at);
  take?.(at);
  return value;
};
function frames(n){
  assert.equal(take,null);
  return new Promise((resolve,reject)=>{
    const times=[];
    const timer=setTimeout(()=>{take=null;reject(new Error('No presentation: '+JSON.stringify(e.faults.describe()).slice(-700)))},16000);
    take=now=>{
      times.push(now);
      if(times.length===n){clearTimeout(timer);take=null;resolve(times)}
    };
  });
}
const intervals=times=>times.slice(1).map((t,i)=>+(t-times[i]).toFixed(3));
const summarize=values=>{
  const t=[...values].sort((a,b)=>a-b);
  const at=q=>t[Math.ceil(q*t.length)-1];
  return {n:t.length,fps:+(1000*t.length/t.reduce((a,b)=>a+b,0)).toFixed(2),p50:at(.5),p95:at(.95),p99:at(.99),max:at(1),over100:t.filter(x=>x>100).length};
};
function counts(){
  let objects=0;
  e.scene.traverse(()=>objects++);
  const {instances,batches}=e.gfx.batching.stats;
  const f=e.renderer.frame.describe();
  return {objects,statics:e.rays.statics.size,live:e.stream.live.size,jobs:e.jobs.pending,instances,batches,
    attached:arrivals-releases,frameHooks:e._frame.length,agents:actors.count,fast:f.scene.fast,js:f.scene.js,memory:f.memory};
}
async function state(label,action){
  const t=performance.now();
  assert.ok(await action());
  report.state.push({label,ms:+(performance.now()-t).toFixed(3),...progress});
}
try {
  const t=performance.now();
  await e.start();
  report.bootMs=+(performance.now()-t).toFixed(3);
  report.adapter=e.quality.caps.adapter;
  report.path=e.quality.describe().path;
  await frames(20);
  for(let lap=0;lap<3;lap++){
    for(let id=0;id<3;id++){
      arrival=[performance.now()];
      let waiting=0;
      const move=()=>{district=id;step=0;};
      if(lap===0 && id===0) move();
      else await e.stream.teleport([id*200,0,0],{radius:44,timeout:10,move});
      waiting=performance.now()-arrival[0];
      await frames(18);
      const entry=intervals(arrival);
      arrival=null;
      assert.equal(e.stream.ready,true);
      assert.ok(regions[id].built,'zone '+id+' was not ready');
      assert.equal(selected,'ground-'+id);
      const before=delivered;
      e.events.emit('route:arrive',id);
      assert.equal(delivered,before+1);
      progress.visited|=1<<id; progress.checkpoint=id;
      const moving=intervals(await frames(91));
      const c=counts();
      const r={lap,id,waiting:+waiting.toFixed(3),entry:summarize(entry),moving:summarize(moving),counts:c,entryTimes:entry,movingTimes:moving};
      report.visits.push(r);file();
      console.log(lap,id,r.entry.max,r.moving.p95,r.moving.max,c.objects,c.statics,c.instances,c.memory.bufferMB,c.memory.textureMB);
      assert.equal(c.live,1); assert.equal(c.attached,1);
      assert.equal(c.jobs,0); assert.equal(c.memory.aliasViolations,0);
      assert(c.instances>=500,JSON.stringify(c));
      if(lap===0){
        still=true;
        await frames(20);
        e.writePng(folder+'/zone-'+id+'.png');
        still=false;
        const panel=regions[id].object.getObjectByName('post-7');
        const old=panel.material,custom=old.clone();
        panel.material=custom; custom.color.set(0xff2266);
        await frames(5);
        assert.equal(panel.material,custom);
        assert.equal(e.gfx.batching.of(panel).length,0);
        assert.equal(e.gfx.batching.stats.instances,c.instances-1);
        assert.equal(e.gfx.batching.of(regions[id].object.getObjectByName('post-8')).length,1);
        panel.material=old; custom.dispose();
        await frames(8);
      }
      assert.deepEqual(e.faults.describe().last,[]);
    }
    assert.equal(progress.visited,7);
    await state('save',()=>e.saves.save('checkpoint'));
    progress.visited=0;progress.checkpoint=-1;
    await state('load',()=>e.saves.load('checkpoint'));
    assert.deepEqual(progress,{visited:7,checkpoint:2});
    if(lap===0){
      await state('new game',()=>e.session.newGame());
      assert.deepEqual(progress,{visited:0,checkpoint:0});
      await state('continue',()=>e.saves.load('checkpoint'));
      assert.equal(progress.visited,7);
    }
  }
  for(const id of [0,1,2]){
    const group=report.visits.filter(r=>r.id===id).map(r=>r.counts);
    for(const k of ['objects','statics','attached','frameHooks','instances','agents','batches'])assert.equal(group[2][k],group[1][k],k);
    assert.ok(group[2].memory.handles<=group[1].memory.handles+1,'GPU handles');
    for(const k of ['renderTargetMB','textureMB','bufferMB'])assert.ok(group[2].memory[k]<=group[1].memory[k]+.05,k);
  }
  report.entries=summarize(report.visits.flatMap(r=>r.entryTimes));
  report.moving=summarize(report.visits.flatMap(r=>r.movingTimes));
  report.warmEntries=summarize(report.visits.slice(3).flatMap(r=>r.entryTimes));
  for(const h of regions)h.remove();
  await frames(6);
  report.retained={resources:kit.size,before:counts().memory};
  for(const resource of kit.values())resource.dispose();
  kit.clear();
  await frames(6);
  report.empty=counts();
  assert.equal(releases,arrivals);
  assert.equal(report.empty.live+report.empty.instances+report.empty.statics,0);
  assert.deepEqual(e.faults.describe().last,[]);
  report.ok=true;
  console.log('PASS',JSON.stringify({arrivals,releases,moving:report.moving,entries:report.entries,warm:report.warmEntries}));
} finally {
  e.host.present=present;
  await e.dispose();
  for(const resource of kit.values())resource.dispose();
  file();
}
