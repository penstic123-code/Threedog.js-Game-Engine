// Repeated key ranges must produce one edge per transition, independent of order.
import assert from 'node:assert/strict';
import { runFrames } from '../src/scripted.js';

async function capture(press, abort = false) {
  const keys = new Set(), frames = [], edges = [];
  let hooks = 0;
  function take() {
    if (abort === 'halt') throw Error('halt refused');
    hooks++;
    return { remove() { hooks--; } };
  }
  const engine = {
    input: {
      _scriptPress(code) {
        if (keys.has(code)) return null;
        keys.add(code); edges.push('+' + code);
        return () => { keys.delete(code); edges.push('-' + code); };
      },
    },
    _runtime: { halted: false },
    mod: { get(key) { assert.equal(key, 'halt'); return { take }; } },
    _step() { frames.push([...keys].sort().join(',')); },
    onFixed() { hooks++; return { remove() { hooks--; } }; },
  };
  try {
    await runFrames(engine, 6, { press, update() {}, sample() { if (abort) throw Error('abort'); } });
  } finally {
    assert.equal(keys.size, 0);
    assert.equal(hooks, 0);
  }
  return { frames, edges };
}
const expected = { frames: ['KeyN', 'KeyN', '', 'KeyN', 'KeyN', ''], edges: ['+KeyN', '-KeyN', '+KeyN', '-KeyN'] };
assert.deepEqual(await capture('KeyN:0-1,KeyN:3-4'), expected);
assert.deepEqual(await capture(['KeyN:3-4', 'KeyN:0-1']), expected);
assert.deepEqual(await capture('KeyN:0-2,KeyN:1-5,Space:1'), {
  frames: ['KeyN', 'KeyN,Space', 'KeyN', 'KeyN', 'KeyN', 'KeyN'], edges: ['+KeyN', '+Space', '-Space', '-KeyN'],
});
await assert.rejects(capture('KeyN:0-2', true), /abort/);
await assert.rejects(capture('KeyN:0-2', 'halt'), /halt refused/);
await assert.rejects(capture([null, 1]), /press/);
const writes = [];
let steps = 0;
const recorder = { _runtime: { halted: true }, _step() { steps++; }, writePng(file) { writes.push([steps, file]); } };
for (const invalid of [-1, 1.5, Infinity, NaN]) await assert.rejects(runFrames({ ...recorder, _closing: true }, invalid), /frames must be/);
await runFrames(recorder, 0);
await assert.rejects(runFrames({ ...recorder, _closing: true }, 3), /stopped after 0 of 3/);
for (const shot of [{ 0: 'x' }, { 4: 'x' }, { 1: 'x', 2: 'x' }, { 1: 'x', 2: './x' }, {}, []]) {
  await assert.rejects(runFrames(recorder, 3, { shot }), /runFrames shot/);
}
assert.equal(steps, 0);
await assert.rejects(runFrames({ ...recorder, _step() { this._closing = true; } }, 1, {
  shot: { 1: 'missing' },
}), /stopped before all requested shots/);
await runFrames(recorder, 3, { shot: { 1: 'first', 2: 'middle', 3: 'last' } });
await runFrames(recorder, 1, { shot: 'single' });
assert.deepEqual(writes, [[1, 'first'], [2, 'middle'], [3, 'last'], [4, 'single']]);
console.log('PASS repeated, reordered, overlapping, simultaneous and interrupted key schedules');
