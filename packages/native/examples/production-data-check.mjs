// Stable slots across sparse worlds, row callbacks, snapshot, and real JS / C++ / TSL computation.
import assert from 'node:assert/strict';
import '../src/register.js';
import { createWorld } from '../src/data/index.js';
const target = 'js';
const w = createWorld({capacity:10000,target});
for(let n=0;n<=62;n++) w.define.component('P'+n,{x:'f32'});
assert.throws(()=>w.spawn({P0:{},P62:null}),/object/);
assert.throws(()=>w.spawn({P0:{x:Symbol()}}));
assert.equal(w.count,0);assert.equal(w.highWater,0);
for(let id=0;id<w.capacity;id++)w.spawn({P0:{x:id},P62:{x:0}});
const alive = [0,31,32,65,2001,4095,4096,9999];
for(let id=0;id<w.capacity;id++)if(!alive.includes(id))w.despawn(id);
let visited=[], replace=true;
w.system('visit',{reads:['P0'],rows:true},(_,i)=>{
  visited.push(i);
  if(i===31 && replace) {
    replace=false; w.despawn(65);
    assert.equal(w.spawn({P0:{x:65},P62:{x:9}}),65);
  }
});
w.system('add',{writes:['P62'],reads:['P0']},(b,a)=>{b.x+=a.x});
w.step();
assert.deepEqual(visited,alive.filter(i=>i!==65));
assert.equal(w.columns.P62.x[65],9);
visited=[]; w.step();
assert.deepEqual(visited,alive);
for(const id of alive) assert.equal(w.columns.P62.x[id],id===65?74:id*2);
const snap=w.snapshot(); w.despawn(9999); w.step();
w.restore(snap,{strict:true}); visited=[]; w.step();
assert.deepEqual(visited,alive);assert.equal(w.columns.P62.x[9999],29997);
for(const i of alive) w.despawn(i);
visited=[];w.step();assert.deepEqual(visited,[]);
assert.equal(w.spawn({P0:{x:8},P62:{}}),9999);w.step();
assert.equal(w.columns.P62.x[9999],8);w.dispose();
console.log('PASS sparse slots, multiple mask words, birth, removal, reuse, restore and empty tail');

const fallback = createWorld({capacity:3000,native:{print:()=> 'fake',isCollecting:()=>false,
  compileAsync(_,report){report(null,'gone.dll');return {cancel(){}}},load(){throw Error('load refused')}}});
fallback.define.component('Item',{x:'i32'});
for(let i=0;i<3000;i++) fallback.spawn({Item:{}});
fallback.system('move',{writes:['Item']},item=>{item.x+=1;});
for(let i=0;i<10;i++)await fallback.step();
assert.equal(fallback.columns.Item.x[1],10);
assert.match(fallback.describe().systems[0].auto.excluded.native,/load refused/);
fallback.dispose();
console.log('PASS unavailable acceleration falls back before the first write');
const {default: NativeRenderer} = await import('../src/NativeRenderer.js');
const tsl = await import('three/tsl');
const renderer = await new NativeRenderer({ width:64,height:64 }).init();
try {
  for(const target of ['js','native','gpu']){
    const w=createWorld({capacity:4096,target}); w.setGpu({renderer,tsl});
    try {
      w.define.component('S',{x:'f32',rounded:'f32',rem:'f32',ticks:'i32'});
      const values=[-2.5,-1.5,-.5,.5,1.5,2.5,-3.25,0.49999997,-0.50000006];
      values.forEach(x=>w.spawn({S:{x}}));
      for(let i=values.length;i<w.capacity;i++)w.spawn({S:{x:2.5}});
      w.system('same',{writes:['S']},s=>{s.rounded=Math.round(s.x);s.rem=s.x%2;s.ticks+=1;});
      await w.step();await w.sync('S');
      for(let i=values.length;i<w.capacity;i++)w.despawn(i);
      await w.step();await w.sync('S');
      const cols=w.columns.S;
      for(let i=0;i<values.length;i++){
        assert.equal(cols.rounded[i]+0,Math.round(cols.x[i])+0);assert.equal(cols.rem[i],cols.x[i]%2);assert.equal(cols.ticks[i],2);
      }
      const id=w.spawn({S:{x:-2.5}}); assert.equal(id,w.capacity-1);
      await w.step();await w.sync('S');
      assert.equal(cols.rounded[id],-2);assert.equal(cols.ticks[id],1);
      console.log('PASS',target,'round, remainder, shrink and grow');
    }finally{w.dispose();}
  }
} finally {await renderer.dispose();}
