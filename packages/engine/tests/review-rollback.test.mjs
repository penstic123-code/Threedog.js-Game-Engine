import test from 'node:test';
import assert from 'node:assert/strict';
import { DROPPED, runSections } from '../core/base/sections.js';
import { Ops } from '../core/ops/Ops.js';
import { Wraps } from '../core/ops/wrap.js';
import { createLeaseRegistry } from '../core/base/lease.js';

test('writes discovered during commit unwind in order and dropped sections relinquish theirs', () => {
  const log = [], error = new Error('late');
  const sections = ['first', 'dropped', 'failed'].map(name => ({ s: {
    undo: () => () => log.push(name),
    commit(d, c, addUndo) {
      addUndo(() => log.push(name + ':a'));
      addUndo(() => log.push(name + ':b'));
      if (name === 'dropped') return DROPPED;
      if (name === 'failed') throw error;
    },
  } }));
  assert.throws(() => runSections(sections, {}), e => e === error);
  assert.deepEqual(log, ['failed:b', 'failed:a', 'failed', 'first:b', 'first:a', 'first']);
});

test('cancel errors leave the original failure, rollback and other cancels intact', () => {
  const log = [], error = new Error('commit');
  const entries = [
    { commit() {}, undo: () => () => log.push('undo') },
    { commit() { throw error; } },
    { cancel() { log.push('cancel'); } },
    { cancel() { throw new Error('cleanup'); } },
  ];
  assert.throws(() => runSections(entries.map(s => ({ s })), {}), e => e === error);
  assert.deepEqual(log, ['cancel', 'undo']);
});
test('a sync prepare can defer commit until a dependency settles', async () => {
  let ready = false, seen;
  await runSections([{ s: { waitFor: () => ready ? [] : [Promise.resolve().then(() => { ready = true; })], commit() { seen = ready; } } }], {});
  assert.equal(seen, true);
});
test('allow unwinds on a throwing then getter and adopts a plain thenable only once', async () => {
  const ops = { _allowDepth: 0, revision: 0, allow: Ops.prototype.allow };
  assert.throws(() => ops.allow(() => ({ get then() { throw Error('getter'); } })), /getter/);
  assert.equal(ops._allowDepth, 0);
  let read = 0;
  assert.equal(await ops.allow(() => ({ get then() { read++; return resolve => resolve(7); } })), 7);
  assert.deepEqual([read, ops.revision, ops._allowDepth], [1, 2, 0]);
  assert.equal(ops.allow(() => 3), 3);
});
test('invalid and throwing offer iterators cannot hide another op', () => {
  const defs = [{name:'broken', offers:()=>({})}, {name:'iter', *offers(){ yield {}; throw Error('end'); }}, {name:'ok'}];
  const list = Ops.prototype.list.call({defs, _ctx:()=>({}), can:()=>({ok:true})}, {available:true});
  assert.deepEqual(list.map(x => x.code ?? x.name), ['offersFailed','offersFailed','ok']);
});
test('failed wrap never installs a phantom registration', () => {
  const w = new Wraps({}), target = Object.freeze({ get() { return 1; } });
  for (let i = 0; i < 2; i++) assert.throws(() => w.wrap(target, 'get', () => 2));
  assert.equal(w._map.size, 0);
});
for (const hook of [false,true]) test('lease teardown drains after an error, hook=' + hook, () => {
  const reg = createLeaseRegistry(hook ? { onRelease: r => r.dispose() } : {});
  let released = 0;
  const a = reg.acquireOwner(), b = reg.acquireOwner(), shared = {dispose(){ released++; }};
  reg.retain(a, {dispose(){ throw Error('broken'); }});
  reg.retain(a, {dispose(){ released++; }});
  reg.retain(a, shared); reg.retain(b, shared);
  assert.throws(() => reg.releaseOwner(a), /broken/);
  reg.releaseOwner(a); assert.equal(released, 1);
  reg.releaseOwner(b); assert.equal(released, 2);
});

test('rollback adopts a foreign thenable, tolerates null rejection and preserves the cause', async () => {
  const cause = Error('commit');
  let ran = false;
  const s = { undo: () => () => ({ then(resolve,reject) { ran = true; reject(null); } }), commit() { throw cause; } };
  await assert.rejects(async () => runSections([{s}],{}), e=>e===cause);
  assert.equal(ran,true);
  assert.deepEqual(cause.notRestored,[null]);
});
test('later wait failure observes earlier rejections and aborts without committing', async () => {
  const cause=Error('later'), log=[];
  const entries=[{s:{waitFor:()=>Promise.reject(Error('earlier')),cancel:()=>log.push(1)}},
    {s:{waitFor(){throw cause}, cancel:()=>log.push(2)}}];
  assert.throws(()=>runSections(entries,{}),e=>e===cause);
  assert.deepEqual(log,[2,1]);
  await new Promise(resolve=>setImmediate(resolve));
});
