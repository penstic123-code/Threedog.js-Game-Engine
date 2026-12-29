import test from 'node:test';
import assert from 'node:assert/strict';
import {Time} from '../core/time/time.js';
import {spawnSync} from 'node:child_process';
const clock = () => new Time({mod:{define:()=>({point:{}})}, _runtime:{adopt:()=>false,release(){}}});
test('a failed speed definition leaves its saved clock available for a retry', () => {
  const t = clock();
  t._load({ channels: { late: 13 } });
  const define = t.engine.mod.define;
  t.engine.mod.define = () => { throw Error('busy'); };
  assert.throws(() => t.channel('late'), /busy/);
  assert.equal(t.channels().includes('late'), false);
  t.engine.mod.define = define;
  t.channel('late');
  assert.equal(t.now('late'), 13);
  assert.equal(t._fireOrder().filter(n => n === 'late').length, 1);
});
test('releasing a listener twice leaves a newer registration of the same function', () => {
  const t = clock();
  t.scale = () => 1;
  let n = 0;
  const fn = () => n++;
  const a = t.onMove(fn);
  a.remove();
  t.onMove(fn);
  a.remove();
  t._endStep();
  assert.equal(n, 1);
});
test('a timer with no callback cannot erase an existing cooldown', () => {
  const t = clock();
  t.after(10, 'ready', { name: 'stun' });
  for (const bad of [null, '', 5]) assert.throws(() => t.after(2, bad, { name: 'stun' }), /time-interval/);
  assert.equal(t.left('stun'), 10);
  assert.equal(t.size, 1);
});
test('skip releases input and freeze when a transition fails synchronously', async () => {
  const t = clock(), e = t.engine;
  let active = 0;
  const hold = () => { active++; return { remove() { active--; } }; };
  Object.assign(e, { input: { pushOwn: hold }, events: { on: hold }, usable: () => true,
    flow: { transition() { throw Error('busy'); } } });
  t.freeze = hold;
  assert.throws(() => t.skip({ seconds: 1, fade: 1 }), /busy/);
  assert.equal(active, 0);
  e.flow.transition = () => Promise.reject(Error('later'));
  await assert.rejects(t.skip({ seconds: 1, fade: 1 }), /later/);
  assert.equal(active, 0);
  t.freeze = () => { throw Error('freeze'); };
  assert.throws(() => t.skip({ seconds: 1 }), /freeze/);
  assert.equal(active, 0);
  assert.equal(t._skipping, false);
});
test('a due callback replaces a later timer even inside nested delivery', () => {
  const t=clock(), calls=[];
  t.after(1,()=>{ t.after(0,()=>t.after(2,()=>calls.push('fresh'),{name:'B'})); t._runTimers(); });
  t.after(1,()=>calls.push('old'),{name:'B'});
  t._ch.get('calendar').now=1; t._runTimers();
  assert.deepEqual(calls,[]);
  assert.throws(()=>t.after(2,()=>{}, {channel:'absent',name:'B'}));
  assert.equal(t.left('B'),2);
  t._ch.get('calendar').now=3; t._runTimers();
  assert.deepEqual(calls,['fresh']);
});
test('pending and restored channel times use own keys only',()=>{
  const t=clock(); t.channel('constructor');
  assert.equal(t.now('constructor'),0);
  t._load({channels:{['__proto__']:5,constructor:6}});
  t.channel('__proto__');
  assert.equal(t.now('__proto__'),5);
  assert.equal(t.now('constructor'),6);
  t._load({channels:{}}); assert.equal(t.now('constructor'),0);
});
test('extreme count arithmetic and interleaved skip debt stay bounded',()=>{
  const code = `
    import {Time} from '${new URL('../core/time/time.js',import.meta.url).href}';
    const t=(${clock})(); t.scale=()=>1;
    const n=t._owed({due:.0001,every:.0001},1e12,100);
    if(n!==100) throw Error('bad cap');
    const calls=[]; t.every(.1,()=>calls.push(1)); t.every(.1,()=>calls.push(2));
    t._ch.get('calendar').now=1;
    t._catchUpCounts(4);
    if(calls.join()!=='1,2,1,2') throw Error('bad order or unbounded debt '+calls);
    t._catchUpCounts(4);
    if(calls.join()!=='1,2,1,2,1,2,1,2') throw Error('lost debt');
  `;
  const r=spawnSync(process.execPath,['--input-type=module','-e',code],{timeout:3500,windowsHide:true,encoding:'utf8'});
  assert.equal(r.status,0,r.error?.message??r.stderr);
});
test('rebasing preserves tie order, channel boundaries and repeat heaps',()=>{
  const t=clock(),q=t._q;
  const list=[3,1,2,1,4,2].map((due,i)=>({due,ch:'real',every:i===5?1:0}));
  for(const timer of list) q.add(timer);
  q.add({ch:'calendar',due:8});
  for(const delta of [-1,6,-5]) t._rebaseTimers('real',delta);
  assert.equal(q.size,7);
  assert.equal(q.nextCut('calendar'),8);
  assert.equal(q.topCount('real'),list[5]);
  const due=[];q.takeDue('real',2,due,false);
  assert.deepEqual(due,[list[1],list[3],list[2]]);
  assert.equal(q.nextCut('real'),3);
});
