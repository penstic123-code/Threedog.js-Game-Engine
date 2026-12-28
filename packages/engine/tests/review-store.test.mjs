import test from 'node:test';
import assert from 'node:assert/strict';
import {GenStore, encodeBin} from '../core/gen/store.js';
const value={mesh:new Float32Array([4,5,6])}, valid=encodeBin(value);
for(const [kind,bytes] of [['missing',null],['cut',valid.slice(0,9)],['valid',valid]]) {
  for(const backend of ['local','dev']) test(kind+' pack with '+backend+' copy',async()=>{
    const store=new GenStore({});
    store.pack={has:h=>h==='mesh',blob:async()=>bytes};
    const calls=[];
    const read=async key=>{calls.push(key);return valid;};
    if(backend==='local') store.local={get:read};
    else {store.dev=true; store._have.add('mesh'); store.read=read;}
    assert.deepEqual(await store.load('mesh'),value);
    assert.deepEqual(calls,bytes===valid?[]:[backend==='local'?'omesh':'mesh']);
  });
}
test('unreadable copies still allow regeneration',async()=>{
  const store=new GenStore({});
  store.pack={has:()=>true,blob:async()=>valid.slice(0,4)};
  store.local={get:async()=>valid.slice(0,8)};
  assert.equal(await store.load('mesh'),null);
});
