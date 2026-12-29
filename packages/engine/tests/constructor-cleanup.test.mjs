import test from 'node:test';
import assert from 'node:assert/strict';
import { Scene, WebGPURenderer, Group } from 'three/webgpu';
import { Engine } from '../core/engine/Engine.js';

for (const stage of ['ui', 'services', 'owned', 'quality']) test('failed construction unwinds ' + stage + ' without releasing caller resources', () => {
  // Object construction only. No adapter, device, context or renderer.init().
  const canvas = { width: 100, height: 50, clientWidth: 100, clientHeight: 50, style: {} };
  const renderer = new WebGPURenderer({ canvas });
  const scene = new Scene(), game = new Group(), error = Error('setup');
  scene.add(game);
  const reset = renderer.info.autoReset, shader = renderer.debug.onShaderError;
  let instance, removed = 0, released = 0;
  renderer.dispose = () => { released++; };
  const host = {
    params: () => new URLSearchParams(), renderer: () => renderer,
    surface: { matches: () => false, ratio: () => 1 }, frames: { cancel() {} },
    ui: { create(e) {
      instance = e;
      if (stage === 'ui') throw error;
      return { root: { remove() { removed++; } }, _dispose() {} };
    } },
    services: { state() { throw error; } },
    reportSoft() {},
  };
  const quality = stage === 'quality' ? { preset: 'medium' } : undefined;
  assert.throws(() => new Engine({ host, renderer: stage === 'owned' ? 'webgpu' : renderer, scene, quality, lights: true, locale: 'en' }), e => e === error);
  if (quality) assert.equal(instance.gfx.quality.preset, quality.preset);
  assert.equal(instance.signal.aborted, true);
  assert.equal(removed, stage === 'ui' ? 0 : 1);
  assert.equal(released, stage === 'owned' ? 1 : 0);
  if (stage !== 'owned') assert.equal(renderer.info.autoReset, reset);
  assert.equal(renderer.debug.onShaderError, shader);
  assert.deepEqual(scene.children, [game]);
  assert.deepEqual(instance._disposeErrors, []);
});
