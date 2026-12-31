// Small real file reads, no GPU. Keep one reservation through upload and
// spend a released level only when its downgrade reached the texture.
import '../src/register.js';
import { mkdir, mkdtemp, writeFile, truncate } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import assert from 'node:assert/strict';
const { Streamer, streamBusy }=await import('../src/assets/stream.js');
const { WorkBudget }=await import('../src/workBudget.js');
const { readKtx2Header, readLevels, residentBytes }=await import('../src/assets/bakedLoader.js');
const T=await import('three');
await mkdir(resolve('out/R13'),{recursive:true});
const file=join(await mkdtemp(resolve('out/R13/mips-')),'detail.ktx2');
const sizes=[512,256,128], header=80+24*sizes.length;
let offset=header;
const b=Buffer.alloc(header+sizes.reduce((n,x)=>n+x*x,0));
b.writeUInt32LE(0x58544BAB,0);
b.writeUInt32LE(145,12);
b.writeUInt32LE(512,20);b.writeUInt32LE(512,24);b.writeUInt32LE(3,40);
for(let i=2;i>=0;i--){
  const n=sizes[i]*sizes[i];
  b.writeBigUInt64LE(BigInt(offset),80+24*i);b.writeBigUInt64LE(BigInt(n),88+24*i);
  b.fill(i+1,offset,offset+n);offset+=n;
}
await writeFile(file,b);
const info=await readKtx2Header(file), low=residentBytes(info,2), full=residentBytes(info,0), mid=residentBytes(info,1);
const camera=new T.PerspectiveCamera(45,1,0.1,100);
{
 const empty=new Streamer({budgetBytes:full,every:1,perFrameBytes:128});
 empty.uploadDebtBytes=256;
 const idle=new Proxy(camera,{get(){assert.fail('an empty stream should not inspect the camera');}});
 empty.update(idle);empty.update(idle);
 assert.equal(empty.uploadDebtBytes,0);
 assert.equal(empty.completeFrame,1);
}
const make=(budgetBytes,n)=>{
 const streamer=new Streamer({budgetBytes,every:1,perFrameBytes:full});
 const meshes=Array.from({length:n},()=>{
   const t=new T.Texture(); t.image={width:128,height:128};
   const m=new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial({map:t}));
   m.position.z=-2;m.updateMatrixWorld();
   streamer.add(t,{path:file,info,top:2});streamer.track(m);
   return m;
 });
 const entries=[...streamer.entries.values()];
 const step=()=>streamer.update(camera,720);
 const wait=async()=>{for(let n=0;streamer.reading && n<10000;n++)await turn();assert.equal(streamer.reading,0);};
 return {streamer,entries,step,wait,meshes};
};
{
 const {step,wait,streamer:s,entries,meshes}=make(full+low,2);
 step();step();step();
 assert.equal(s.reading,1,'pending upgrade consumes budget');
 await wait();
 assert.equal(s.ready.length,1);assert.equal(s.stats().pending,1);
 step();assert.equal(s.residentBytes(),full+low);
 assert.equal(entries[0].top,0);assert.equal(entries[1].top,2);
 assert.equal(entries[1].limited,true);
 assert.equal(streamBusy(entries[1]),false);
 const parent=new T.Group();parent.add(meshes[0]);parent.visible=false;
 step();step();await wait();step();await wait();step();
 assert.equal(entries[0].top,2);assert.equal(entries[1].top,0);
 assert.equal(s.residentBytes(),full+low);
 assert.ok(s.completeFrame);
}
{
 const {step,wait,streamer:s,entries}=make(mid,1);
 step();await wait();step();
 assert.equal(entries[0].top,1);assert.equal(s.residentBytes(),mid);
 assert.equal(entries[0].limited,true);assert.ok(s.completeFrame);
}
{
 const {step,wait,streamer:s,entries}=make(10*full,10);
 step();await wait();assert.equal(s.ready.length,4);
 step();assert.equal(s.ready.length,3);assert.equal(s.reading,1);
 assert.equal(s.stats().pending,4);
 s.remove(s.ready[0].entry.texture);
 await wait(); assert.equal(s.ready.length,3);
 for(let i=0;i<14;i++){step();await wait();assert.ok(s.uploadedLastFrame<=full);}
 assert.equal(s.stats().pending,0);assert.equal(s.stats().lowOnly,0);
 assert.equal(entries[0].texture.version,1,'no duplicate upload');
 s.budgetBytes=10*low;
 for(const e of entries) for (const m of e.meshes) m.visible=false;
 step();step();assert.ok(s.reading>0&&s.reading<=4,'downgrades have the same IO cap');
 await wait();
}
{
 const {step,wait,streamer:s,entries}=make(full*3,3);
 s.perFrameBytes=full/2;
 step();await wait();step();
 assert.equal(s.uploadedLastFrame,full,'a whole mip chain always makes progress');
 step();
 assert.equal(s.uploadedLastFrame,0,'the following frame pays the oversized upload');
 assert.equal(s.stats().uploadDebtBytes,0);
 step();
 assert.equal(s.uploadedLastFrame,full);
 assert.equal(s.stats().uploadDebtBytes,full/2);
 step();step();
 assert.ok(entries.every(e=>e.top===0));
 assert.ok(s.completeFrame);
 step();
 assert.equal(s.stats().uploadDebtBytes,0,'even idle frames retire debt');
}
{
 const {step,wait,streamer:s}=make(full*3,3);
 s.perFrameBytes=0;
 step();await wait();
 for(let i=0;i<3;i++){step();assert.equal(s.uploadedLastFrame,full);}
 assert.ok(s.completeFrame);
}
// Switching cameras while an upgrade is in flight must not charge a
// now-invisible chain. Keep the same read for an immediate return.
for (const first of [0,1]) for (const returns of [false,true]) {
 const {streamer:s,entries,meshes,wait}=make(full+low,2);
 const next=1-first, a=entries[first], b=entries[next];
 const update=()=>s.update(camera,720,{mipLimit:1,uploadLimit:1});
 s.every=8;s.perFrameBytes=full/6;
 meshes[next].visible=false;
 update();await wait();
 const mips=s.ready[0].mips;
 meshes[first].visible=false;meshes[next].visible=true;
 let checks=0;
 const want=s._want;
 s._want=function(...args){checks++;return want.apply(this,args);};
 update();
 assert.equal(a.top,2,'an invisible upgrade must not displace the current view');
 assert.equal(s.uploadDebtBytes,0);assert.equal(s.uploadedLastFrame,0);
 assert.equal(s.completeFrame,null);
 assert.ok(checks<=2,'one projection per entry per update');
 if(returns){meshes[first].visible=true;meshes[next].visible=false;}
 checks=0;update();
 assert.ok(checks<=2);
 if(returns){
   assert.equal(a.texture.mipmaps,mips,'reuse the prepared chain after a one-frame turn');
   assert.equal(a.top,0);assert.equal(s.reading,0);
 }else{
   assert.equal(a.texture.version,0);assert.equal(a.pending,false);
   assert.equal(s.uploadDebtBytes,0);assert.equal(s.reading,1);
   await wait();update();assert.equal(b.top,0);
 }
 assert.equal(s.residentBytes(),full+low);assert.ok(s.completeFrame);
}
{
 const {streamer:s,entries,meshes,wait}=make(2*full,2);
 let reads=0;
 const read=s._read;
 s._read=function(...args){reads++;return read.apply(this,args);};
 for(let frame=0;frame<8;frame++){
   meshes[0].visible=frame%2===0;meshes[1].visible=!meshes[0].visible;
   s.update(camera,720,{mipLimit:1,uploadLimit:1});
   await wait();
 }
 assert.equal(reads,2,'alternating views finish without reading either chain twice');
 assert.ok(entries.every(e=>e.top===0));assert.ok(s.completeFrame);
}
{
 const {streamer:s,entries,meshes,wait}=make(2*full,2);
 s.update(camera);await wait();
 const [a,b]=s.ready.map(r=>r.entry);
 meshes[entries.indexOf(a)].visible=false;
 s.update(camera,720,{uploadLimit:1});
 assert.equal(b.top,0,'a hidden FIFO head must not block a ready visible chain');
 assert.equal(s.ready.length,1);assert.equal(s.ready[0].entry,a);
 meshes[entries.indexOf(a)].visible=true;
 s.update(camera,720,{uploadLimit:1});
 assert.equal(a.top,0);assert.equal(s.ready.length,0);
}
// A large upload delays a queued eviction. The camera can return before
// the low mip reaches the FIFO head, even on the upload frame itself.
for (const mode of ['returned', 'last-frame', 'over-budget', 'hidden']) {
 const {step,wait,streamer:s,entries,meshes}=make(full+low,2);
 const [a,b]=entries;
 s.perFrameBytes=full/6;
 meshes[1].visible=false;
 step();await wait();step();
 assert.equal(a.top,0);
 meshes[0].visible=false;meshes[1].visible=true;
 step();step();await wait();
 assert.equal(s.ready.length,1);assert.equal(s.ready[0].entry,a);
 assert.equal(s.ready[0].top,2);
 if(mode==='returned') meshes[0].visible=true;
 step();step();step();
 assert.equal(s.uploadDebtBytes,0);
 assert.equal(a.top,0);
 if(mode==='last-frame') s.every=9; // frame 8 is outside the ordinary evaluation cadence
 if(mode!=='hidden') meshes[0].visible=true;
 if(mode==='over-budget') s.budgetBytes=2*low;
 let projections=0;
 const want=s._want;
 s._want=function(...args){projections++;return want.apply(this,args);};
 step();
 assert.equal(projections,2,'reuse the eviction check during the normal visibility scan');
 if(mode==='over-budget'||mode==='hidden') {
   assert.equal(a.top,2,mode);assert.equal(s.uploadedLastFrame,low);
   assert.ok(s.residentBytes()<=s.budgetBytes);
   await wait();step();
   assert.equal(b.top,mode==='hidden'?0:2);
 } else {
   assert.equal(a.top,0,mode);
   assert.equal(a.texture.version,1,'do not swap and re-read a visible chain');
   assert.equal(s.uploadedLastFrame,0);
   assert.equal(s.stats().pending,0);
   assert.equal(s.residentBytes(),full+low);
   assert.equal(b.limited,true);
   assert.ok(s.completeFrame);
 }
}
{
 const {step,wait,streamer:s,entries}=make(full,1);
 step();
 const t=entries[0].texture;
 s.remove(t);s.add(t,{path:file,info,top:2});
 await wait();step();
 assert.equal(t.version,0,'a superseded read cannot overwrite its replacement');
 assert.equal(s.stats().pending,0);
}
{
 const {streamer:s,wait}=make(10*full,8);
 const budget={mipLimit:1,uploadLimit:1};
 s.perFrameBytes=10*full;
 s.update(camera,720,budget);
 assert.equal(s.reading,1,'backpressure limits new mip reads');
 await wait();s.update(camera,720);
 assert.equal(s.reading,4,'idle frame borrows full admission');
 await wait();s.update(camera,720,budget);
 assert.equal(s.uploadedLastFrame,full,'bound complete-chain starts under pressure');
 for(let i=0;i<10;i++){await wait();s.update(camera,720,budget);}
 assert.ok(s.completeFrame,'a constrained stream eventually settles');
}
{
 const {streamer:s,wait,entries}=make(6*full,6);
 let probes=0;
 const e={ready:true,_looping:true,page:{visible:true},_runtime:{},assets:{streamer:s},
   renderer:{backend:{_pendingPipelines:new Set()}}};
 const budget=new WorkBudget(e,6,null,()=>{probes++;return null;});
 const tick=()=>s.update(camera,720,budget);
 s.perFrameBytes=6*full;
 budget.frame(false,32,1,1);
 tick();await wait();
 assert.equal(s.ready.length,1);
 probes=0;
 tick();await wait();
 assert.equal(probes,1,'uploads and reads share one pressure decision');
 assert.equal(s.stats().work.published,1);
 assert.equal(s.stats().work.applied,0);
 assert.equal(s.stats().work.completed,2);
 const t=entries[0].texture, old=t.onUpdate;
 t.onUpdate(t);
 assert.equal(s.stats().work.applied,1);
 assert.equal(s.stats().work.appliedBytes,full);
 old(t);
 assert.equal(s.stats().work.applied,1,'an old hook cannot publish twice');
 budget.frame(false,16,1,0);
 tick();await wait();
 assert.equal(s.ready.length,4,'recovered pressure lends unused capacity immediately');
 const obsolete=s.ready[0].entry.texture;
 s.remove(obsolete);
 tick();
 assert.equal(s.stats().work.cancelled,1);
 assert.equal(s.stats().work.published,5);
 assert.equal(s.stats().work.publishedBytes,5*full);
 assert.equal(s.stats().work.maxPublishFrames,1);
 probes=0;tick();
 assert.equal(probes,0,'idle stream does not sample compiler pressure');
 s.remove(t);
 s.add(t,{path:file,info,top:2});
 const newer=()=>{};
 t.onUpdate=newer;
 old(t);
 assert.equal(t.onUpdate,newer,'obsolete completion cannot clear a newer callback');
}
{
 const {streamer:s,step,wait,entries}=make(full,1);
 step();s.remove(entries[0].texture);await wait();
 assert.equal(s.stats().work.cancelled,1);
 assert.equal(s.stats().work.discarded,1);
 assert.equal(s.stats().work.published,0);
 assert.equal(s.stats().work.applied,0);
 assert.equal(s.stats().work.started,1);
}
{
 const {streamer:s,step,wait,entries}=make(full,1);
 const t=entries[0].texture;
 let calls=0;
 const hook=function(texture){assert.equal(this,t);assert.equal(texture,t);calls++;};
 t.onUpdate=hook;
 step();await wait();step();
 const uploaded=t.onUpdate;
 uploaded.call(t,t);
 assert.equal(calls,1);
 assert.equal(t.onUpdate,hook,'return ownership to the authored update callback');
 uploaded.call(t,t);
 assert.equal(calls,1,'a stale completion must not re-enter game code');
}
{
 const {streamer:s,step,wait,entries}=make(full,1);
 const t=entries[0].texture;
 let calls=0;
 t.onUpdate=()=>{ calls++; };
 step();await wait();step();
 t.mipmaps=[{data:new Uint8Array([32])}];
 t.onUpdate(t);
 assert.equal(calls,1,'manual replacement retains authored update handling');
 assert.equal(s.work.applied,0);
 assert.equal(t.mipmaps[0].data[0],32);
}
{
 const {step,wait,entries,streamer:s}=make(full,1);
 const t=entries[0].texture;
 t.source.dataReady=false;
 step();await wait();step();
 t.onUpdate(t); // Three also calls the hook when it skips backend.updateTexture.
 assert.equal(s.work.applied,0);
 assert.ok(t.mipmaps[0].data,'a deferred source retains its data');
 t.source.dataReady=true;
 t.onUpdate(t);
 assert.equal(s.work.applied,1);
 assert.equal(t.mipmaps[0].data,null);
}
// Explicit --windowed only. Exercise the real loop with the same file,
// streamer and registered profiler methods. No performance threshold.
if (process.argv.includes('--windowed')) {
  const { isolateTestSession, tempProject } = await import('./fixtures/tempProject.mjs');
  isolateTestSession();
  const { createEngine, runFrames } = await import('../src/index.js');
  const { native } = await import('../src/addon.js');
  const { registerProfilerMethods } = await import('../src/control/profilerMethods.js');
  const root = tempProject('native-stream-live-');
  const e = createEngine({ headless: false, threads: 0, tools: true, title: '3Dog stream check', quality: 'low',
    width: 320, height: 192, vsync: false, devRoot: root, saveDir: root, urlState: false, lights: false });
  const mips = await readLevels(file, info, 2);
  const tex = new T.CompressedTexture(mips, 128, 128, info.format, T.UnsignedByteType);
  tex.generateMipmaps = false; tex.needsUpdate = true;
  const mesh = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial({ map: tex }));
  const methods = {};
  registerProfilerMethods({
    register(name, spec) { methods[name] = spec.handler; }, onDispose() {},
    invoke(name, { frames }) { assert.equal(name, 'engine.step'); return runFrames(e, frames); },
  }, e);
  const wait = async predicate => {
    const stop = performance.now() + 20000;
    while (!predicate()) {
      assert.ok(performance.now() < stop && !e._runtime.failure, 'windowed frame did not complete');
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const start = () => methods['profiler.start']({maxFrames: 256});
  const log = () => methods['profiler.frameLog']({});
  try {
    e.camera.position.set(0, 0, 0); e.camera.lookAt(0, 0, -1);
    mesh.position.z = -1.25; mesh.updateMatrixWorld(); e.scene.add(mesh);
    await e.start();
    const s = e.assets.streamer;
    s.add(tex, { path:file, info, top:2 }); s.track(mesh);
    start();
    const job = e.jobs.add(() => true, { cost: Infinity });
    const before = e.renderCount;
    await wait(() => e.renderCount >= before + 10 && s.work.applied > 0);
    assert.equal(await job, true);
    const live = log();
    assert.equal(live.summary.measurement.realtime, true);
    assert.equal(live.summary.measurement.stepped, false);
    const busy = live.items.findIndex(r => r.work?.frameMs > 0 && r.work.spentMs >= r.work.frameMs);
    assert.ok(busy >= 0, 'real Jobs pressure reached the frame');
    assert.ok(live.items.slice(busy + 1).some(r => r.work.spentMs === 0), 'slice recovered');
    assert.ok(live.items.some(r => r.draws > 0 && Number.isSafeInteger(r.recordingFrame)));
    assert.equal(s.work.applied, 1);
    assert.ok(live.summary.measurement.textureUploadBytes >= s.work.appliedBytes);
    const stepped = await methods['profiler.capture']({ frames: 3, warmup: 0 });
    assert.equal(stepped.measurement.realtime, false);
    assert.equal(stepped.measurement.stepped, true);
    start();
    const resume = e.renderCount;
    await wait(() => e.renderCount >= resume + 4);
    assert.equal(log().summary.measurement.realtime, true);
    assert.equal(methods['profiler.optimizations']().services.scheduler.workBudget.realtime, true);
    const stopped = methods['profiler.stop']().recordedFrames;
    await wait(() => e.renderCount >= resume + 6);
    assert.equal(methods['profiler.status']().recordedFrames, stopped);
    assert.equal(e.renderer.frame.describe(true).memory.aliasViolations, 0);
    console.log('PASS live pressure, recovery, texture publication, stepped capture and resume', live.summary.measurement);
  } finally {
    methods['profiler.stop']();
    e.assets.streamer?.remove(tex);
    e.scene.remove(mesh); mesh.geometry.dispose(); mesh.material.dispose(); tex.dispose();
    await e.dispose();
  }
  const v = native.gpuValidationReceipt(false);
  assert.equal(v.counts.error + v.counts.corruption + v.outstanding.total + v.liveHandles + v.unreleasedAtShutdown.total, 0);
  assert.equal(v.observed.deviceLost, false);
}
await truncate(file,b.length-1);
await assert.rejects(readKtx2Header(file), /extent/);
await assert.rejects(readLevels(file,info,0), /truncated/);
const {step,wait,entries,streamer:s}=make(full,1);
step();await wait();step();step();
assert.ok(entries[0].failed);assert.equal(s.stats().failed,1);
assert.equal(s.reading,0);assert.equal(entries[0].top,2);assert.equal(streamBusy(entries[0]),false);
console.log('PASS bounded mip reads/uploads, debt, camera turns, eviction recheck, replacement at capacity, partial fit and failed read');
