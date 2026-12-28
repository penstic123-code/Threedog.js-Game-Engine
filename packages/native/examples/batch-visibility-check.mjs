// A static model larger than a single verification slice. Changes through
// developer tools and their undo must be visible in the next rendered frame.
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';
const e = createEngine({ width: 320, height: 180, headless: true, tools: true,
  quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false, log: false }, renderProfile: 'unlit-flat' });
const room = new T.Group(), geometry = new T.BoxGeometry(), red = new T.MeshBasicMaterial({ color: 0xff0000 });
const tile = new T.Mesh(geometry, red);
room.add(tile);
for (let i = 0; i < 2000; i++) {
  const mesh = new T.Mesh(geometry, red);
  mesh.position.x = 20 + i;
  room.add(mesh);
}
try {
  e.camera.position.set(0, 0, 4);
  e.camera.lookAt(0, 0, 0);
  e.scene.background = new T.Color(0);
  e.add(room, { owner: 'level' });
  await e.start();
  const batch = e.gfx.batching;
  async function center() {
    await e.dev.step(1 / 60);
    const i = (90 * 320 + 160) * 4;
    return e.renderer.readPixels()[i];
  }
  assert.equal(await center(), 255);
  for (let i = 0; i < 10; i++) await center();
  assert.ok(batch.of(tile).length);
  // Unannounced Three writes use the bounded verification sweep.
  tile.visible = false;
  let delay = 0;
  while (await center() && ++delay < 12) {}
  assert.ok(delay < 12);
  console.log('direct write, stale frames', delay);
  tile.visible = true;
  batch.refresh(room);
  assert.equal(await center(), 255);
  const neighbor = room.children[1];
  for (const mode of ['patch', 'key', 'refresh']) {
    const originalBatch = batch.of(neighbor)[0].mesh;
    const hold = mode === 'patch' ? e.dev.override('visibility', tile, { visible: false })
      : mode === 'key' ? e.dev.override('visibility', tile, 'visible', false) : null;
    if (!hold) { tile.visible = false; batch.refresh(room); }
    assert.equal(await center(), 0, mode + ' hide');
    if (hold) hold.remove();
    else { tile.visible = true; batch.refresh(room); }
    assert.equal(await center(), 255, mode + ' restore');
    assert.ok(batch.of(tile).length, mode + ' rejoined');
    if (hold) assert.ok(batch.of(neighbor)[0].mesh === originalBatch, 'unaffected batch survives');
    console.log('passed', mode);
  }
  const hidden = e.dev.override('hidden', tile, { visible: false });
  e.dev.override('shown', tile, 'visible', true);
  assert.equal(await center(), 255);
  e.dev.clear('shown');
  assert.equal(await center(), 0);
  hidden.remove();
  assert.equal(await center(), 255);
  const green = new T.MeshBasicMaterial({ color: 0x00ff00 });
  const swap = e.dev.override('paint', tile, 'material', green);
  try {
    assert.equal(await center(), 0);
    const i = (90 * 320 + 160) * 4;
    assert.equal(e.renderer.readPixels()[i + 1], 255);
  } finally { swap.remove(); green.dispose(); }
  assert.equal(await center(), 255);
  assert.ok(batch.of(tile).length);
  console.log('passed stacked visibility, clear and material restore');
} finally {
  e.scene.remove(room);
  geometry.dispose();
  red.dispose();
  await e.dispose();
}
