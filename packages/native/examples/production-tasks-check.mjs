// A small game grows a generator, then background work. None of these requires a streamed world.
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';
const { gen } = await import('threedog');
import points from './pack-roundtrip-game/picture/gen/points.js';

const wait = async task => {
  let timer;
  try { return await Promise.race([task, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('stalled operation')), 6000); })]); }
  finally { clearTimeout(timer); }
};
for (const flags of [{tools:true}, {threads:0}, {threads:1}, {streaming:true,threads:false}]) {
  const e = createEngine({headless:true,warp:true,width:80,height:64,renderProfile:'unlit-flat',
    quality:{preset:'low',ddgi:false,rt:false,upscaler:'off',log:false}, ...flags});
  try {
    assert.equal(!!e.stream, !!flags.streaming);
    assert.equal(!!e.jobs, 'threads' in flags);
    assert.equal(!!e.threads, !!e.jobs);
    e.use(gen({seed:19}));
    e.gen.add(points);
    if (!e.stream) assert.throws(() => e.gen.add({...points, name:'visible', show:{distance: 200}}), /streaming:true/);
    const [a, b] = await wait(Promise.all([e.gen.get('points',[2,1]), e.gen.get('points',[2,1])]));
    assert.deepEqual(a,b); assert.equal(a.xs.length,3);
    const shifted = await wait(e.gen.get('points',[3,2], {priority:5}));
    assert.equal(shifted.xs.length,3);
    const runs = e.gen.describe().runs;
    assert.deepEqual(await wait(e.gen.get('points',[2,1])),a);
    assert.equal(e.gen.describe().runs,runs);
    await e.start();
    if(flags.tools){
      assert.equal(e._things,undefined);
      assert.deepEqual(e.dev.inspect().ops,[]);
      assert.ok(e.dev.catalog('gen'));
      assert.equal(e.dev.catalog('missing-action'),null);
      assert.equal(e.dev.inspect.seen('absent').found,false);
      assert.throws(()=>e.thing('absent'),err=>err.code==='thing-id');
      await assert.rejects(e.dev.checkSave(),/state:true/);
      assert.ok(e.dev.inspect.perf());
      const marker=new T.Group(); marker.name='marker'; e.scene.add(marker);
      const handle=e.dev.override('probe','marker',{visible:false});
      assert.equal(marker.visible,false); assert.equal(e.dev.overrides().length,1);
      marker.name='other'; assert.equal(e.dev.overrides().length,0); assert.equal(marker.visible,true);
      handle.remove(); marker.removeFromParent();
    }
    assert.deepEqual(e.faults.describe().last,[]);
    if (e.dev?.counts) assert.equal(e.dev.counts().jobs,0);
    if (e.threads) {
      const lane = e.threads.pureLane();
      const setup = {def:'plus',src:'(n) => n + 1',label:'plus'};
      lane.broadcast(setup, 'fn');
      setup.src = '(n) => n - 1';
      const msg = {call:'plus',items:[[3],[4]]};
      const result = await wait(lane.run(msg));
      assert.deepEqual(result.map(x=>x.value),[4,5]);
      assert.equal(lane.size, Number(flags.threads));
      await assert.rejects(lane.run({cannotClone:()=>1}),/clone/i);
      assert.equal(lane.open,0);
      const applied=[];
      const abort = new AbortController();
      let closed=0;
      const slice = e.jobs.add(function*(){try{yield;return 2;} finally{closed++;}}, {cost:Infinity,signal:abort.signal,apply:x=>applied.push(x)});
      e.jobs.run(); abort.abort();
      const fails = [e.jobs.add(()=>1,{cost(){throw Error('cost');}}),
        e.jobs.add(()=>1,{valid(){throw Error('valid');}}),e.jobs.add(async function*(){yield 1;}),
        e.jobs.add(()=>Promise.resolve(9),{lag:1,apply:x=>applied.push(x)})];
      const checked = Promise.allSettled(fails);
      const stats={};
      const ok = e.jobs.add(()=>77,{lag:1,stats,apply:x=>applied.push(x)});
      e.jobs.run({deterministic:true});
      assert.equal(await slice,undefined); assert.equal(closed,1);
      assert.ok((await checked).every(r=>r.status==='rejected'));
      assert.ok(Number.isFinite(stats.maxStepMs));
      assert.equal(await ok,77); assert.deepEqual(applied,[]);
      e._commits.tick(e.time.tick+1); assert.deepEqual(applied,[77]);
      assert.equal(e.jobs.pending,0);
      if (flags.threads===1) {
        for (const restart of [false,true]) {
          let made=0;
          const calls=[];
          const fake = e.threads.lane({name:'lost',local:()=>m=>{if(m.id)calls.push(m.id);return m.id;},
            create(){if(made++)throw Error('replacement refused');return {postMessage(){},terminate(){}};}});
          lane.dispose();
          const pending=[1,2,3].map(id=>fake.run({id}));
          if (restart) fake.restart({config:1},'config'); else fake.workers[0].w.onerror({message:'simulated exit'});
          assert.deepEqual(await wait(Promise.all(pending)),[1,2,3]);
          assert.deepEqual(calls.sort(),[1,2,3]);
          fake.dispose();
        }
      }
    }
    console.log('PASS',flags,'runs',runs,'cache hits',e.gen.describe().hits);
  } finally { await e.dispose(); }
}
