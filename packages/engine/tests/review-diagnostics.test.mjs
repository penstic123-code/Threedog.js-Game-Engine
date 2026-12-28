import test from 'node:test';
import assert from 'node:assert/strict';
import {Dev} from '../core/inspect/dev.js';
import {checkSave} from '../core/inspect/checks.js';
test('a failed diagnostic write or subscription leaves no registration',()=>{
  const d=Object.assign(Object.create(Dev.prototype),{_held:new WeakMap(),_l:[],e:{onRender(){throw Error('subscription failed');}}});
  const readonly=Object.freeze({x:0});
  assert.throws(()=>d.override('a',readonly,'x',1),TypeError);
  assert.equal(d._held.get(readonly)?.size??0,0);
  const obj={x:0};
  assert.throws(()=>d.override('b',obj,'x',1),/subscription failed/);
  assert.equal(obj.x,0);assert.equal(d._held.get(obj)?.size??0,0);
  let value=0;
  const risky={get x(){return value;},set x(v){value=v;if(v===1)throw Error('setter failed');}};
  assert.throws(()=>d.override('c',risky,'x',1),/setter failed/);
  assert.equal(value,0);assert.equal(d._held.get(risky)?.size??0,0);
});
const check=(a,b,opts)=>checkSave({saves:{collect:()=>({data:a}),apply:()=>{a=b;return true;}}},opts);
test('save diagnostics support bigint arrays and JSON-safe mismatches',async()=>{
  const a=new BigInt64Array([1n]);
  assert.equal((await check(a,a)).ok,true);
  const r=await check(a,new BigInt64Array([2n]));
  assert.equal(r.ok,false);assert.doesNotThrow(()=>JSON.stringify(r));
});
test('save diagnostics preserve array type and numeric tolerance',async()=>{
  const a=new Float32Array([1]);
  for(const b of [{0:1},new Uint8Array([1]),new Float32Array([NaN])])assert.equal((await check(a,b)).ok,false);
  assert.ok((await check(a,new Float32Array([1.0000001]))).ok);
  assert.ok((await check(a,new Float32Array([2]),{ignore:['data.0']})).ok);
});
