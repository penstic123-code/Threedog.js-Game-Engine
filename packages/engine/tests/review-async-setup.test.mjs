import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { serve } from '../core/threads/threadServe.js';
import { Audio } from '../core/audio/Audio.js';
import { Stacks } from '../core/ops/stacks.js';

test('a worker task cannot overtake the last of three queued asynchronous broadcasts', async t => {
  const replies = [], gates = [], previous = Object.getOwnPropertyDescriptor(globalThis, 'self');
  Object.defineProperty(globalThis, 'self', { configurable: true, value: { postMessage: m => replies.push(m) } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'self', previous); else delete globalThis.self; });
  let value = 0;
  serve(async n => {
    if (n) {
      await new Promise(resolve => gates.push(resolve));
      value = n;
    }
    return value;
  });
  const send = (id, data) => self.onmessage({ data: { id, data } });
  for (const n of [1, 2, 3]) send(0, n);
  gates.shift()(); await turn();
  send(1, 0);
  gates.shift()(); await turn();
  gates.shift()(); await turn();
  assert.deepEqual(replies, [{ id: 1, data: 3 }]);
});

function audioFixture() {
  const events = [];
  const makeGain = () => ({
    gain: { value: 1, cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
    outputs: new Set(),
    connect(node) { this.outputs.add(node); return node; },
    disconnect(node) { if (node) this.outputs.delete(node); else this.outputs.clear(); },
  });
  const ctx = {
    state: 'running', currentTime: 0, sampleRate: 10, destination: {}, createGain: makeGain,
    addEventListener() {}, createBuffer: () => ({ copyToChannel() {} }), close: async () => {},
  };
  const engine = {
    host: { page: { listen() {} }, audioContext: () => ctx }, events: { emit: k => events.push(k) },
    gfx: { quality: { shareOf: () => 1 } }, _runtime: { release() {} }, assets: { entries: new Map() },
  };
  engine.mod = new Stacks(engine);
  const audio = new Audio(engine, { sounds: { step: { cooldown: 1 } } });
  return { engine, audio, ctx, events };
}

test('an invalid node registered before audio unlock does not poison the bus or block ready', () => {
  const { audio, ctx, events } = audioFixture();
  const first = ctx.createGain(), last = ctx.createGain();
  audio.addNode('sfx', () => first);
  const bad = audio.addNode('sfx', () => ({ connect() { throw Error('no outputs'); } }));
  audio.addNode('sfx', () => last);
  audio._init();
  assert.deepEqual(events, ['audio:ready']);
  assert.equal(audio._inserts.length, 2);
  bad.remove();
  assert.ok(first.outputs.has(last));
  assert.ok(last.outputs.has(audio._tails.sfx));
  audio.dispose();
});

test('a failed synth leaves no active voice or cooldown that would suppress a retry', () => {
  const { audio, engine } = audioFixture();
  const opts = { build() { throw Error('synth failed'); } };
  engine.assets.entries.set('step', { type: 'sound', opts });
  audio._init();
  assert.throws(() => audio.playSfx('step'), /synth failed/);
  assert.equal(audio.info.active, 0);
  opts.build = () => 1;
  assert.ok(audio.playSfx('step')?.playing);
  audio.dispose();
});

test('audio measures ignore prototype members as comparisons', () => {
  const { audio } = audioFixture();
  audio.measure('wind', () => 0.6);
  assert.equal(audio.matches({ wind: { constructor: 1 } }), false);
  assert.equal(audio.matches({ wind: { gt: 0.5 } }), true);
});
