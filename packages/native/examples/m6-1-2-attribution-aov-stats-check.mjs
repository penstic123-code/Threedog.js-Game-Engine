// M6-1 & M6-2 verification:
// M6-1: Opaque same-frame object/instance/batch ID attribution + restart-free single-frame AOV capture
//       (with M1 aliasMode="off" isolation preserved and zero tick/RNG/exposure history advancement) + depth16unorm decode.
// M6-2: Noise-tolerant region stats + localized-defect detector (false-positive vs false-negative injection, closing F-056).
import '../src/register.js';
import assert from 'node:assert/strict';
const THREE = await import('three/webgpu');
const { pixel, decoder, captureSingleFrameAov } = await import('../src/control/pixel.js');
const { createControlRegistry } = await import('../src/control/index.js');
const { registerCaptureMethods } = await import('../src/control/captureMethods.js');
const { computeRegionStats, compareRegionStats, compareRegionPixels, detectSequenceAnomaly } = await import('../src/control/regionStats.js');
const { createEngine } = await import('../src/engine.js');

// ---- M6-1A: depth16unorm decoder unit check ----
{
  const buf = new Uint16Array([0, 32768, 65535]);
  const dec = decoder(new Uint8Array(buf.buffer), 'depth16unorm');
  assert.equal(dec(0)[0], 0);
  assert.ok(Math.abs(dec(1)[0] - 32768 / 65535) < 1e-6);
  assert.equal(dec(2)[0], 1);
  console.log('ok   M6-1 depth16unorm decoder verified');
}

// ---- M6-1B: Opaque overlapping ID, camera switch, batching & unbatching, transparent multi-contributor, and restart-free AOV capture ----
{
  const e = createEngine({
    gameplay: true,
    tools: true,
    headless: true,
    width: 160,
    height: 120,
    renderProfile: 'unlit-flat',
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false },
  });
  try {
    // Two overlapping opaque boxes along -Z: near box at z=-3 (red), far box at z=-7 (blue)
    const nearBox = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), new THREE.MeshBasicNodeMaterial({ color: 0xdd3333 }));
    nearBox.name = 'nearBox';
    nearBox.position.set(0, 0, -3);
    const farBox = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 0.5), new THREE.MeshBasicNodeMaterial({ color: 0x3366dd }));
    farBox.name = 'farBox';
    farBox.position.set(0, 0, -7);

    // Transparent glass plane off to the left (x=-2, z=-2)
    const glass = new THREE.Mesh(new THREE.PlaneGeometry(1.5, 1.5), new THREE.MeshBasicNodeMaterial({ color: 0x22cc88, transparent: true, opacity: 0.45 }));
    glass.name = 'glassPane';
    glass.position.set(-2.2, 0, -2.5);

    // 10 identical static cubes on the right (>= Batching.minCount=8, MeshBasicMaterial so Batching actually batches them!)
    const sharedGeo = new THREE.BoxGeometry(0.6, 0.6, 0.6);
    const sharedMat = new THREE.MeshBasicMaterial({ color: 0xeeaa22 });
    const batchCubes = [];
    for (let i = 0; i < 10; i++) {
      const m = new THREE.Mesh(sharedGeo, sharedMat);
      m.name = i === 0 ? 'batchA' : `batch_${i}`;
      m.position.set(2.0 + (i % 5) * 0.85, Math.floor(i / 5) * 0.85 - 0.3, -4);
      m.userData.batch = true;
      batchCubes.push(m);
    }
    const batchA = batchCubes[0];

    e.add(nearBox, { id: 'near-box' });
    e.add(farBox, { id: 'far-box' });
    e.add(glass, { id: 'glass-pane' });
    e.add(batchA, { id: 'batch-a' });
    for (let i = 1; i < batchCubes.length; i++) e.add(batchCubes[i], { id: `batch-${i}` });

    e.camera.position.set(0, 0, 2);
    e.camera.lookAt(0, 0, -5);
    e.camera.updateMatrixWorld(true);

    await e.start();
    await e.dev.step(2 / 60, { render: true, describe: false });

    const cx = e.width >> 1, cy = e.height >> 1;
    const pCenter = pixel(e, { x: cx, y: cy });
    assert.equal(pCenter.alias, 'off', 'M1 safety isolation aliasMode="off" must stay active');
    assert.equal(pCenter.attribution.kind, 'opaque', `center pixel must resolve opaque winner, got ${JSON.stringify(pCenter.attribution)}`);
    assert.equal(pCenter.attribution.verified, true);
    assert.equal(pCenter.attribution.thingId, 'near-box', 'front overlapping opaque box must win');
    assert.ok(pCenter.candidates.every(c => c.role === 'candidate'), 'CPU ray hits must stay tagged as candidates');
    // Geometry alone, an old frame, a different attachment or an ambiguous winner cannot prove ownership.
    const center = () => pixel(e, { x: cx, y: cy }).attribution;
    const draw = () => e.dev.step(1 / 60, { render: true, describe: false });
    const sample = e._lastScreen.sample;
    sample.projectionMatrix.elements[14] += .25;
    assert.equal(center().reason, 'depth-mismatch');
    sample.depthId = -1;
    assert.equal(center().reason, 'scene-projection-unavailable');
    const sameDepth = new THREE.Mesh(nearBox.geometry, nearBox.material);
    sameDepth.position.copy(nearBox.position);
    e.scene.add(sameDepth);
    await draw();
    assert.equal(center().reason, 'ambiguous-depth');
    e.scene.remove(sameDepth);
    await draw();
    assert.equal(center().thingId, 'near-box');

    // A foreground leaf is a geometry hit even when the GPU discarded its texel.
    const mask = new THREE.DataTexture(new Uint8Array([255,255,255,0,255,255,255,255]), 2, 1);
    mask.needsUpdate = true;
    const leaf = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({ map: mask, alphaTest: .5 }));
    leaf.name = 'leaf';
    leaf.position.set(0, 0, -1);
    const pane = new THREE.Mesh(leaf.geometry, new THREE.MeshBasicMaterial({ transparent: true, opacity: .4, depthWrite: false }));
    pane.position.set(0, 0, -2);
    e.scene.add(leaf);
    await draw();
    const reg = createControlRegistry(e);
    registerCaptureMethods(reg, e, {});
    const live = async (x, exposure) => (await reg.invoke('capture.pixel', { x, y: cy, exposure })).value;
    const available = async name => (await reg.invoke('capture.debugViews')).value.channels.find(c => c.name === name);
    const getter = e.quality.readExposure;
    try {
      const frame = e.renderCount, tick = e.time.tick;
      const through = await live(cx - 5, true);
      assert.equal(through.attribution.thingId, 'near-box');
      assert.equal(through.current.gpuExposure, await e.quality.readExposure());
      assert.equal(through.current.exposureReadSource, 'meter-texture');
      e.quality.readExposure = async () => { throw Error('simulated readback failure'); };
      const solid = await live(cx + 5, false);
      assert.equal(solid.attribution.name, 'leaf');
      assert.ok(!('gpuExposure' in solid.current));
      const failed = await live(cx - 5, true);
      assert.equal(failed.current.gpuExposure, null);
      assert.equal(failed.current.exposureReadSource, null);
      assert.match(failed.current.exposureReadError, /simulated.*retry/);
      assert.equal(e.renderCount, frame);
      assert.equal(e.time.tick, tick);
      e.quality.readExposure = getter;
      assert.equal((await live(cx - 5, true)).current.gpuExposure, through.current.gpuExposure);
      const desc = e.renderer.frame.describe;
      e.renderer.frame.describe = () => ({ memory: { aliasMode: 'unproven' } });
      try {
        assert.equal((await available('final')).available, true);
        assert.equal((await available('depth')).available, false);
        await assert.rejects(reg.invoke('capture.frame', { channel:'depth' }), /ALIAS=off/);
      } finally { e.renderer.frame.describe = desc; }
      await e.dev.step(1 / 60, { render: false, describe: false });
      assert.equal((await available('final')).available, false);
      await assert.rejects(live(cx - 5, true), /Draw once/);
      e.scene.add(pane);
      await draw();
      assert.equal((await available('depth')).available, true);
      assert.equal((await live(cx - 5, false)).attribution.kind, 'multi-contributor');
      assert.equal((await live(cx + 5, false)).attribution.name, 'leaf');

      // Both a cutout and its backing can belong to the same mesh. The
      // nearby red box is within the depth tolerance but is not visible.
      e.scene.remove(leaf, pane);
      const layers = new THREE.BoxGeometry(2, 2, 2);
      layers.clearGroups();
      layers.addGroup(24, 6, 0);
      layers.addGroup(30, 6, 1);
      const backing = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide, color: 0x11ed77 });
      const panel = new THREE.Mesh(layers, [leaf.material, backing]);
      panel.name = 'panel';
      panel.position.z = -1;
      const covers = Array.from({ length: 5 }, (_, i) => {
        const cover = leaf.clone();
        cover.position.z = .15 + i * .05;
        return cover;
      });
      const behind = nearBox.position.z;
      const throughPanel = async () => { await draw(); return live(cx - 5, false); };
      e.scene.add(panel);
      try {
        nearBox.position.z = -2.26;
        const close = await throughPanel();
        assert.ok(close.rgba[1] > close.rgba[0] * 2, 'the visible backing must be green');
        assert.equal(close.attribution.reason, 'ambiguous-depth');
        assert.equal(close.attribution.verified, false);
        assert.deepEqual(close.candidates.slice(0, 2).map(c => c.material.slot), [0, 1]);
        assert.equal((await live(cx + 5, false)).attribution.name, 'panel');
        // The seventh candidate can invalidate a match on the sixth.
        e.scene.add(...covers.slice(0, 4));
        const crowded = await throughPanel();
        assert.equal(crowded.candidates.length, 6);
        assert.equal(crowded.attribution.reason, 'ambiguous-depth');
        e.scene.add(covers[4]);
        nearBox.position.z = behind;
        assert.equal((await throughPanel()).attribution.name, 'panel');
        e.scene.remove(...covers);
        pane.position.z = -1.5;
        e.scene.add(pane);
        const film = (await throughPanel()).attribution;
        assert.equal(film.kind, 'multi-contributor');
        assert.equal(film.contributors.at(-1).name, 'panel');
        e.scene.remove(pane);
        assert.equal((await throughPanel()).attribution.name, 'panel');
      } finally {
        nearBox.position.z = behind;
        e.scene.remove(panel, pane, ...covers);
        layers.dispose();
        backing.dispose();
      }
    } finally {
      reg.dispose();
      e.quality.readExposure = getter;
      e.scene.remove(pane, leaf);
      mask.dispose();
      leaf.geometry.dispose();
      leaf.material.dispose();
      pane.material.dispose();
    }

    // Camera switch behind farBox looking back toward +Z -> farBox must now win!
    const altCam = new THREE.PerspectiveCamera(60, e.width / e.height, 0.1, 100);
    altCam.position.set(0, 0, -12);
    altCam.lookAt(0, 0, -5);
    altCam.updateMatrixWorld(true);
    const origCam = e.camera;
    e.camera = altCam;
    assert.throws(center, /camera changed/i);
    await e.dev.step(1 / 60, { render: true, describe: false });
    const pBack = pixel(e, { x: cx, y: cy });
    assert.equal(pBack.attribution.kind, 'opaque');
    assert.equal(pBack.attribution.verified, true);
    assert.equal(pBack.attribution.thingId, 'far-box', 'camera flip must resolve far-box as opaque winner');

    // Switch back to original camera and check transparent pane (multi-contributor) & batched object -> unbatch
    e.camera = origCam;
    await e.dev.step(1 / 60, { render: true, describe: false });

    // Project glass center to pixel coords
    const projToPx = pos => {
      const v = pos.clone().project(e.camera);
      return {
        x: Math.max(0, Math.min(e.width - 1, Math.floor((v.x * 0.5 + 0.5) * e.width))),
        y: Math.max(0, Math.min(e.height - 1, Math.floor((0.5 - v.y * 0.5) * e.height))),
      };
    };
    const glassPx = projToPx(glass.position);
    const pGlass = pixel(e, glassPx);
    assert.equal(pGlass.attribution.kind, 'multi-contributor', `transparent plane must report multi-contributor, got ${JSON.stringify(pGlass.attribution)}`);
    assert.equal(pGlass.attribution.verified, false);

    // Verify cubes were ACTUALLY batched into an InstancedMesh before picking!
    assert.ok(e.gfx.batching.stats.batches >= 1 && e.gfx.batching.stats.instances >= 10,
      `expected >=10 actually batched instances, got ${JSON.stringify(e.gfx.batching.stats)}`);
    // Batched cube A: pixel attribution maps instance back to original source object 'batch-a'
    const batchPx = projToPx(batchA.position);
    const pBatched = pixel(e, batchPx);
    assert.equal(pBatched.attribution.kind, 'opaque', `batched cube must resolve opaque winner, got ${JSON.stringify(pBatched.attribution)}`);
    assert.equal(pBatched.attribution.verified, true);
    assert.equal(pBatched.attribution.thingId, 'batch-a', 'batched cube instance must map back to original thingId batch-a');
    assert.ok(pBatched.attribution.instance !== null && pBatched.attribution.drawObject !== pBatched.attribution.object,
      `batched attribution must report instance & drawObject, got ${JSON.stringify(pBatched.attribution)}`);

    // Background corner pixel resolves verified background
    const pBg = pixel(e, { x: 2, y: 2 });
    assert.equal(pBg.attribution.kind, 'background', `corner pixel must be background, got ${JSON.stringify(pBg.attribution)}`);
    assert.equal(pBg.attribution.verified, true);

    // Unbatch (disable batching) -> still resolves 'batch-a' cleanly
    e.gfx.batching.enabled = false;
    await e.dev.step(1 / 60, { render: true, describe: false });
    const pUnbatched = pixel(e, batchPx);
    assert.equal(pUnbatched.attribution.kind, 'opaque');
    assert.equal(pUnbatched.attribution.thingId, 'batch-a', 'unbatched cube must still resolve thingId batch-a');

    // Restart-free single-frame AOV capture: must NOT advance simTick, renderCount, RNG, or exposure history
    const tickBefore = e.time.tick;
    const frameBefore = e.renderCount;
    const expBefore = await e.quality.readExposure?.() ?? null;
    const rngBefore = e.rng?.state?.() ?? null;

    const aov = captureSingleFrameAov(e, { channels: ['linear_hdr', 'depth'], rect: { x: cx - 4, y: cy - 4, width: 8, height: 8 } });
    assert.equal(aov.ok, true, 'single-frame AOV capture must succeed without restart');
    assert.equal(aov.alias, 'off');
    assert.ok(aov.channels.depth && aov.channels.depth.values.length === 64, 'depth AOV must return 8x8 samples');
    assert.ok(aov.channels.linear_hdr && aov.channels.linear_hdr.values.length === 64 * 4, 'linear_hdr AOV must return 8x8x4 samples');

    // Partial rect (omitting width/height) must default cleanly without NaN
    const partialAov = captureSingleFrameAov(e, { channels: ['depth'], rect: { x: e.width - 4, y: e.height - 4 } });
    assert.equal(partialAov.ok, true);
    assert.equal(partialAov.channels.depth.width, 4);
    assert.equal(partialAov.channels.depth.height, 4);

    const tickAfter = e.time.tick;
    const frameAfter = e.renderCount;
    const expAfter = await e.quality.readExposure?.() ?? null;
    const rngAfter = e.rng?.state?.() ?? null;
    assert.equal(tickAfter, tickBefore, 'AOV capture must not advance simTick');
    assert.equal(frameAfter, frameBefore, 'AOV capture must not advance renderCount');
    assert.deepEqual(expAfter, expBefore, 'AOV capture must not advance exposure history');
    assert.deepEqual(rngAfter, rngBefore, 'AOV capture must not advance RNG state');
    console.log('ok   M6-1 opaque overlapping/camera-switch/batch+unbatch attribution + restart-free AOV capture (0 tick/frame/RNG/exposure drift)');
  } finally {
    await e.dispose();
  }
}

// The sun shadow path can reconfigure the application's projection. Use the submitted view in either case.
for (const ortho of [false, true]) {
  const e = createEngine({ headless: true, tools: true, width: 128, height: 96,
    renderProfile: 'pbr-daylight', autoExposure: false, ao: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(4, 3), new THREE.MeshStandardMaterial({ color: 0x705133 }));
  try {
    if (ortho) e.camera = new THREE.OrthographicCamera(-3, 3, 2, -2, .1, 100);
    e.camera.position.set(0, 0, 4);
    e.camera.lookAt(0, 0, 0);
    plane.name = 'tilted';
    plane.rotation.y = .36;
    e.scene.add(plane);
    await e.start();
    for (const receive of [false, true, false]) {
      plane.receiveShadow = receive;
      await e.dev.step(1 / 60, { render: true, describe: false });
      const before = Buffer.from(e.renderer.readPixels());
      const state = () => [e.time.tick, e.renderCount, e.renderer.info.frame, e.rng?.state?.()];
      const saved = state();
      const p = pixel(e, { x: 60, y: 48 });
      assert.equal(p.attribution.name, 'tilted', JSON.stringify(p.attribution));
      assert.equal(p.attribution.verified, true);
      assert.equal(p.candidates[0].receivesShadow, receive);
      assert.deepEqual(state(), saved);
      assert.deepEqual(Buffer.from(e.renderer.readPixels()), before);
    }
    e.quality.scenePass.setViewport(0, 0, 96, 96);
    await e.dev.step(1 / 60, { render: true, describe: false });
    assert.equal(pixel(e, { x: 60, y: 48 }).attribution.name, 'tilted');
    assert.equal(pixel(e, { x: 108, y: 48 }).attribution.reason, 'scene-projection-unavailable');
    console.log('ok   shadow receiver off/on/off, stable pixels, partial viewport', ortho ? 'orthographic' : 'perspective');
  } finally {
    await e.dispose();
    plane.geometry.dispose();
    plane.material.dispose();
  }
}

// ---- M6-2: Noise-tolerant region stats & false-positive / false-negative injection (F-056) ----
{
  const W = 64, H = 64;
  const makeBase = () => {
    const buf = new Uint8Array(W * H * 4);
    // Dark slate background (30, 35, 45)
    for (let i = 0; i < W * H; i++) {
      buf[i * 4] = 30; buf[i * 4 + 1] = 35; buf[i * 4 + 2] = 45; buf[i * 4 + 3] = 255;
    }
    // Small bright object: 8x8 square at (28..35, 28..35)
    for (let y = 28; y < 36; y++) {
      for (let x = 28; x < 36; x++) {
        const i = (y * W + x) * 4;
        buf[i] = 210; buf[i + 1] = 170; buf[i + 2] = 60;
      }
    }
    // Synthetic crisp text glyph "H" at (6..12, 6..14)
    for (let y = 6; y < 15; y++) {
      for (const x of [6, 11]) {
        const i = (y * W + x) * 4;
        buf[i] = 240; buf[i + 1] = 240; buf[i + 2] = 240;
      }
    }
    for (let x = 6; x <= 11; x++) {
      const i = (10 * W + x) * 4;
      buf[i] = 240; buf[i + 1] = 240; buf[i + 2] = 240;
    }
    return buf;
  };

  // Deterministic pseudo-noise simulating cross-process stochastic AO jitter (±3 LSB)
  const addAoJitter = (src, seed) => {
    const out = new Uint8Array(src);
    let s = seed >>> 0;
    for (let i = 0; i < W * H; i++) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const d = ((s >>> 24) % 7) - 3; // [-3, +3]
      for (let c = 0; c < 3; c++) out[i * 4 + c] = Math.max(0, Math.min(255, out[i * 4 + c] + d));
    }
    return out;
  };

  const baseline = makeBase();
  const fullRect = { x: 0, y: 0, width: W, height: H };
  const baseStats = computeRegionStats(baseline, W, H, fullRect, { bgRgb: [30, 35, 45] });

  // 1. False-positive test: 10 jittered replays (±3 LSB AO noise) -> 0 false positives!
  let falsePositives = 0;
  for (let k = 1; k <= 10; k++) {
    const noisy = addAoJitter(baseline, 1000 + k * 7919);
    const st = computeRegionStats(noisy, W, H, fullRect, { bgRgb: [30, 35, 45] });
    const cmpS = compareRegionStats(baseStats, st);
    const cmpP = compareRegionPixels(baseline, noisy, W, H, fullRect, { channelTol: 6 });
    if (!cmpS.ok || !cmpP.ok) falsePositives++;
  }
  assert.equal(falsePositives, 0, `AO jitter must produce 0/10 false positives, got ${falsePositives}`);

  // 2. False-negative injection #1: small 8x8 object vanished!
  const vanished = addAoJitter(baseline, 42);
  for (let y = 28; y < 36; y++) {
    for (let x = 28; x < 36; x++) {
      const i = (y * W + x) * 4;
      vanished[i] = 30; vanished[i + 1] = 35; vanished[i + 2] = 45;
    }
  }
  const resVanish = detectSequenceAnomaly([baseline, vanished], W, H, fullRect, { bgRgb: [30, 35, 45] });
  assert.equal(resVanish.ok, false, 'small vanished object must be detected (0 false negative)');
  assert.equal(resVanish.firstAnomalousFrame, 1);

  // 3. False-negative injection #2: 1-frame local flicker at frame 2 of 5
  const flickerFrame = addAoJitter(baseline, 99);
  for (let y = 40; y < 52; y++) {
    for (let x = 40; x < 52; x++) {
      const i = (y * W + x) * 4;
      flickerFrame[i] = 200; flickerFrame[i + 1] = 200; flickerFrame[i + 2] = 210;
    }
  }
  const seq = [
    baseline,
    addAoJitter(baseline, 101),
    flickerFrame,
    addAoJitter(baseline, 103),
    addAoJitter(baseline, 104),
  ];
  const resFlicker = detectSequenceAnomaly(seq, W, H, fullRect, { bgRgb: [30, 35, 45] });
  assert.equal(resFlicker.ok, false, '1-frame local flicker must be detected (0 false negative)');
  assert.equal(resFlicker.firstAnomalousFrame, 2, `flicker must localize to frame 2, got ${resFlicker.firstAnomalousFrame}`);

  // 4. False-negative injection #3: clipped text (horizontal stroke of 'H' missing inside text ROI)
  const clippedText = addAoJitter(baseline, 77);
  for (let x = 7; x <= 10; x++) {
    const i = (10 * W + x) * 4;
    clippedText[i] = 30; clippedText[i + 1] = 35; clippedText[i + 2] = 45;
  }
  const textRect = { x: 4, y: 4, width: 12, height: 14 };
  const resText = detectSequenceAnomaly([baseline, clippedText], W, H, textRect, { bgRgb: [30, 35, 45] });
  assert.equal(resText.ok, false, 'clipped text stroke must be detected (0 false negative)');
  assert.equal(resText.firstAnomalousFrame, 1);

  console.log('ok   M6-2 (F-056): 0/10 AO-jitter false positives; 3/3 injected defects caught (vanished object @f1, 1-frame flicker @f2, clipped text @f1)');
}

console.log('PASS m6-1-2-attribution-aov-stats-check');
