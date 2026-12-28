import test from 'node:test';
import assert from 'node:assert/strict';
import {UrlState} from '../core/inspect/UrlState.js';
function setup(){
  const e={_modules:new Map(),_runtime:{headless:true},events:{emit(){}},loading:{tasks:new Map()},_frameHooks(){}};
  return {e,state:new UrlState(e)};
}
test('non-converging wait values are refused before stepping',()=>{
  const {state}=setup();
  for (const wait of [Infinity,'Infinity',1e20,-1]) assert.throws(()=>state._expand({wait}),{code:'state-value'});
});
test('valid fractional waits preserve the last slice',async()=>{
  const {state,e}=setup(),steps=[];
  e._step=x=>steps.push(x);
  assert.equal((await state.apply({wait:'0.75'})).ok,true);
  assert.deepEqual(steps,[0.5,0.25]);
});
test('unknown state and unavailable pose are both visible refusals',async()=>{
  const {state}=setup();
  const result=await state.apply({state:'missing',cam:'1,2,3,4,5,6'});
  assert.deepEqual(result.refused.map(r=>r.key),['state','cam']);
  assert.equal(result.ok,false);
});
test('without saves each request owns one turn and its own answer',async()=>{
  const {state,e}=setup(),d=Promise.withResolvers(),started=Promise.withResolvers();
  let called=false;
  e._modules.set('test',{name:'test',stateKeys:['gate'],applyState:async(_,p)=>{
    if(p.gate==='first'){started.resolve();await d.promise;return {refused:{gate:'blocked'}};}
    if(p.gate==='second') called=true;
  }});
  const first=state.apply({gate:'first'});
  await started.promise;
  const second=state.apply({gate:'second'});
  await new Promise(resolve=>setImmediate(resolve));
  const overlapped=called;
  d.resolve();
  const [a,b]=await Promise.all([first,second]);
  assert.equal(overlapped,false);assert.equal(a.ok,false);assert.equal(b.ok,true);
});
test('loading timeout rejects and releases the queue, including with no dev service',async t=>{
  const {state,e}=setup();
  t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
  e._runtime.settled=()=>false;
  await assert.rejects(state.apply({}),{code:'module-not-ready'});
  e._runtime.settled=()=>true;
  assert.equal((await state.apply({})).ok,true);
});
test('valid pose without a live camera reports a refusal',async t=>{
  const {e,state}=setup();
  t.mock.method(globalThis,'setTimeout',fn=>queueMicrotask(fn));
  e.dev={headless:true,pose:()=>({})};e.cameras={live:()=>null,isLive:()=>false};
  const result=await state.apply({cam:'1,2,3,4,5,6'});
  assert.equal(result.refused[0]?.key,'cam');
});
test('URL refusals survive an intervening request',async()=>{
  const {e,state}=setup();
  state.fromUrl=true;
  e.host={params:()=>new URLSearchParams('save=not-enabled')};
  await state.early();
  assert.equal((await state.apply({})).ok,true);
  await state.late();assert.equal(state.refused[0]?.key,'save');
});
test('disposal stops a sliced wait',async()=>{
  const {e,state}=setup(), ctrl=new AbortController();
  e.signal=ctrl.signal;e._step=()=>ctrl.abort();
  await assert.rejects(state.apply({wait:1}),{name:'AbortError'});
});

for (const mode of ['halted', 'headless', 'live']) test(mode + ' state application settles streaming and camera without gameplay steps', async () => {
  const { state, e } = setup();
  e._runtime.headless = mode === 'headless';
  e._runtime.halted = mode === 'halted';
  let loaded = false, pose = false, active = false;
  const frames = [];
  e._runtime.settled = () => loaded;
  e._step = () => assert.fail('loading must not advance play');
  e._frameHooks = (...args) => { frames.push(args); loaded = true; active = pose; };
  e.dev = { headless: e._runtime.headless, pose() {
    pose = true;
    if (mode === 'live') queueMicrotask(() => { active = true; });
    return true;
  } };
  e.cameras = { live: () => ({}), isLive: () => active };
  if (mode === 'live') queueMicrotask(() => { loaded = true; });
  const result = await state.apply({ cam: '1,2,3,4,5,6' });
  assert.equal(result.ok, true);
  assert.deepEqual(frames, mode === 'live' ? [] : [[0,true],[0,true]]);
  assert.equal(e._runtime.halted, mode === 'halted');
});
