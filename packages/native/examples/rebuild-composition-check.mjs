import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T } from 'threedog-native';
const { shotRig } = await import('threedog');

const opts = { headless:true, width:64, height:64, warp:true, draw(){} };
const weather = tick => (tick % 4) / 4;
const npc = (speed, rain) => speed + (1 - rain);
const drive = (speed, rain, grip) => speed + (1 - rain * grip);
async function compare(grip, tools) {
  let traffic=0, car=0;
  const e = createEngine({ ...opts, tools });
  try {
    e.onFixed(() => {
      const rain = weather(e.time.tick);
      traffic = npc(traffic, rain);
      car = drive(car, rain, grip);
    });
    await e.start();
    const n = e._runtime.scope.size;
    for (let i=0;i<50;i++) e.input.push('map').remove();
    assert.equal(e._runtime.scope.size,n);
    await runFrames(e,16);
    return { traffic, car, rain: weather(e.time.tick), ticks:e._runtime.committed };
  } finally { await e.dispose(); }
}
const a=await compare(1,false), b=await compare(.5,false);
assert.deepEqual(a,{traffic:10,car:10,rain:0,ticks:16});
assert.deepEqual(b,{...a,car:13});
assert.deepEqual(b,await compare(.5,true));

const e = createEngine({...opts, cameras:true, actions:true, rules:true, state:{files:false,restart:false}});
try {
  assert.ok(!e.players && !e.stream && !e.control && !e.dev && !e._things);
  const state = {ammo:2};
  e.saves.define('ammo',{state,atomic:true});
  let deliveries=0;
  e.ops.define('car.fire',{atomic:true,run(){ state.ammo--; return {ok:false,code:'cancel'}; }});
  e.ops.define('car.signal',{run(){return 1;},after(){deliveries++;}});
  await e.start();
  const shot=e.cameras.add(shotRig({position:[3,2,4],lookAt:[0,0,0]}),{blend:0});
  await runFrames(e,1);
  assert.equal(e.camera.position.x,3);
  shot.remove();
  assert.equal(e.ops.run('car.fire').code,'cancel');
  assert.equal(state.ammo,2);
  const p=e.mod.define('traction',{base:2}).point;
  e.mod('traction',{owner:'rain',mul:.5,for:2/60});
  p.setBase(4);
  assert.equal(p.value(),2);
  await runFrames(e,3);
  assert.equal(p.value(),4);
  e.onFixed(()=>{e.ops.run('car.signal'); throw Error('failed after request');});
  await assert.rejects(runFrames(e,1),/failed after request/);
  assert.equal(deliveries,0);
} finally {await e.dispose();}

const g=createEngine({...opts,gameplay:true,streaming:true,state:{files:false}});
try {
  for(let i=0;i<100;i++)g.scene.add(new T.Group());
  await g.start();
  assert.equal(g._things.byId.size,0);
  await runFrames(g,1);
  const low=g.control.take('car',{owner:'driver'}), high=g.control.take('car',{owner:'scene',layer:'cutscene'});
  assert.equal(low.active,false);
  assert.equal(high.active,true);
  const next=g.control.take('car',{owner:'scene',layer:'cutscene'});
  high.remove();
  assert.equal(next.active,true);
  next.remove();
  assert.equal(low.active,true);
  let moved=0;
  const trip=g.stream.teleport([10,0,0],{move(){moved++;}});
  const result=assert.rejects(trip, {code:'stream-removed'});
  g.scene=new T.Scene();
  await result;
  assert.equal(await g.session.newGame(),true);
  assert.equal(low.active,false);
  assert.equal(moved,0);
} finally {await g.dispose();}
console.log('PASS U2, independent rules / cameras / atomic actions, stale control and teleport',a,b);

const { ambience } = await import('../../engine/modules/ambience/Ambience.js');
const { calendar } = await import('../../engine/modules/calendar/index.js');
const { terrain } = await import('../../engine/modules/terrain/index.js');
const { daylightOf } = await import('../../engine/render/daylight.js');
const { sky } = await import('../../engine/modules/sky/skyModule.js');
const bare = createEngine(opts);
try {
  let entered = 0;
  for (const mod of [ambience(), terrain()]) {
    assert.throws(() => bare.use({ name:'witness', install(){entered++;} }, mod),
      err => err.code === 'module-requires' && /@(audio|streaming)/.test(err.message));
  }
  assert.equal(entered, 0);
  bare.use(sky());
  assert.ok(bare.jobs && !bare.stream);
  bare.unuse('sky');
  assert.ok(!bare.jobs);
  bare.use(calendar({dayLength:60}));
  await bare.start();
  const before = bare.calendar.timeOfDay;
  await runFrames(bare, 6);
  assert.notEqual(bare.calendar.timeOfDay, before);
  assert.equal(daylightOf(bare), bare.calendar.daylight);

} finally { await bare.dispose(); }
const ext = createEngine({...opts, streaming:true, threads:false});
try {
  assert.ok(ext.has('@streaming') && ext.usable('@streaming'));
  ext.use(terrain());
  await ext.start();
  await runFrames(ext, 8);
  assert.equal(ext.moduleStates.terrain, 'running');
  assert.ok(ext.terrain.chunks.size > 0);
} finally { await ext.dispose(); }
console.log('PASS service admission before install, independent calendar and streamed terrain');
