import test from 'node:test';
import assert from 'node:assert/strict';
import {Input} from '../core/input/Input.js';
import {describeApi} from '../core/inspect/Describe.js';
import {hintFor} from '../core/base/errorHints.js';
test('a rejected binding never publishes or acquires a declaration',()=>{
  const i=Object.assign(Object.create(Input.prototype),{actions:new Map(),engine:{}});
  assert.throws(()=>i.define('jump',{keys:[42]}),{code:'input-keys'});
  assert.equal(i.actions.size,0);
  const h=i.define('jump'),prev=i.actions.get('jump');
  for(const context of [prev.context,'new']){
    assert.throws(()=>i.define('jump',{context,keys:['']}),{code:'input-keys'});
    assert.equal(i.actions.get('jump'),prev);assert.equal(prev.users,1);
  }
  i._keys={size:()=>0};h.remove();assert.equal(i.actions.size,0);
});
test('all built-in describe fields are reserved',()=>{
  const {describe:api}=describeApi({_modules:new Map()});
  for(const name of ['page','cameras','softErrors','camera','render']) assert.throws(()=>api.add(name,()=>0),{code:'describe-name'});
  api.add('custom',()=>1).remove();
});
test('Firefox and V8 null hints agree at word boundaries',()=>{
  for(const msg of ['foo is null',"Cannot read properties of null (reading 'id')"]) assert.equal(hintFor(msg)?.id,'null-value');
  assert.notEqual(hintFor('foo is nullable')?.id,'null-value');
});
