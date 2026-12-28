import test from 'node:test';
import assert from 'node:assert/strict';
import '../core/engine/Engine.js';
import { Loading } from '../core/engine/Loading.js';
import { startupMethods } from '../core/engine/startup.js';
import { unsettled } from '../core/engine/headlessLoad.js';
function fixture() {
  const e = { _modules: new Map(), ui:new Map(), _runtime:{}, _alive(){}, _fatal:startupMethods._fatal,
    onFrame(fn){e.frame=fn;return { remove() {e.frame=null;} };} };
  e.loading = new Loading(e);
  e.loading.timeoutMs = 200;
  return e;
}
function start(e, stamp=null) {
  return startupMethods._waitReady.call(e, {}, 0, ()=>1, v=>{ stamp=v; }, ()=>stamp);
}
test('tracking a rejected adoption adds no orphan rejection',async()=>{
  const L=fixture().loading, p=Promise.reject(new Error('adopt'));
  L._track(p);
  await assert.rejects(p,/adopt/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(L._inits.size,0);
});
test('a previous ready timestamp cannot clear a live stream wait',async()=>{
  const e=fixture();
  e._runtime.settled=()=>false;
  const ready=start(e,12);
  const waiting=!!e._afterTick;
  e._runtime.settled=()=>true;
  e._afterTick?.(); e.frame?.(); await ready;
  assert.equal(waiting,true);
});
test('critical build blocks both gates and its failure blocks startup',async()=>{
  const e=fixture(), d=Promise.withResolvers();
  const step=e.loading.track('route',()=>d.promise).catch(()=>{});
  const pending=unsettled(e);
  const ready=start(e);
  d.reject(new Error('route failed'));await step;
  e._afterTick?.(); e.frame?.();
  await assert.rejects(ready, tasks=>tasks[0].name==='route');
  assert.match(pending.join(),/route/);
});
test('optional steps stay observable without blocking',async()=>{
  const e=fixture(), d=Promise.withResolvers();
  const step=e.loading.track('extra',()=>d.promise,{critical:false});
  assert.deepEqual(unsettled(e),[]);
  await start(e);d.resolve();await step;
});
import { moduleMethods } from '../core/engine/modules.js';
for (const critical of [true,false]) test('rejected stale startup init cannot disable successor, critical='+critical, async()=>{
  const e=fixture(), stop=new Error('waves finished'), soft=[];
  const m={name:'old', type:'picture', critical, async init(){
    await 0;
    e._modules.set(m.name,{name:m.name});
    e._modState.set(m.name,'running');
    e._modInst.set(m.name,{});
    throw new Error('old failure');
  }};
  Object.assign(e, { _isLive:moduleMethods._isLive, _wasRunning:moduleMethods._wasRunning, _runtime:{headless:true}, host:{boot(){}, reportSoft(err){soft.push(err.message);}},
    _hookErrors:new Set(), events:{on(){}},input:{engine:e,_touch:[]}, _alive(){}, _checkOptional(){}, _modBlocked:new Set(),
    _modState:new Map([[m.name,'registered']]),_modInst:new Map([[m.name,{ac:new AbortController()}]]),
    _modCtx(){}, _setModState(mod,state){e._modState.set(mod.name,state);},_dropTracked(){assert.fail('dropped successor');},
    _initWaiting(){throw stop;},_blocked(){assert.fail('blocked successor');} });
  e.ui._check=()=>{};
  e._modules.set(m.name,m);
  await assert.rejects(startupMethods._start.call(e),err=>err===stop || assert.fail(err.stack));
  assert.equal(e._modState.get(m.name),'running');
  assert.deepEqual(soft,['old failure']);
  assert.equal(e.loading.tasks.size,0);
});
