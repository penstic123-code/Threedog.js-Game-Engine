import test from 'node:test';
import assert from 'node:assert/strict';
import {Commits} from '../core/threads/Commits.js';
import {StandInTable} from '../core/stream/standInTable.js';
import {Source} from '../core/stream/streamSources.js';
import {defineChunkSettings,ringsReady,collidersStamp} from '../core/stream/chunkStream.js';
test('rollback preserves previous requests but never reuses an abandoned generation',()=>{
  const c=new Commits({time:{tick:0}}),log=[];
  const send=(id,valid=null)=>c.request({lag:1,valid,fallback:()=>id,apply:r=>log.push(r)});
  send('old');const undo=c.invalidate();send('abandoned');undo();
  c.tick(1);assert.deepEqual(log,['old']);
  const undo2=c.invalidate();send('failed');undo2();
  c.invalidate();send('fresh');send('owned',()=>true);undo2();
  c.tick(1);assert.deepEqual(log,['old','fresh','owned']);
});
test('stand-ins use independent source ranges and hysteresis',()=>{
  const t=new StandInTable({cellSize:10,unloadFactor:1.25});
  const c={cx:0,cz:0,state:'out'};t.cells.set('0,0',c);
  const s={x:50,z:5,radius:10,_cover:0,reach:Source.prototype.reach};
  t.mark([s],200);assert.equal(c.state,'out');
  const far={...s,radius:null,_cover:40};
  t.mark([s,far],10);assert.equal(c.state,'view');
  far.x=59;t.mark([s,far],10);assert.equal(c.state,'view');
  far.x=65;t.mark([s,far],10);assert.equal(c.state,'out');
});
test('invalid spans fail before publishing view settings or touching chunk tables',()=>{
  const t={chunkMeters:32};defineChunkSettings(t,{onView(){}});t.viewDistance=64;
  for(const v of [Infinity,NaN,1e18])assert.throws(()=>{t.viewDistance=v;},{code:'stream-option'});
  assert.equal(t.viewDistance,64);
  const chunks=new Map();chunks.get=()=>{throw Error('entered unsafe iteration');};
  assert.throws(()=>ringsReady(chunks,32,[0,0,0],Infinity,()=>false),{code:'stream-option'});
  assert.throws(()=>collidersStamp(chunks,32,1e25,0,1),{code:'stream-option'});
  assert.equal(ringsReady(new Map(),32,[0,0,0],0,()=>true),true);
});
