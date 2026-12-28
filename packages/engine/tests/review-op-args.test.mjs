import test from 'node:test';
import assert from 'node:assert/strict';
import {Ops} from '../core/ops/Ops.js';
import {DEV} from '../core/base/validate.js';
function setup(args){
  assert.equal(DEV,false);
  const ops=new Ops({time:{tick:0},_runtime:{},events:{},mod:{get:()=>({has:()=>false})}});
  const calls=[];
  ops.define('review.op',{args,can(){calls.push('can');return true;},run(_,a){calls.push('run');return a.n;}});
  return {ops,calls};
}
test('production can and run reject missing fields before user code',()=>{
  const {ops,calls}=setup({n:'number'});
  const denied=ops.run('review.op');
  assert.equal(denied.code,'badArgs');
  assert.deepEqual(ops.can('review.op'),denied);
  assert.deepEqual(calls,[]);
});
for(const defaults of [false,true]) test('invalid argument containers, defaults='+defaults,()=>{
  const {ops,calls}=setup(defaults?{n:{type:'number',default:2}}:{n:'number'});
  for(const args of [false,0,'',[],true,new Date()]){
    assert.equal(ops.run('review.op',args).code,'badArgs');
    assert.equal(ops.can('review.op',args).code,'badArgs');
  }
  assert.deepEqual(calls,[]);
  const valid=defaults?null:{n:2};
  assert.ok(ops.can('review.op',valid).ok);
  assert.equal(ops.run('review.op',valid).value,2);
});
