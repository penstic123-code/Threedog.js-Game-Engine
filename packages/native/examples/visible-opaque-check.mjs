// Hardware companion of visible-opaque-cpu-check. Fixed High, no time-based effects.
import '../src/register.js';
import assert from 'node:assert/strict';
const { createEngine, runFrames, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const { mergeGeometries } = await import('three/addons/utils/BufferGeometryUtils.js');
const e = createEngine({ width: 320, height: 192, headless: true, lights: false, autoExposure: false, batching: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', postBuffers: true, log: false } });
const { scene, camera, renderer: r } = e;
const wallMat = new T.MeshBasicMaterial({ color: 0x606060 });
wallMat.map = new T.DataTexture(new Uint8Array([210, 180, 180, 0]), 1, 1);
wallMat.map.needsUpdate = true;
const wall = new T.Mesh(new T.BufferGeometry().copy(new T.BoxGeometry(4, 4, .2)), wallMat);
const original = wall.geometry, geometries = new Set([original]);
wall.position.z = -5;
scene.add(wall);
const red = new T.MeshBasicMaterial({ color: 0xff0000 });
const boxes = Array.from({ length: 48 }, (_, i) => {
  const box = new T.Mesh(new T.BoxGeometry(.35, .35, .35), red);
  box.position.set((i % 8 - 3.5) * .38, (Math.floor(i / 8) - 2.5) * .38, -10);
  scene.add(box);
  return box;
});
camera.position.set(0, 0, 0);
camera.lookAt(0, 0, -1);
const step = async () => {
  await runFrames(e, 1);
  const f = r.frame.describe(true);
  assert.equal(f.memory.aliasViolations, 0);
  return { skipped: f.scene.resident.occluded, draws: f.scene.mainDraws, pixels: Buffer.from(r.readPixels()) };
};
try {
  await e.start();
  r.backend._stream.step = false;
  await runFrames(e, 20);
  const covered = await step();
  console.log('covered', covered.skipped, covered.draws);
  assert.ok(covered.skipped > 0, 'automatic coverage should remove hidden main-view draws');
  const report = r.frame.describe().scene.optimizations;
  assert.equal(report.services.rendering.occlusion.control, 'auto');
  assert.equal(report.paths.resident.evidence.occluded, covered.skipped);
  assert.equal(report.paths.ranges.evidence.coverageHidden, covered.skipped);
  assert.equal(report.paths.ranges.status, 'active');
  assert.ok(report.paths.resident.evidence.coverageTests >= covered.skipped);
  // Keep geometry identity, vertex count, index and pixels constant. Only
  // the binding changes. Neither transition may borrow the previous record.
  const position = original.attributes.position, replacement = position.clone();
  const rebind = async attr => {
    original.setAttribute('position', attr);
    const first = await step();
    assert.equal(first.skipped, 0, 'wait for the actual position binding');
    assert.ok(first.pixels.equals(covered.pixels));
    const ready = await step();
    assert.equal(ready.skipped, covered.skipped, 'coverage recovers on the bound attribute');
    assert.ok(ready.pixels.equals(covered.pixels));
  };
  try {
    await rebind(replacement);
    await rebind(position);
  } finally {
    original.setAttribute('position', position);
    replacement.dispose();
  }
  wallMat.alphaTest = .5;
  wallMat.needsUpdate = true;
  const cutout = await step();
  assert.equal(cutout.skipped, 0);
  assert.ok(!cutout.pixels.equals(covered.pixels));
  wallMat.alphaTest = 0;
  wallMat.needsUpdate = true;
  wall.position.x = 6;
  const moved = await step();
  assert.equal(moved.skipped, 0);
  assert.ok(!moved.pixels.equals(covered.pixels));
  wall.position.x = 0;
  wallMat.depthWrite = false;
  wallMat.needsUpdate = true;
  const open = await step();
  assert.equal(open.skipped, 0);
  wallMat.depthWrite = true;
  wallMat.needsUpdate = true;
  await runFrames(e, 3);
  const restored = await step();
  assert.ok(restored.skipped > 0);
  const pieces = Array.from({ length: 15 }, (_, i) => new T.BoxGeometry(.1,.1,.1).translate(i/8-1,2.2,0));
  const side = x => new T.BoxGeometry(1.55, 4, .2).translate(x, 0, 0);
  const joined = mergeGeometries([...pieces, original]).toNonIndexed();
  const doorway = mergeGeometries([...pieces, side(-1.225), side(1.225)]);
  geometries.add(joined); geometries.add(doorway);
  for (const piece of pieces) piece.dispose();
  const swap = async geometry => {
    wall.geometry = geometry;
    await runFrames(e, 4);
    return step();
  };
  const combined = await swap(joined), gap = await swap(doorway);
  assert.ok(combined.skipped > 0, 'merged non-indexed wall');
  assert.ok(!gap.pixels.equals(combined.pixels), 'opening reveals hidden geometry');
  // Use the same two MRT nodes as a temporal upscaler, without depending on
  // a vendor device. Run the same reveal with automatic coverage disabled.
  const mover = boxes[20], startX = mover.position.x;
  async function reveal() {
    wall.geometry = original;
    wall.position.x = 6;
    const demand = e.gfx.post.add({ name: 'coverageMotion', slot: 'hdr', needsBuffers: ['velocity'],
      node(c, { buffer }) {
        // Three creates a named attachment on first access. Inspect it
        // independently below and pass the original color through.
        buffer('velocity');
        return c;
      } });
    await runFrames(e, 5);
    wall.position.x = 0;
    await runFrames(e, 3);
    mover.position.x = startX + .08;
    const behind = await step();
    mover.position.x = startX + .12;
    wall.position.x = 6;
    const shown = await step();
    const target = e.quality.scenePass.renderTarget;
    const attachment = target.textures.findIndex(t => t.name === 'velocity');
    assert.ok(attachment > 0, JSON.stringify(e.quality.describe().postBuffers));
    const velocity = await r.readRenderTargetPixelsAsync(target, 0, 0, target.width, target.height, attachment);
    assert.ok(velocity.some((v, i) => i % 4 < 2 && (v & 0x7fff)), 'the revealed mesh has motion');
    mover.position.x = startX;
    wall.position.x = 0;
    demand.remove();
    return { behind, shown, velocity: Buffer.from(velocity.buffer, velocity.byteOffset, velocity.byteLength) };
  }
  const motion = await reveal();
  assert.equal(motion.behind.skipped, covered.skipped, 'stock motion and color share occlusion');
  e.gfx.occlusion.enabled = false;
  const reference = await reveal();
  assert.equal(reference.behind.skipped, 0);
  assert.ok(motion.behind.pixels.equals(reference.behind.pixels) && motion.shown.pixels.equals(reference.shown.pixels));
  assert.ok(motion.velocity.equals(reference.velocity), 'exact motion after reveal from behind the wall');
  assert.ok(gap.pixels.equals((await swap(doorway)).pixels), 'merged doorway agrees with ordinary rendering');
  assert.ok(combined.pixels.equals((await swap(joined)).pixels), 'combined hull agrees with ordinary rendering');
  const ref = await swap(original);
  assert.equal(r.frame.describe().scene.optimizations.services.rendering.occlusion.control, 'disabled');
  assert.equal(ref.skipped, 0);
  assert.ok(restored.pixels.equals(ref.pixels), 'same pixels as the full draw');
  assert.equal(ref.draws - restored.draws, restored.skipped);
  wall.position.x = 6;
  assert.ok((await step()).pixels.equals(moved.pixels), 'immediate reveal after movement');
  console.log('PASS automatic coverage, redraw, explicit bypass and exact pixels', { full: ref.draws, filtered: restored.draws });
} finally {
  for (const g of geometries) g.dispose();
  for (const box of boxes) box.geometry.dispose();
  wallMat.map.dispose(); wallMat.dispose(); red.dispose();
  await e.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.corruption + receipt.counts.error, 0);
assert.equal(receipt.liveHandles + receipt.outstanding.total + receipt.unreleasedAtShutdown.total, 0);
assert.equal(receipt.observed.deviceLost, false);
console.log('visible-opaque-check: ok', receipt.observed, receipt.counts);
