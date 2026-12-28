import test from 'node:test';
import assert from 'node:assert/strict';
import { explain } from '../core/inspect/Inspect.js';
import { catalog } from '../core/inspect/catalog.js';
import { catalogSnap,catalogClaim } from '../core/inspect/catalogClaims.js';
const fixture=()=>({dev:{moduleOrder:[]},_modules:new Map(),moduleStates:{},_modBlocked:new Map(),_modTracked:new Map(),_contractGaps:()=>[],ops:{defs:new Map(),recent:()=>[],can:()=>({ok:true})},saves:{providers:new Map()}});
test('op explanation lists only save providers covered by atomic rollback',()=>{
  const e=fixture();e.ops.defs.set('test',{atomic:true});
  e.saves.providers.set('coins',{atomic:true});e.saves.providers.set('outside',{});
  const detail=()=>explain(e,{op:'test'}).detail;
  assert.match(detail(),/\(coins\)/);assert.doesNotMatch(detail(),/outside/);
  e.saves.providers.clear();assert.match(detail(),/roll back/);
});
test('bare plurals are not catalog selectors',()=>{
  const e=fixture();e.ops.defs.set('ops',{});
  e._modules.set('ops',{name:'ops'});
  assert.equal(catalog(e,'ops').kind,'module');
  assert.equal(catalog(e,'op:ops').kind,'op');
});
test('catalog ownership follows registration identity across name reuse',()=>{
  const e=fixture();
  for(const name of ['first','second']){
    e._modules.set(name,{name});
    const snap=catalogSnap(e);
    e.ops.defs.set('shared',{});
    catalogClaim(e,name,snap);
    assert.equal(catalog(e,'op:shared').owner,name);
    e.ops.defs.delete('shared');
  }
  e.ops.defs.set('shared',{});
  assert.equal(catalog(e,'op:shared').owner,'game');
});
