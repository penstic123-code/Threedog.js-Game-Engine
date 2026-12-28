import test from 'node:test';
import assert from 'node:assert/strict';
import {moduleMethods} from '../core/engine/modules.js';
const engine=()=>({_modules:new Map(),gfx:{},audio:{},_installedService:()=>false,_planUse:moduleMethods._planUse});
test('a batch cannot claim the same host and key twice',()=>{
  const e=engine(),a={name:'a',mount:'gfx.thing'},b={name:'b',mount:'gfx.thing'};
  assert.throws(()=>e._planUse([a,b]),{code:'module-name'});
  assert.deepEqual(e._planUse([a,{...b,mount:'audio.thing'}]).map(m=>m.name),['a','b']);
});
test('a replacement frees only the outgoing mount',()=>{
  const e=engine(),old={name:'a',mount:'gfx.thing'};
  e._modules.set('a',old);e.gfx.thing={};e.gfx.other={};
  const gone=new Set(['a']);
  assert.throws(()=>e._planUse([{name:'a',mount:'gfx.other'}],gone),{code:'module-name'});
  assert.equal(e._planUse([{name:'b',mount:'gfx.thing'}],gone)[0].name,'b');
});
test('stage ordering applies to hooks while install sees required providers',()=>{
  const e=engine(),provider={name:'p',stage:'late'},reader={name:'c',stage:'control',requires:['p']};
  assert.deepEqual(e._planUse([provider,reader]).map(m=>m.name),['p','c']);
  assert.throws(()=>e._planUse([provider,{...reader,after:['p']}]),/stage/);
});
