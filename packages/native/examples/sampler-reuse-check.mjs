// Exercise the same sampler path as uploads and replay guards, without a device.
import '../src/register.js';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
const T = await import('three');
const { default: Backend } = await import('../src/NativeBackend.js');
const backend = Object.create(Backend.prototype);
let lookups = 0;
const state = {};
backend.get = () => state;
backend._samplers = { get(key) { ++lookups; return key; } };
backend._texReallocGen = 3;
backend._materialAnisotropy = 4;
backend._lodBias = 0;
const tex = new T.Texture();
const b = { texture: tex };
const first = backend.updateSampler(b);
let start = performance.now();
for (let i = 0; i < 300000; i++) {
  tex.needsUpdate = true;
  backend.updateSampler(b);
  backend._resolveSampler(b, true);
}
console.log('300000 update/check pairs (ms)', (performance.now() - start).toFixed(2), 'descriptor lookups', lookups);
assert.equal(lookups, 1);
const change = mutate => {
  const old = state.sampler;
  mutate();
  const expected = backend._resolveSampler(b, true);
  assert.notEqual(expected, old);
  assert.equal(state.sampler, old, 'guard may not mutate the live binding');
  assert.equal(backend.updateSampler(b), expected);
  assert.equal(state.sampler, expected);
  assert.equal(state.samplerGen, backend._texReallocGen);
};
assert.equal(state.sampler, first);
change(() => { tex.wrapS = T.RepeatWrapping; });
change(() => { backend.materialAnisotropy = 8; });
change(() => { backend.textureLodBias = -1; });
change(() => { tex.magFilter = T.NearestFilter; });
change(() => { b.texture = new T.DepthTexture(32,32); });
change(() => { b.texture.compareFunction = T.LessCompare; b.textureNode = { isSampleCompare: () => true }; });
change(() => { b.textureNode = null; });
console.log('sampler reuse OK');
