// G4 minimal no-services & zero-tool smoke check (M1 subset, expanded in M2 G4 matrix):
// Verifies ADR-004 Invariant 6 (Zero-Tool Runnable): with all optional services and dev tools disabled
// (dev: false, tools: false, gameplay: false, actions: false, cameras: false, rules: false, rays: false,
// streaming: false, threads: false, state: false, data: false, audio: false), the Native engine initializes,
// steps simulation & renders frames, rejects or reports absent optional services with stable semantics,
// and disposes cleanly with zero unhandled rejections and zero leaked native handles.
import '../src/register.js';
import assert from 'node:assert/strict';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');

let unhandled = 0;
const onUnhandled = () => { unhandled++; };
process.on('unhandledRejection', onUnhandled);

try {
  // 1. All-off minimal configuration (Zero-Tool Runnable)
  const e = createEngine({
    title: 'g4-all-off',
    width: 64,
    height: 64,
    headless: true,
    warp: true,
    dev: false,
    tools: false,
    gameplay: false,
    actions: false,
    cameras: false,
    rules: false,
    rays: false,
    streaming: false,
    threads: false,
    state: false,
    data: false,
    quality: { preset: 'low', rt: false, upscaler: 'off' },
  });

  // Verify optional services and dev tools were NOT installed
  assert.equal(e.dev, undefined, 'dev must not be installed when tools:false, dev:false');
  assert.equal(e.devBridge, null, 'devBridge must be null when dev:false');
  assert.equal(e.saves, undefined, 'saves must not be installed when state:false');
  assert.equal(e.session, undefined, 'session must not be installed when state:false');
  assert.equal(e.ops, undefined, 'ops must not be installed when actions:false');
  assert.equal(e.rays, undefined, 'rays must not be installed when rays:false');
  assert.equal(e.stream, undefined, 'stream must not be installed when streaming:false');
  assert.equal(e.threads, undefined, 'threads must not be installed when threads:false');
  assert.equal(e.data, null, 'data must remain null when data:false');
  assert.equal(e.audio, undefined, 'audio must not be installed when audio is omitted');

  let ticks = 0;
  e.onFixed(() => { ticks++; });
  e.scene.background = new THREE.Color(0x183048);
  e.scene.add(new THREE.Mesh(
    new THREE.BoxGeometry(0.8, 0.8, 0.8),
    new THREE.MeshBasicNodeMaterial({ color: 0x44cc88 }),
  ));
  e.camera.position.set(0, 0, 2.5);
  e.camera.lookAt(0, 0, 0);

  await e.start();
  await e._step(3 / 60, { render: true, describe: false });
  assert.equal(ticks, 3, `expected 3 fixed ticks in zero-service mode, got ${ticks}`);
  assert.ok(e.renderCount >= 1, `expected >=1 rendered frame, got ${e.renderCount}`);

  // describe() and describeText() must still work without optional services or dev tools
  const snap = e.describe();
  assert.ok(snap && typeof snap === 'object', 'describe() must succeed with all optional services off');
  const { describeText } = await import('../../engine/core/inspect/describeText.js');
  const textOut = describeText(snap);
  assert.ok(typeof textOut === 'string' && textOut.includes('[Game state]'), 'describeText() must succeed with all optional services off');

  // time.skip() must work without saves/ops/input optional services
  const skipped = await e.time.skip({ seconds: 10 });
  assert.ok(skipped && skipped.seconds === 10, 'time.skip() must succeed without saves/ops');

  // UrlState.apply() must handle missing saves/session/ops/players/cameras cleanly (refuse save/fresh, never crash)
  const urlRes = await e._urlState.apply({ save: 'missing-slot', fresh: true, pos: '2,3', wait: 0.05 });
  assert.equal(urlRes.ok, false);
  assert.ok(urlRes.refused.some(r => r.key === 'save'), 'UrlState must cleanly refuse save when state service is off');
  assert.ok(urlRes.refused.some(r => r.key === 'fresh'), 'UrlState must cleanly refuse fresh when state service is off');

  // Timeline module without saves/players must play & complete cleanly
  const { timeline } = await import('../../engine/modules/timeline/Timeline.js');
  e.use(timeline());
  let tlRan = false;
  const tlRes = await e.timeline.play([{ do: () => { tlRan = true; } }], { actors: [] });
  assert.equal(tlRes.ending, 'finished');
  assert.equal(tlRan, true);

  await e.dispose();
  assert.equal(e.phase, 'disposed');

  const post = native.gpuValidationReceipt(false);
  assert.equal(post.liveHandles, 0, `expected 0 post-shutdown handles, got ${post.liveHandles}`);
  assert.equal(post.outstanding.total, 0, `expected 0 outstanding requests, got ${post.outstanding.total}`);

  // 2. M2 G4 matrix: individual-off & dependency combinations
  const combos = [
    {
      label: 'gameplay-only-with-cameras-off',
      opts: { gameplay: true, cameras: false, rays: false, rules: false },
      verify: eng => {
        assert.ok(eng.ops, 'gameplay:true enables ops');
        assert.ok(eng.vars, 'gameplay:true enables vars');
        assert.equal(eng.cameras, undefined, 'cameras:false disables cameras');
        assert.equal(eng.rays, undefined, 'rays:false disables rays');
      },
    },
    {
      label: 'streaming-brings-threads-even-when-threads-false',
      opts: { streaming: true, threads: false },
      verify: eng => {
        assert.ok(eng.stream, 'streaming:true enables stream');
        assert.ok(eng.jobs, 'streaming:true brings jobs/threads dependency');
        const row = eng.describe('capabilities').capabilities.attribution.services.find(s => s.feature === 'threads');
        assert.equal(row.selected, true);
        assert.equal(row.reason, 'dependency');
      },
    },
    {
      label: 'state-only-no-gameplay-no-tools',
      opts: { state: true, gameplay: false, tools: false, dev: false },
      verify: eng => {
        assert.ok(eng.saves, 'state:true enables saves');
        assert.ok(eng.session, 'state:true enables session');
        assert.equal(eng.ops, undefined);
        assert.equal(eng.dev, undefined);
      },
    },
    {
      label: 'actions-only-no-gameplay',
      opts: { actions: true, gameplay: false },
      verify: eng => {
        assert.ok(eng.ops, 'actions:true enables ops');
        assert.equal(eng.players, undefined);
      },
    },
    {
      label: 'threads-0-local-jobs-only',
      opts: { threads: 0, streaming: false },
      verify: eng => {
        assert.ok(eng.jobs, 'threads:0 enables local jobs');
        assert.equal(eng.stream, undefined);
      },
    },
  ];

  for (const tc of combos) {
    const eng = createEngine({
      title: `g4-${tc.label}`,
      width: 64,
      height: 64,
      headless: true,
      warp: true,
      dev: false,
      tools: false,
      quality: { preset: 'low', rt: false, upscaler: 'off', ddgi: false },
      ...tc.opts,
    });
    try {
      tc.verify(eng);
      await eng.start();
      await eng._step(2 / 60, { render: true, describe: false });
      assert.ok(eng.describe(), `${tc.label}: describe() must succeed`);
    } finally {
      await eng.dispose();
    }
    assert.equal(eng.phase, 'disposed');
  }

  const finalPost = native.gpuValidationReceipt(false);
  assert.equal(finalPost.liveHandles, 0, `expected 0 final post-shutdown handles, got ${finalPost.liveHandles}`);
  assert.equal(unhandled, 0, `expected 0 unhandled rejections, got ${unhandled}`);
  console.log(`PASS g4-minimal-no-services-check: all-off + ${combos.length} dependency/single-off combinations clean`);
} finally {
  process.off('unhandledRejection', onUnhandled);
}
