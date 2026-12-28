import test from 'node:test';
import assert from 'node:assert/strict';
import {AsyncPaths} from '../modules/characters/pathAsync.js';
function fixture(){
  const p=new AsyncPaths({host:{reportSoft(){}},_runtime:{},_hookErrors:new Set(),_softErrors:[],_commits:{epoch:1},threads:{size:0},colliders:{version:1},ground:{revision:()=>0},
    control:{movement:{radius:0.4,height:1.8,stepHeight:0.3}}},{});
  p.coarse.pump=p.sampler.pump=()=>false;
  p.key=()=>String(p.e.colliders.version);
  return p;
}
const request=()=>({sx:1,sy:0.2,sz:1,gx:201,gz:1,cls:0,epoch:1,at:77,o:{coarse:true},done(){}});
test('failed exact endpoints do not suppress neighbors, floors or changed links',()=>{
  const p=fixture(),h=request();
  assert.equal(p.knownFailure(h),false);
  p.noteFailure(h);
  assert.equal(p.knownFailure(h),true);
  for(const delta of [{sx:4},{sy:0.3},{gz:4}])assert.equal(p.knownFailure({...h,...delta}),false);
  p.e.nav={links:[{from:{x:1,z:1},to:{x:201,z:1}}]};
  assert.equal(p.knownFailure(h),false);
});
test('coarse search retains NPC deadline and isolates callback failures',t=>{
  const p=fixture(), h=request(), seen=[];
  t.mock.method(console,'error',()=>{});
  p.searchOf=function*(){return {pts:[]};};
  p.queue.push({...h,done(){throw Error('first');}},h);
  h.done=(_,status)=>seen.push(status);
  p.flush();
  assert.equal(h.at,77);
  assert.deepEqual(seen,['ok']);
});
test('late solve invalidated between slices restarts with original cancel handle',()=>{
  const p=fixture(), h={...request(),o:{},routed:true,legs:[],partial:true};
  let calls=0;
  p.deliver=()=>calls++;
  p.late.push({list:[h],batch:{key:p.key(),revs:''},gen:(function*(){while(p.e.colliders.version===1)yield;return [];})()});
  p.work();
  p.e.colliders.version++;
  p.work();
  assert.equal(calls,0);
  assert.equal(p.queue[0],h);
  assert.ok(!h.legs&&!h.routed&&!h.partial);
});
test('a stale worker batch must not rebuild from obsolete legs',()=>{
  const p=fixture(),h={...request(),o:{},legs:[]};
  p.build=()=>assert.fail('obsolete legs');
  p.land({key:'0',revs:''},[h],[]);
  assert.equal(p.queue[0],h);
});
test('search revision must never replace the request tick',()=>{
  const p=fixture(),h=request();
  p.searchOf=function*(){return {pts:[]};};
  p.queue.push(h);
  p.flush();
  assert.equal(h.at,77);
});
test('terrain wait does not pin a route to an old collision state',()=>{
  const p=fixture(),h={...request(),o:{},routed:true,route:{pts:[]},routeAt:p.routeKey(),legs:[]};
  p.routing.push(h);
  p.tilesReady=()=>false;
  p.searchOf=function*(){while(true)yield;};
  p.e.colliders.version++;
  p.flush();
  assert.ok(!h.routed&&!h.legs);
});
import {PortalGraph, BlockSampler, WAIT} from '../modules/characters/pathCoarse.js';
test('coarse pass layers are isolated between searches and worker mirrors',()=>{
  const {e}=fixture(), passes=['gate'];
  e.movement=e.control.movement;
  e.ground.height=(_x,_z,y)=>y===undefined||y>=0?0:-Infinity;
  e.colliders.walkableAt=(_x,_z,_r,_y,allowed)=>!!allowed?.includes('gate');
  const graph=new PortalGraph(e),sampler=new BlockSampler(e),mirror=new PortalGraph();
  function solve(g,filter){
    const gen=g.search({x:4,z:5},{x:125,z:5},0,[],0.3,filter);
    for(let i=0;i<2000;i++){
      const step=gen.next();
      if(step.done)return step.value;
      if(step.value===WAIT)g.pump();
    }
    assert.fail('no bounded result');
  }
  assert.equal(solve(graph),null);
  assert.ok(solve(graph,passes)?.pts);
  assert.equal(solve(graph),null);
  for(const filter of [undefined,passes]){
    for(const x of [0,1]){
      for(let i=0;!sampler.ready(x,0,filter)&&i<100;i++)sampler.pump();
      assert.ok(sampler.ready(x,0,filter));
    }
    mirror.put(sampler.take());
  }
  mirror.stamp=sampler.stamp();
  assert.equal(solve(mirror),null);
  let route;
  for(let i=0;i<8;i++){
    route=solve(mirror,passes);
    if(route!=='missing')break;
    sampler.lack([...mirror.missing.values()],passes);
    while(sampler.pump()){}
    mirror.put(sampler.take());
  }
  assert.ok(route?.pts);
  const box={x0:0,z0:0,x1:128,z1:10};
  sampler.drop(box);mirror.drop(box);
  assert.equal(sampler.ready(0,0,passes),false);
  assert.equal(solve(mirror,passes),"missing");
  assert.equal(solve(mirror),"missing");
});

function remoteFixture() {
  const p = fixture(), h = request(), jobs = [];
  p.e.threads.size = 1;
  p.e.time = { tick: 0 };
  p.laneOf = () => ({ run: () => new Promise((resolve, reject) => jobs.push({ resolve, reject })) });
  p.sendBlocks = () => {};
  h.need = [];
  p.routing.push(h);
  p.remote();
  return { p, h, jobs };
}

for (const late of ['success', 'failure', 'after fresh reply']) {
  test('worker route retry isolates late ' + late, async () => {
    const { p, h, jobs } = remoteFixture();
    assert.equal(jobs.length, 1);
    p.e.time.tick = 31;
    p.remote();
    assert.ok(h.search);
    p.e.colliders.version++;
    p.retry(p.routing.splice(0));
    h.need = [];
    p.routing.push(p.queue.shift());
    p.remote();
    assert.equal(jobs.length, 2);
    const fresh = { pts: [{ x: 1, z: 2 }] };
    if (late === 'after fresh reply') jobs[1].resolve({ route: fresh });
    if (late === 'failure') jobs[0].reject(Error('old'));
    else jobs[0].resolve({ route: { pts: [] } });
    await Promise.resolve();
    p.remote();
    assert.equal(jobs.length, 2);
    if (late !== 'after fresh reply') {
      assert.ok(!h.routed);
      jobs[1].resolve({ route: fresh });
      await Promise.resolve();
      p.remote();
    }
    assert.equal(h.route, fresh);
    assert.equal(h.routeAt, p.routeKey());
  });
}

test('worker route re-asks after current failure and a revision change', async () => {
  const { p, h, jobs } = remoteFixture();
  jobs[0].reject(Error('active'));
  await Promise.resolve();
  p.remote();
  assert.equal(jobs.length, 2);
  p.e.colliders.version++;
  jobs[1].resolve({ route: { pts: [] } });
  await Promise.resolve();
  p.remote();
  assert.equal(jobs.length, 3);
  jobs[2].resolve({ route: null });
  await Promise.resolve();
  p.remote();
  assert.equal(h.routed, true);
  assert.equal(h.route, null);
});
