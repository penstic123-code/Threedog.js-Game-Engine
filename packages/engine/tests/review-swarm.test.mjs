import test from 'node:test';
import assert from 'node:assert/strict';
import {swarm} from '../modules/swarm/Swarm.js';
const noop=()=>{}, slot=2**20;
function fixture(){
  const mod=swarm();
  let part;
  const make=mod.install({time:{onMove:noop,dt:noop},onBeforeDraw:noop,i18n:{set:noop}},
    {track:noop,saves:{define:(name,p)=>{part=p;}}});
  return {make:name=>make({name,capacity:2,save:true}),part,mod};
}
test('spawn converts fields before consuming a slot or handle',()=>{
  const s=fixture().make('shot');
  assert.throws(()=>s.spawn({x:1n}));
  assert.equal(s.count,0);
  for(const key of ['id','missing'])assert.throws(()=>s.spawn({[key]:1}),/swarm-field/);
  assert.equal(s.spawn({x:3}),slot);
  assert.equal(s.data.x[0],3);
});
test('bad serial and pending columns cannot change another live swarm',()=>{
  const {make,part}=fixture(), s=make('shot');
  s.spawn({x:3});
  const was=part.save();
  for(const serial of [0,-1,1,2**33+1]){
    assert.throws(()=>part.load({shot:{...was.shot,serial}}),/save-bad-record/);
    assert.deepEqual(part.save(),was);
  }
  assert.throws(()=>part.load({future:{id:[slot],cols:{x:[]}}}),/save-bad-record/);
  assert.deepEqual(part.save(),was);
  assert.equal(make('future').count,0);
});
test('missing legacy serial continues above live handles; prototype names are ordinary names',()=>{
  const {make,part}=fixture();
  const a=make('constructor');
  part.load({constructor:{id:[slot*2],cols:{}}});
  a.free(slot*2);
  assert.equal(a.spawn(),slot*3);
});
test('pending rows adopt once and exhaustion cannot generate an unsafe handle',()=>{
  const {make,part}=fixture();
  part.load({a:{id:[slot],cols:{x:[7]},serial:2**33-1}});
  const a=make('a');
  assert.equal(a.data.x[0],7);
  const h=a.spawn();
  assert.ok(Number.isSafeInteger(h));
  a.free(h);
  assert.throws(()=>a.spawn(),/swarm-handle/);
  assert.equal(a.count,1);
});
