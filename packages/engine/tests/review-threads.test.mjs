import test from 'node:test';
import assert from 'node:assert/strict';
import { Threads } from '../core/threads/Threads.js';
test('a local task sees only the setup messages preceding it, including async setup',async t=>{
  const pool=new Threads(false,8);t.after(()=>pool.dispose());
  const lane=pool.lane({name:'local',create:()=>{},local:()=>{
    let value;
    return async m=>{if(m.set){await Promise.resolve();value=m.set;}else return value;};
  }});
  lane.broadcast({set:1},'state');
  const first=lane.run({});
  lane.broadcast({set:2},'state');
  const second=lane.run({});
  lane.broadcast({set:3},'state');
  assert.deepEqual(await Promise.all([first,second,lane.run({})]),[1,2,3]);
});
test('a draining worker takes no new tasks and changes lanes when empty',async t=>{
  const pool=new Threads(1,8);t.after(()=>pool.dispose());
  const made=[];
  const create=()=>{const w={ids:[],postMessage(m){if(m.id)this.ids.push(m.id);},terminate(){}};made.push(w);return w;};
  const lane=(name,priority)=>pool.lane({name,priority,create,local:()=>()=>name});
  const a=lane('low',0),b=lane('high',10);
  const pending=a.run(1);
  assert.equal(await b.run(2),'high');
  const next=a.run(3);
  assert.equal(made[0].ids.length,1);
  assert.equal(await next,'low');
  made[0].onmessage({data:{id:made[0].ids[0],data:'done'}});
  assert.equal(await pending,'done');assert.equal(a.size,0);assert.equal(b.size,1);
});

test('a failed local factory rejects queued calls, then retries with the latest setup', async t => {
  const pool = new Threads(false, 4);
  t.after(() => pool.dispose());
  let builds = 0;
  const lane = pool.lane({ create: () => {}, local: () => {
    if (++builds === 1) throw Error('init failed');
    let state;
    return m => m.set ? (state = m.set) : state;
  } });
  lane.broadcast({ set: 1 }, 'state');
  const calls = [lane.run({}), lane.run({})];
  lane.broadcast({ set: 2 }, 'state');
  await Promise.all(calls.map(call => assert.rejects(call, /init failed/)));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await lane.run({}), 2);
  assert.equal(builds, 2);
});

test('a permanently local lane no longer claims a worker ahead of a healthy lane', async t => {
  const pool = new Threads(1, 4);
  t.after(() => pool.dispose());
  const make = (name, priority) => pool.lane({ name, priority, local: () => () => 'local', create: () => ({
    postMessage({ id }) { queueMicrotask(() => this.onmessage({ data: { id, data: 'worker' } })); },
    terminate() {},
  }) });
  const first = make('first', 2), next = make('next', 1);
  assert.equal(await first.run({}), 'worker');
  first.crash('test permanent fallback');
  const background = make('background', 0);
  assert.equal(await background.run({}), 'worker');
  assert.equal(await next.run({}), 'worker');
  assert.equal(background.size, 0);
  assert.equal(pool.describe().lanes.next.where, 'workers');
  assert.equal(await first.run({}), 'local');
  assert.equal(pool.used, 1);
});

test('decoder-only overflow has no reclaimable worker to poll', t => {
  const pool = new Threads(1, 4);
  t.after(() => pool.dispose());
  pool.decoder('draco');
  pool.decoder('ktx2');
  assert.equal(pool.used, 2);
  assert.equal(Boolean(pool._sweepTimer), false);
  pool.release('draco');
  assert.equal(pool.used, 1);
});

for (const cause of ['error', 'restart']) test(cause + ' with a failed worker replacement preserves task order and replays setup once', async t => {
  const pool = new Threads(1, 4);
  t.after(() => pool.dispose());
  const calls = [];
  let first;
  const lane = pool.lane({
    create() {
      if (first) throw Error('worker unavailable');
      return first = { postMessage() {}, terminate() {} };
    },
    local: () => msg => { calls.push(msg); return msg; },
  });
  lane.broadcast('initial', 'source');
  const results = [lane.run('task1'), lane.run('task2')];
  const moved = assert.rejects(lane.run('transferred', [new ArrayBuffer(8)]), { code: 'threads-transfer' });
  if (cause === 'error') first.onerror({ message: 'interrupted' });
  else lane.restart('updated', 'source');
  assert.deepEqual(await Promise.all(results), ['task1', 'task2']);
  await moved;
  assert.equal(await lane.run('task3'), 'task3');
  assert.deepEqual(calls, [cause === 'error' ? 'initial' : 'updated', 'task1', 'task2', 'task3']);
  assert.equal(lane.open, 0);
  assert.equal(pool.used, 0);
});

test('failure to replay setup on a replacement worker retires that worker and answers locally', async t => {
  const pool = new Threads(1, 4);
  t.after(() => pool.dispose());
  const workers = [], removed = [];
  const lane = pool.lane({
    create() {
      const number = workers.length;
      const worker = {
        postMessage(m) { if (number && !m.id) throw Error('replay rejected'); },
        terminate() { removed.push(number); },
      };
      workers.push(worker);
      return worker;
    },
    local() { let state; return msg => msg.setup ? (state = msg.setup) : state; },
  });
  lane.broadcast({ setup: 1 }, 'source');
  const reply = lane.run({});
  lane.restart({ setup: 2 }, 'source');
  assert.equal(await reply, 2);
  assert.deepEqual(removed, [0, 1]);
  assert.equal(pool.open, 0);
  assert.equal(pool.used, 0);
});

test('a healthy restart replays only the latest keyed setup before each retried task', async t => {
  const pool = new Threads(1, 4), messages = [];
  t.after(() => pool.dispose());
  let generation = 0;
  const lane = pool.lane({
    create() {
      const g = generation++;
      return {
        postMessage({ id, data }) {
          messages.push([g, data]);
          if (id) queueMicrotask(() => this.onmessage({ data: { id, data: g } }));
        },
        terminate() {},
      };
    },
    local: () => () => assert.fail('a healthy worker should answer'),
  });
  lane.broadcast('old', 'source');
  const pending = lane.run('first');
  lane.restart('new', 'source');
  assert.equal(await pending, 1);
  assert.equal(await lane.run('next'), 1);
  assert.deepEqual(messages, [[0,'old'], [0,'first'], [1,'new'], [1,'first'], [1,'next']]);
  assert.equal(lane.open, 0);
});
