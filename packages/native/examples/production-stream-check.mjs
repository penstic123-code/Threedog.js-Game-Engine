// Small real file reads, no GPU. Keep one reservation through upload and
// spend a released level only when its downgrade reached the texture.
import '../src/register.js';
import { mkdir, mkdtemp, writeFile, truncate } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import assert from 'node:assert/strict';
const { Streamer, streamBusy }=await import('../src/assets/stream.js');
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
await truncate(file,b.length-1);
await assert.rejects(readKtx2Header(file), /extent/);
await assert.rejects(readLevels(file,info,0), /truncated/);
const {step,wait,entries,streamer:s}=make(full,1);
step();await wait();step();step();
assert.ok(entries[0].failed);assert.equal(s.stats().failed,1);
assert.equal(s.reading,0);assert.equal(entries[0].top,2);assert.equal(streamBusy(entries[0]),false);
console.log('PASS bounded mip reads/uploads, in-flight budget, hidden parents, replacement at capacity, partial fit and failed read');
