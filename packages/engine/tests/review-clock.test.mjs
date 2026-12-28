import test from 'node:test';
import assert from 'node:assert/strict';
import { Engine } from '../core/engine/Engine.js';
import { warnOnce, trackValidate } from '../core/base/validate.js';
import { loopMethods } from '../core/engine/loop.js';
import { STEP } from '../core/time/time.js';
test('a failed constructor cannot mute page warnings',t=>{
  const warnings=t.mock.method(console,'warn',()=>{});
  assert.throws(()=>new Engine({validate:false,scene:{}}),/scene/i);
  warnOnce('constructor warning test');
  assert.equal(warnings.mock.callCount(),1);
});
test('a failed loud engine does not override an existing quiet one',t=>{
  const quiet=trackValidate(false);
  try {
    const warnings=t.mock.method(console,'warn',()=>{});
    assert.throws(()=>new Engine({camera:{}}),/camera/i);
    warnOnce('second constructor test');
    assert.equal(warnings.mock.callCount(),0);
  } finally {quiet();}
});
test('async step retains debt but never extrapolates poses or presentation time',()=>{
  const flight=Promise.resolve();
  let ratio;
  const e={_runtime:{},time:{_present(v){ratio=v;}},_fixedStep:()=>flight};
  assert.equal(loopMethods._catchUp.call(e,STEP*3),1);
  assert.equal(e._stepFlight,flight);
  assert.ok(e._acc>STEP);
  assert.equal(e.time.stepBlend,1);
  assert.equal(ratio,1);
  e._fixedStep=()=>undefined;
  loopMethods._catchUp.call(e,STEP*0.25);
  assert.ok(Math.abs(e.time.stepBlend-0.25)<1e-6);
});
test('CPU buckets distinguish draw and afterRender',t=>{
  let now=0;
  t.mock.method(performance,'now',()=>now);
  const e={_runtime:{},ready:true,page:{visible:true},_cpuPhases:{},host:{drawReady(){},present(){}},
    input:{endFrame(){}},_frameHooks(){now+=2;},_drawFrame:loopMethods._drawFrame,
    _render(){now+=4;},_runHooks(name){assert.equal(name,'afterRender');now+=7;}};
  loopMethods._liveFrame.call(e,STEP,STEP,0,0,0);
  assert.deepEqual(e._cpuPhases,{fixed:0,frame:2,render:4,afterRender:7});
  assert.equal(e._cpuMs,13);
});
