import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorld, EDIT_SYSTEMS} from '../core/data/world.js';
import {NativeHot} from '../../native/src/hot.js';
import {attachData} from '../core/data/engineData.js';
function setup(){
  const w=createWorld({capacity:12,target:'js'});
  w.define.component('hp',{v:'f32'});
  w.spawn({hp:{v:42}});
  return w;
}
test('failed installation restores original values even before a layout change',()=>{
  for(const layout of [true,false]){
    const w=setup(), old=w.columns.hp.v;
    w.spawn(); w.spawn(); w.despawn(1); w.despawn(2);
    const mask=w.mask.slice();
    assert.throws(()=>w[EDIT_SYSTEMS](()=>{
      old[0]=0;
      w.spawn({hp:{v:9}});
      if(layout)w.define.component('later',{x:'f32'});
      throw Error('failed');
    }),/failed/);
    assert.equal(old[0],42);
    assert.equal(w.columns.hp.v,old);
    assert.equal(w.count,1);
    assert.deepEqual(w.mask,mask);
    assert.equal(w.spawn(),2);
    w.step(1/60);
    assert.equal(w.mask[0] & 2,0);
    assert.equal(w.columns.later,undefined);
  }
});
test('first native installation uses the same data transaction as reload',async()=>{
  const w=setup(), e={signal:new AbortController().signal,describe:{add(){}},_runtime:{sync(){}}};
  attachData(e,w);
  const hot=new NativeHot(e);
  hot._moduleRequests.set('fixture',1);
  await assert.rejects(hot._applySystem('fixture',{id:1,mod:{install(){
    w.system('dec',{writes:['hp'],rows:true},a=>{a.v-=1;});
    w.columns.hp.v[0]=1;
    throw Error('install rejected');
  }}}),/install rejected/);
  assert.deepEqual(w.describe().systems,[]);
  assert.equal(w.columns.hp.v[0],42);
});
test('throwing cleanup never masks the install error or interrupts restore',t=>{
  const w=setup(), disposed=[];
  t.mock.method(console,'warn',()=>{});
  w.setGpu({renderer:{},tsl:{instancedArray:()=>({value:{dispose(){
    disposed.push(1); if(disposed.length===1)throw Error('disposal failed');
  }}})}});
  assert.throws(()=>w[EDIT_SYSTEMS](()=>{
    w.define.component('temp',{x:'f32',y:'f32'});
    w.gpuColumn('temp','x');w.gpuColumn('temp','y');
    w.columns.hp.v[0]=0;
    throw Error('install failed');
  }),/install failed/);
  assert.equal(disposed.length,2);
  assert.equal(w.columns.temp,undefined);
  assert.equal(w.columns.hp.v[0],42);
});
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
test('real NativeHot modules recover after failed initial load and replacement',async t=>{
  const root=mkdtempSync(join(tmpdir(),'3dog-modules-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const path=join(root,'hp.mjs'), w=setup(), signal=new AbortController();
  const e={signal:signal.signal,describe:{add(){}},_runtime:{sync(){}}};
  attachData(e,w);
  const hot=new NativeHot(e,root);
  const load=(name,fail)=>{
    const body="const s=e.data.system('"+name+"',{rows:true,writes:['hp']},a=>{a.v-=1;});";
    writeFileSync(path,'export function install(e){'+body+(fail?"e.data.columns.hp.v[0]=0;e.data.spawn();throw Error('bad hp');":"return s;")+'}');
    return hot.loadModule(path);
  };
  for(const [name,old] of [['old',[]],['new',['old']]]){
    await assert.rejects(load('broken',true),/bad hp/);
    assert.deepEqual(w.describe().systems.map(s=>s.name),old);
    assert.equal(w.count,1);
    assert.equal(w.columns.hp.v[0],42);
    await load(name,false);
    assert.deepEqual(w.describe().systems.map(s=>s.name),[name]);
  }
  signal.abort();
});
