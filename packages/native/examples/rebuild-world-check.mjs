// U4 through the same Native factory and frame stepping as ordinary Three.js projects.
import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';

const scene = new T.Scene(), orbit = new T.Group();
scene.background = new T.Color(0x111111);
const camera = new T.OrthographicCamera(-32, 32, 24, -24, 0.1, 64);
camera.position.y = 12;
camera.rotation.x = -Math.PI / 2;
orbit.add(camera);
scene.add(orbit);
const e = createEngine({ scene, camera, streaming: true, headless: true, width: 192, height: 144,
  warp: process.argv.includes('--warp'), frameGen: false, renderProfile: 'unlit-flat',
  quality: { preset: 'low', upscaler: 'off', ddgi: false, rt: false, log: false } });
const watch = object => {
  let disposed = 0;
  object.addEventListener('dispose', () => { disposed++; });
  return () => disposed;
};
const step = async () => { await runFrames(e, 1); await setImmediate(); };
async function until(description, predicate) {
  for (let i = 0; i < 120; i++) {
    if (predicate()) return;
    await step();
  }
  assert.ok(predicate(), description);
}
function minimal() {
  for (const name of ['players', 'cameras', 'control', 'saves', 'session', 'ops', 'data', 'dev', '_things'])
    assert.ok(e[name] == null, name);
}
const u4model = 'rebuild-u4-block';
const marker = () => new T.Mesh(new T.BoxGeometry(2, 2, 2), new T.MeshBasicMaterial({ color: 0xe03d32 }));
const destination = [300, 12, 0];
const at = (x, build, options = {}) => e.stream.add({ position: [x, 0, 0], build, ...options });
try {
  minimal();
  assert.equal(e.camera, camera);
  assert.equal(e.scene, scene);
  e.stream.radius = 8;
  e.assets.manifest({ models: { [u4model]: { build: marker, preload: true } } });
  const copy = x => {
    const root = e.assets.modelNow(u4model);
    assert.ok(root, 'preloaded model must be available synchronously');
    root.position.x = x;
    return root;
  };
  const near = at(0, () => copy(0)), outer = at(26, () => copy(26));
  await e.start();
  await until('the unmodified wide view demands both blocks', () => near.built && outer.built);
  const a = near.object.getObjectByProperty('isMesh', true), b = outer.object.getObjectByProperty('isMesh', true);
  assert.notEqual(near.object, outer.object);
  assert.equal(a.geometry, b.geometry);
  assert.equal(a.material, b.material);
  const disposedGeometry = watch(a.geometry), disposedMaterial = watch(a.material);
  assert.equal(e.assets._users(u4model), 2);
  e.assets.release(u4model);
  await step();
  const pixels = e.renderer.readPixels();
  assert.ok(new Set(new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4)).size > 1);
  camera.zoom = 5;
  camera.updateProjectionMatrix();
  await until('zoom removes demand for the outer block', () => !outer.built);
  assert.equal(near.object.parent, scene);
  assert.equal(e.assets._users(u4model), 1);
  assert.deepEqual([disposedGeometry(), disposedMaterial()], [0, 0]);
  near.remove();
  outer.remove();
  assert.equal(e.assets._users(u4model), 0);
  assert.deepEqual([disposedGeometry(), disposedMaterial()], [1, 1]);

  // Sparse distant content and changing demand with a stationary source.
  const stream = e.stream;
  for (const bad of [0, NaN, -1, Infinity]) assert.throws(() => { stream.cellSize = bad; }, { code: 'stream-option' });
  assert.throws(() => stream.addSource([0, 0, 0], { radius: NaN }), { code: 'stream-option' });
  assert.throws(() => stream.addSource([0, 0, 0], { cover: -1 }), /cover is a number of meters/);
  await assert.rejects(stream.teleport([0, 0, 0], { timeout: NaN, move() {} }), { code: 'stream-option' });
  const remote = stream.addSource([1200, 0, 0], { radius: 1 });
  const block = at(1210, () => new T.Group(), { distance: 120 });
  await until('a small stationary request settled', () => remote.ready);
  assert.equal(block.built, false);
  remote.radius = 30;
  assert.equal(remote.ready, false);
  await until('changing radius alone requests new content', () => block.built && remote.ready);
  assert.throws(() => { remote.cover = Infinity; }, { code: 'stream-option' });
  assert.throws(() => remote.at([NaN, 0, 0]));
  assert.equal(remote.sync().x, 1200);
  remote.remove();
  await assert.rejects(remote.whenReady, { code: 'stream-removed' });
  await until('a removed source releases the distant block', () => !block.built);
  const map = stream.cells, get = map.get;
  let probes = 0;
  map.get = function (key) { assert.ok(++probes < 100, 'must not scan a huge empty grid'); return get.call(this, key); };
  stream.cellSize = 1;
  const wide = stream.addSource([0, 0, 0], { cover: 500000 });
  await until('sparse wide source loads the block', () => block.built && wide.ready);
  delete map.get;
  const table = stream.standIns, matrix = new T.Matrix4();
  const stand = table.add({ model: u4model, matrix, resident: () => 'built', place: m => m });
  const stamp = stand.member.cell.version;
  table.groundChanged({ x0: -500000, x1: 500000, z0: -500000, z1: 500000 });
  assert.ok(stand.member.cell.version > stamp);
  stand.remove(); stand.move(matrix);
  assert.equal(table.cells.size, 0);
  console.log('sparse 1 m grid, 500 km radius, empty cell probes:', probes);
  wide.remove(); block.remove(); stream.cellSize = 64;

  // A project-owned parent moves the active camera. A blocked destination leaves the parent still.
  const tripGate = Promise.withResolvers();
  let destinationRequested = false, moves = 0, destinationEnded = false;
  const dest = at(300, () => { destinationRequested = true; return tripGate.promise; });
  await assert.rejects(e.stream.teleport(destination), { code: 'stream-option' });
  const trip = e.stream.teleport(destination, { radius: 16, move(p) { moves++; orbit.position.x = p[0]; } });
  trip.then(() => { destinationEnded = true; }, () => { destinationEnded = true; });
  await until('explicit destination starts loading', () => destinationRequested);
  assert.equal(moves, 0);
  assert.equal(orbit.position.x, 0);
  tripGate.resolve(new T.Group());
  await until('teleport settled', () => destinationEnded);
  await trip;
  assert.equal(moves, 1);
  assert.equal(dest.object.parent, scene);
  await step();
  assert.equal(e.view.focus.x, destination[0]);
  assert.equal(dest.built, true, 'the live camera holds the destination after the trip source goes away');
  dest.remove();

  // Demand leaves and returns before the first asynchronous build arrives.
  const oldGate = Promise.withResolvers(), stale = marker(), fresh = new T.Group();
  let attempts = 0, staleAttached = 0;
  const staleDisposed = watch(stale.geometry);
  stale.addEventListener('added', () => { staleAttached++; });
  const retry = at(300, () => (++attempts === 1 ? oldGate.promise : fresh));
  await until('first attempt started', () => attempts === 1);
  orbit.position.x = 800;
  await step();
  assert.equal(e.stream.stats.queued, 0);
  orbit.position.x = 300;
  await until('the same handle rebuilt in the new demand', () => retry.object === fresh);
  oldGate.resolve(stale);
  await until('the obsolete result was reclaimed', () => staleDisposed() === 1);
  assert.equal(staleAttached, 0);
  assert.equal(retry.object, fresh);
  assert.equal(stale.parent, null);

  // Changing the scene retires that scene's work and keeps the borrowed tree itself intact.
  const swapGate = Promise.withResolvers(), swapResult = marker();
  let swapRequested = false, rejectedMove = 0, customDisposals = 0;
  const swapDisposed = watch(swapResult.geometry);
  const swap = at(600, () => { swapRequested = true; return swapGate.promise; }, { dispose(obj) {
    customDisposals++;
    e.remove(obj);
  } });
  const rejected = assert.rejects(
    e.stream.teleport([600, 12, 0], { move() { rejectedMove++; } }),
    { code: 'stream-removed' },
  );
  await until('the old scene has a pending trip', () => swapRequested);
  const next = new T.Scene(), nextCamera = camera.clone();
  e.scene = next;
  e.camera = nextCamera;
  await rejected;
  assert.equal(rejectedMove, 0);
  assert.equal(orbit.parent, scene);
  assert.equal(fresh.parent, null);
  swapGate.resolve(swapResult);
  await until('late result from outgoing scene was reclaimed', () => swapDisposed() === 1);
  assert.equal(customDisposals, 1);
  assert.equal(swap.built, false);
  assert.equal(swapResult.parent, null);
  assert.equal(e.stream.stats.queued, 0);

  // Results from work still in flight on shutdown never need an extra frame to be freed.
  const shutdownGate = Promise.withResolvers(), shutdownResult = marker();
  let requestedOnShutdown = false, attachedAfterShutdown = 0;
  const shutdownDisposed = watch(shutdownResult.geometry);
  shutdownResult.addEventListener('added', () => { attachedAfterShutdown++; });
  const mounted = at(0, () => new T.Group());
  at(0, () => { requestedOnShutdown = true; return shutdownGate.promise; });
  await until('the new scene has built and pending entries', () => mounted.built && requestedOnShutdown);
  const attached = mounted.object;
  minimal();
  await e.dispose();
  shutdownGate.resolve(shutdownResult);
  await setImmediate();
  assert.equal(shutdownDisposed(), 1);
  assert.equal(attached.parent, null);
  assert.equal(shutdownResult.parent, null);
  assert.equal(attachedAfterShutdown, 0);
  assert.equal(e.stream.stats.queued, 0);
} finally {
  await e.dispose();
}
console.log('PASS U4 direct Three view, zoom demand, shared model leases, explicit teleport, stale result disposal and scene lifetime');

