import test from 'node:test';
import assert from 'node:assert/strict';
import {NetHost} from '../modules/net/Host.js';
import {Inventory} from '../modules/gameplay/Inventory.js';
import {Layer} from '../modules/grid/Layer.js';
const noop=()=>{};
test('reusing a peer id cannot replay operations or positions',()=>{
  const h=new NetHost({events:{on:noop}},{on:noop},{});
  const seen=[];
  h.request=h.position=(peer,m)=>seen.push([peer.actor,m.seq]);
  h.peers.set('p',{id:'p',actor:'old'});
  h.receive({t:'op',seq:1},'p');
  h.receive({t:'p',seq:2},'p');
  h.peers.set('p',{id:'p',actor:'new'});
  h.receive({t:'op',seq:3},'p');
  h.drain();
  h.receive({t:'p',seq:4},'p');
  h.receive({t:'p',seq:5},'p');
  h.drain();
  assert.deepEqual(seen,[['new',3],['new',5]]);
});
test('incremental inventory sync reserves keys across bags without rewinding',()=>{
  const inv=new Inventory({events:{on:noop},i18n:{set:noop},input:{define:noop,keysOf:()=>[]},ui:{isOpen:noop}},
    {defaultStack:1},{track:noop,ui:{define:noop}});
  const sword=n=>({key:'sword#'+n,id:'sword',data:{hp:4},count:1});
  inv.setContents({player:[sword(1)]});
  assert.equal(inv.home._place('sword',1,{hp:5},null,1),'sword#2');
  inv.setContents({chest:[sword(8)]});
  inv.setContents({chest:[]},{only:true});
  assert.equal(inv.home._place('sword',1,{hp:1},null,0),'sword#9');
});
const layer=()=>new Layer({name:'field',engine:{ops:{guard:noop}}},'zone');
test('nested grid edits survive diff save and reload without altering the authored baseline',()=>{
  const l=layer(), rows=[[0,1,{stats:{hp:3}}]];
  l._setBase(rows);
  l.updateAll(d=>{d.stats.hp--;});
  const reload=layer();
  reload._setBase(rows);
  reload.fromJSON(l.toJSON());
  assert.equal(reload.get([0,1]).stats.hp,2);
  l.fromJSON(null);
  assert.equal(l.get([0,1]).stats.hp,3);
  assert.deepEqual(l.toJSON(),{set:[]});
});
test('caller-owned data stays separate from cell data',()=>{
  const l=layer(), stats={hp:3};
  l.set([0,0],{stats});
  stats.hp--;
  assert.equal(l.get([0,0]).stats.hp,3);
});
function bag(){
  return new Inventory({events:{on:noop},i18n:{set:noop},input:{define:noop,keysOf:()=>[]},ui:{isOpen:noop}},
    {defaultStack:3},{track:noop,ui:{define:noop}});
}
test('only integer slot counts can be published, weights can be fractional',()=>{
  const inv=bag(), opts={capacity:0.5};
  assert.throws(()=>inv.of('new',opts),/capacity/);
  const existing=inv.of('existing',{capacity:Infinity,maxWeight:0.25});
  assert.throws(()=>inv.of('existing',opts),/capacity/);
  assert.equal(existing.capacity,Infinity);
  assert.equal(existing.maxWeight,0.25);
  assert.throws(()=>new Inventory({},opts,{track:noop}),/capacity/);
});
test('nullish stack falls back to the validated default without losing custom fields',()=>{
  const inv=bag();
  for(const stack of [null,undefined]){
    inv.define('apple',{stack,cost:9});
    assert.equal(inv.item('apple').stack,3);
    assert.equal(inv.item('apple').cost,9);
    assert.equal(inv.of('one',{capacity:1})._room('apple'),3);
  }
});
