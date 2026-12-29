// Inspect the uniforms of the actual TSL passes without creating a GPU device.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import '../src/register.js';
const { getCurrentStack, setCurrentStack } = await import('three/tsl');
const { PerspectiveCamera } = await import('three/webgpu');
const { createDDGI, DDGI_CASCADES } = await import('../src/wheels/ddgi.js');

function schedule(t, level) {
  const camera = new PerspectiveCamera(), probes = createDDGI();
  probes.setLevel(level);
  t.after(() => probes.dispose());
  let view = 0, pending, fail = false;
  const backend = { _storageReadIndex: () => ++view };
  const submitted = [];
  function compute(pass) {
    const stack = getCurrentStack();
    let uniforms;
    try {
      setCurrentStack({ addToStack(node) { uniforms = node.args.u; } });
      pass.computeNode.shaderNode.jsFunc();
    } finally { setCurrentStack(stack); }
    const pair = [uniforms.batch.value, uniforms.clearFlag.value];
    if (pass.name === 'ddgi.trace') { pending = pair; return; }
    assert.deepEqual(pair, pending);
    if (fail) { fail = false; throw Error('injected update failure'); }
    submitted.push(pair);
  }
  const tick = () => probes.update({ backend, compute }, camera);
  return { probes, submitted, tick, failNext() { fail = true; } };
}

// In steady state the two outer cascades have one quarter of their cells
// addressed per batch. A complete relight must visit all four phases.
function checkRelight(submitted) {
  const reseeds = submitted.filter(([, flag]) => flag === 2);
  assert.equal(reseeds.length, 4);
  assert.deepEqual(reseeds.map(([batch]) => batch).sort(), [0, 1, 2, 3].map(i => DDGI_CASCADES + i));
}

test('local lighting change across warmup and half-rate updates', t => {
  const { probes, submitted, tick } = schedule(t, 'low');
  for (let i = 0; i < 8; i++) tick();
  assert.deepEqual(submitted.map(([batch]) => batch), [2, 1, 0, 2, 1, 0, 2, 1]);
  probes.relight();
  for (let i = 0; i < 9; i++) tick();
  checkRelight(submitted);
  assert.equal(submitted.at(-1)[1], 0);
});

test('a failed update cannot consume a steady relight phase', t => {
  const { probes, submitted, tick, failNext } = schedule(t, 'medium');
  for (let i = 0; i < 11; i++) tick();
  probes.relight();
  tick();
  failNext();
  assert.throws(tick, /injected update failure/);
  for (let i = 0; i < 4; i++) tick();
  checkRelight(submitted);
  probes.relight();
  probes.clear();
  for (let i = 0; i < 4; i++) tick();
  assert.deepEqual(submitted.slice(-4).map(([, flag]) => flag), [1, 1, 1, 0]);
});
