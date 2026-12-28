import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import '../packages/native/src/register.js';

const { SpotLight, PointLight, BoxGeometry, PointLightNode, SpotLightNode } = await import('three/webgpu');
const { NativeLighting } = await import('../packages/native/src/lighting.js');
const { Vegetation } = await import('../packages/engine/modules/vegetation/Vegetation.js');
const { ChunkManager } = await import('../packages/engine/modules/terrain/ChunkManager.js');

function plants() {
  const loads = new Map(), events = [];
  const terrain = Object.assign(Object.create(ChunkManager.prototype), {
    generator: { CHUNK: 32 }, chunks: new Map(), vgen: 0, lane: { broadcast() {} },
    _stream: { drop: () => events.push('drop') },
    _regrow: names => events.push(...names), _regrowNear: names => events.push(...names),
    setPlanter(p) { this.plants = p; }, watch() {},
  });
  const engine = { terrain, assets: { onSwap() {}, builder() {}, geometry(name) {
    const task = Promise.withResolvers();
    loads.set(name, task);
    return task.promise;
  } }, host: { fetch: async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(4) }),
    decodeImage: async () => ({ width: 1, height: 1, samples: [255, 0, 0, 255] }) } };
  const veg = new Vegetation(engine, {}, { track() {} });
  return { veg, loads, events };
}

for (const cancel of [true, false]) test('newer species survives late model, cancel=' + cancel, async () => {
  const { veg, loads, events } = plants();
  const old = veg.define('tree', { model: 'old' });
  if (cancel) old.remove();
  const geometry = new BoxGeometry();
  const next = veg.define('tree', cancel ? { geometry } : { model: 'next' });
  loads.get('next')?.resolve(geometry);
  await next.ready;
  loads.get('old').resolve(new BoxGeometry());
  await old.ready;
  assert.equal(veg.get('tree')?.source.geometry === geometry, true);
  assert.deepEqual(events, ['tree']);
});

test('density image refreshes only its species', async () => {
  const { veg, events } = plants();
  veg.define('tree', { geometry: new BoxGeometry() });
  veg.define('grass', { geometry: new BoxGeometry(), nearOnly: true, densityMap: { size: [4, 4], url: 'mask' } });
  const revision = veg.host.vgen;
  await Promise.all(veg._pending);
  assert.equal(veg.host.vgen, revision);
  assert.deepEqual(events, ['tree', 'grass', 'grass']);
});

for (const Light of [SpotLight, PointLight]) test('shadow slots preserve and reset projection and layers ' + Light.name, () => {
  const lighting = new NativeLighting({ analyticSlots: 1 });
  try {
    const a = new Light(), b = new Light();
    a.castShadow = b.castShadow = true;
    a._lightNode = b._lightNode = a.isSpotLight ? SpotLightNode : PointLightNode;
    a.shadow.camera.layers.set(3);
    if (a.isSpotLight) a.shadow.aspect = 1.7;
    const node = lighting.createNode([a]);
    const shadow = node.slots[0].light.shadow;
    for (const light of [a, b]) {
      node.setLights([light]);
      assert.equal(shadow.camera.layers.mask, light.shadow.camera.layers.mask);
      if (light.isSpotLight) assert.equal(shadow.aspect, light.shadow.aspect);
    }
  } finally { lighting.dispose(); }
});

test('weather state can load independently', async () => {
  const guard = registerHooks({ resolve(id, ctx, next) {
    if (/weatherDraw[.]js$|[./]particles[.]js$/.test(id)) assert.fail('weather state imports ' + id);
    return next(id, ctx);
  } });
  let weatherState;
  try { ({ weatherState } = await import('@threedog/kits/weather-state')); }
  finally { guard.deregister(); }
  const mod = weatherState({ types: { clear: {}, rain: { rain: 1 } } });
  let save;
  const measures = {};
  const bind = (key, read) => { measures[key] = read; return { remove() { delete measures[key]; } }; };
  const w = mod.install({ i18n: { set() {} }, events: { emit() {} }, audio: { condition: bind, measure: bind } }, { track() {}, saves: { define(k, s) { save = s; } } });
  w.set('rain', { seconds: 2 });
  mod.fixed(1);
  const snap = save.save();
  mod.fixed(1);
  save.load(snap);
  assert.equal(w.current.rain, 0.5);
  assert.equal(measures.rain(), 0.5);
  assert.ok(measures.weather(w.name));
});

test('combined weather retains both modules and routes drawing options', async () => {
  const { weather } = await import('@threedog/kits/open-world');
  const [state, draw] = weather({ start: 'clear', particles: 80 });
  assert.equal(state.name, 'weather');
  assert.equal(draw.name, 'weatherDraw');
  assert.deepEqual(state.options, { start: 'clear' });
  assert.deepEqual(draw.options, { particles: 80 });
});

test('cancellation silences only discarded model errors', async () => {
  const { veg, loads } = plants();
  const old = veg.define('tree', { model: 'discard' });
  old.remove();
  loads.get('discard').reject(new Error('late'));
  await old.ready;
  const live = veg.define('tree', { model: 'live' });
  loads.get('live').reject(new Error('missing'));
  await assert.rejects(live.ready, /missing/);
});
