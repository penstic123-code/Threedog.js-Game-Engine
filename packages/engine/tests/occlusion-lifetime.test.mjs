import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Mesh, Scene, PerspectiveCamera, DirectionalLight } from 'three/webgpu';
import { createViewSwapBus } from '../core/engine/viewSwap.js';
import '../core/scene/sceneDelta.js';
import { Occlusion } from '../render/occlusion.js';
import { RESERVED_LAYERS } from '../render/layers.js';

function rig(t, backend = {}) {
  const event = () => ({ remove() {} });
  const e = { camera: new PerspectiveCamera(), scene: new Scene(), renderer: { backend }, events: { on: event }, onBeforeDraw: event };
  const bus = e._viewSwap = createViewSwapBus(e);
  const swap = (kind, value) => bus.runSwap(kind, e[kind], value, { validate() {}, commitCore() { e[kind] = value; } });
  const stop = new AbortController();
  e.signal = stop.signal;
  const m = new Mesh();
  e.scene.add(m);
  const c = new Occlusion(e);
  c.watch([m]);
  c.enabled = true;
  const [it] = c._items;
  t.after(() => { stop.abort(); c.dispose(); });
  return { e, c, it, m, swap, stop };
}

test('scene publication moves query boxes, clears hidden state and returns shadow masks', t => {
  const { e, c, it, m, swap } = rig(t);
  const old = e.scene, sun = new DirectionalLight();
  sun.castShadow = true;
  old.add(sun);
  const before = sun.shadow.camera.layers.mask;
  c._frame();
  assert.notEqual(sun.shadow.camera.layers.mask, before);
  c._hide(it);
  assert.equal(m.layers.test(e.camera.layers), false);
  swap('scene', new Scene());
  assert.equal(c._root.parent, e.scene);
  assert.equal(old.children.includes(c._root), false);
  assert.equal(sun.shadow.camera.layers.mask, before);
  assert.equal(m.layers.test(e.camera.layers), true);
  c.dispose();
  swap('scene', old);
  assert.equal(c._root.parent, null);
});

test('a new view cannot inherit the previous camera’s result or leave its query layer set', t => {
  const { e, c, it, m, swap } = rig(t);
  const old = e.camera;
  c._frame();
  c._hide(it);
  swap('camera', new PerspectiveCamera());
  assert.equal(m.layers.test(e.camera.layers), true);
  assert.equal(old.layers.isEnabled(RESERVED_LAYERS.occlusionBox), false);
});

test('custom visibility stays in force for other cameras and survives removal', t => {
  const { c, it, m, e } = rig(t);
  const special = new PerspectiveCamera();
  const original = m.layers.test = other => other !== special.layers;
  c._hide(it);
  assert.equal(m.layers.test(e.camera.layers), false);
  assert.equal(m.layers.test(special.layers), false);
  c._show(it);
  assert.equal(m.layers.test, original);
  c._hide(it);
  const later = m.layers.test = () => false;
  c._show(it);
  assert.equal(m.layers.test, later);
});

test('browser readback wrapper is scoped to the engine, and Native has its own backend', async t => {
  const read = async () => { throw new DOMException('cancelled', 'AbortError'); };
  const backend = { isWebGPUBackend: true, resolveOccludedAsync: read };
  const native = { ...backend, isNativeBackend: true };
  rig(t, native);
  const { stop } = rig(t, backend);
  await backend.resolveOccludedAsync();
  stop.abort();
  assert.equal(backend.resolveOccludedAsync, read);
  assert.equal(native.resolveOccludedAsync, read);
});
