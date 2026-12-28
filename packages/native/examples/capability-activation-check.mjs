// M3-4 (Task 2B runtime) verification: read-only capability queries never activate vendor SDKs (Streamline/DLSS/FSR3),
// enumerable getter bypasses are closed, unprobed features report 'unknown', frameGen requires restart without proxy swapchain,
// and explicit upscaler activation activates only its requested vendor runtime at most once.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../src/register.js';

const SELF = fileURLToPath(import.meta.url);
const modeArg = process.argv.find(a => a.startsWith('--mode='))?.slice('--mode='.length) ?? 'driver';

if (modeArg === 'driver') {
  // Part 1: Deterministic test-double checks (zero GPU / zero vendor DLLs).
  const { probeCaps, resolveMethod, methodChoices } = await import('../src/quality/resolve.js');
  const calls = [];
  const fakeRenderer = {
    info: { upscale: { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' } },
    backend: {
      adapter: 'MockAdapter',
      raytracingSupported: true,
      _snap: { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' },
      get upscaleInfo() { return { ...this._snap }; },
      probeUpscale(req) {
        calls.push({ ...req });
        if (req.fsr3) this._snap.fsr3 = true;
        if (req.dlss) { this._snap.dlss = false; this._snap.dlaa = false; this._snap.reason = 'mock no dlss'; }
        if (req.dlssRR) this._snap.dlssRR = false;
        fakeRenderer.info.upscale = { ...this._snap };
        return { ...this._snap };
      },
    },
  };
  const caps = probeCaps(fakeRenderer, { rt: false, upscaler: 'off' });
  assert.equal(calls.length, 0, 'read-only probeCaps must trigger 0 vendor probes');
  assert.equal(caps.dlss, 'unknown');
  assert.equal(caps.dlaa, 'unknown');
  assert.equal(caps.dlssRR, 'unknown');
  assert.equal(caps.fsr3, 'unknown');
  // Spread, Object.keys, JSON.stringify, and settings menu must trigger 0 vendor probes.
  JSON.stringify(caps);
  void ({ ...caps });
  Object.keys(caps);
  const choices = methodChoices(fakeRenderer);
  const rtChoices = choices.rayTracing();
  const upChoices = choices.upscaler();
  assert.equal(calls.length, 0, 'serialization & methodChoices must trigger 0 vendor probes');
  assert.equal(rtChoices.find(c => c.value === true).available, 'unknown');
  assert.equal(upChoices.find(c => c.value === 'dlss').available, 'unknown');
  assert.equal(upChoices.find(c => c.value === 'fsr3').available, 'unknown');
  // Explicit fsr3 request probes ONLY fsr3, never dlss/dlssRR.
  const rFsr = resolveMethod(fakeRenderer, { rt: false, upscaler: 'fsr3' });
  assert.deepEqual(rFsr.method, { rt: false, upscaler: 'fsr3' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fsr3, true);
  assert.equal(calls[0].dlss, false);
  assert.equal(calls[0].dlssRR, false);
  // Explicit dlss when unavailable falls back to fsr3 with structured note (source + why).
  const rDlss = resolveMethod(fakeRenderer, { rt: false, upscaler: 'dlss' });
  assert.deepEqual(rDlss.method, { rt: false, upscaler: 'fsr3' });
  assert.equal(rDlss.notes.length, 1);
  assert.equal(rDlss.notes[0].point, 'render.upscaler');
  assert.equal(rDlss.notes[0].source, 'vendor-probe');
  // A failed RR attempt leaves the requested raster method to resolve on a cold snapshot.
  for (const want of ['off', 'fsr3', 'auto']) {
    Object.assign(fakeRenderer.backend._snap, { dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', fsr3: 'unknown' });
    calls.length = 0;
    const fallback = resolveMethod(fakeRenderer, { rt: true, upscaler: want });
    assert.deepEqual(fallback.method, { rt: false, upscaler: want === 'off' ? 'off' : 'fsr3' });
    assert.deepEqual(calls.flatMap(c => Object.keys(c).filter(k => c[k])),
      ['dlssRR', ...(want === 'auto' ? ['dlss', 'fsr3'] : want === 'off' ? [] : [want])]);
  }
  console.log('ok   test-double capability isolation & fallback notes');

  // Part 2: Real isolated subprocesses verifying loaded DLLs & slInit/slBind/fsrLoad counts.
  const modes = ['headless-raster', 'windowed-raster', 'draw-default', 'windowed-dlss-nofg', 'headless-ddgi', 'explicit-fsr3', 'explicit-dlss'];
  const summary = {};
  for (const m of modes) {
    const out = execFileSync(process.execPath, [SELF, `--mode=${m}`], { encoding: 'utf8', timeout: 60000 });
    const line = out.trim().split(/\r?\n/).findLast(l => l.startsWith('SUBPROCESS_JSON '));
    assert.ok(line, `subprocess ${m} produced no JSON report:\n${out}`);
    const data = JSON.parse(line.slice('SUBPROCESS_JSON '.length));
    summary[m] = data;
    console.log(`ok   [${m}]`, JSON.stringify(data));
  }
  console.log('PASS capability-activation-check', JSON.stringify(summary));
} else {
  const { createEngine, runFrames } = await import('threedog-native/core');
  const { native } = await import('../src/addon.js');
  const { describeCapabilities } = await import('../src/capabilities.js');
  const { methodChoices, probeCaps } = await import('../src/quality/resolve.js');

  const cfg = {
    'headless-raster':    { headless: true, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } },
    'windowed-raster':    { headless: false, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } },
    'draw-default':       { headless: true, draw: () => {} },
    'windowed-dlss-nofg': { headless: false, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'dlss', log: false } },
    'headless-ddgi':      { headless: true, frameGen: false, quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', log: false } },
    'explicit-fsr3':      { headless: true, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'fsr3', log: false } },
    'explicit-dlss':      { headless: true, frameGen: false, quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'dlss', log: false } },
  }[modeArg];
  assert.ok(cfg, `unknown mode ${modeArg}`);

  const t0 = performance.now();
  const e = createEngine({ width: 128, height: 96, renderProfile: 'unlit-flat', ...cfg });
  try {
    await e.start();
    await runFrames(e, 2);
    const firstFrameMs = +(performance.now() - t0).toFixed(1);

    // Exercise ALL read-only inspection & serialization paths (including _backend.method getter!).
    const d1 = e.describe();
    JSON.stringify(d1);
    const bm = e._backend?.method;
    JSON.stringify(bm);
    const q1 = e.quality?.describe?.() ?? null;
    JSON.stringify(q1);
    JSON.stringify(e.renderer.info);
    const fg1 = e.frameGen.describe();
    const caps1 = describeCapabilities(e);
    JSON.stringify(caps1);
    const mc = methodChoices(e.renderer);
    mc.rayTracing();
    mc.upscaler();

    const stats = native.queryVendorStats();
    let restartRefused = false;
    if (modeArg === 'headless-raster' || modeArg === 'windowed-raster' || modeArg === 'headless-ddgi' || modeArg === 'draw-default') {
      assert.equal(stats.slInitCalls, 0, `${modeArg}: slInit must stay 0`);
      assert.equal(stats.slBindCalls, 0, `${modeArg}: slBind must stay 0`);
      assert.equal(stats.fsrLoadCalls, 0, `${modeArg}: fsrLoad must stay 0`);
      assert.deepEqual(stats.loadedVendorDlls, [], `${modeArg}: no vendor DLLs may be loaded`);
      assert.equal(e.renderer.info.upscale.dlss, 'unknown');
      assert.equal(e.renderer.info.upscale.fsr3, 'unknown');
      assert.equal(fg1.probed, false);
    }
    if (modeArg === 'windowed-raster' || modeArg === 'windowed-dlss-nofg') {
      assert.equal(fg1.requiresRestart, true, `${modeArg}: must report requiresRestart when frameGen:false`);
      assert.equal(fg1.supported, 'unknown');
      assert.throws(() => e.frameGen.enable(), /framegen-requires-restart|restart/i);
      restartRefused = true;
      if (modeArg === 'windowed-raster') {
        const statsAfter = native.queryVendorStats();
        assert.equal(statsAfter.slInitCalls, 0);
        assert.equal(statsAfter.slBindCalls, 0);
      }
    }
    if (modeArg === 'explicit-fsr3') {
      assert.equal(stats.slInitCalls, 0, 'explicit fsr3 must never call slInit');
      assert.equal(stats.slBindCalls, 0, 'explicit fsr3 must never call slBind');
      assert.ok(stats.fsrLoadCalls <= 1, `fsrLoadCalls must be <=1, got ${stats.fsrLoadCalls}`);
      assert.equal(stats.loadedVendorDlls.some(d => d.startsWith('sl.')), false, 'explicit fsr3 must not load any Streamline DLL');
      // Repeated probe must NOT re-load.
      probeCaps(e.renderer, { rt: false, upscaler: 'fsr3' });
      assert.equal(native.queryVendorStats().fsrLoadCalls, stats.fsrLoadCalls);
    }
    if (modeArg === 'explicit-dlss') {
      assert.equal(stats.fsrLoadCalls, 0, 'explicit dlss must not load FSR3');
      assert.ok(stats.slInitCalls <= 1, `slInitCalls must be <=1, got ${stats.slInitCalls}`);
      assert.ok(stats.slBindCalls <= 1, `slBindCalls must be <=1, got ${stats.slBindCalls}`);
      assert.equal(e.quality.caps.dlssRR, 'unknown', 'explicit raster dlss must not probe dlssRR');
      // Repeated probe must NOT re-init or re-bind.
      probeCaps(e.renderer, { rt: false, upscaler: 'dlss' });
      const stats2 = native.queryVendorStats();
      assert.equal(stats2.slInitCalls, stats.slInitCalls);
      assert.equal(stats2.slBindCalls, stats.slBindCalls);
    }
    console.log('SUBPROCESS_JSON ' + JSON.stringify({
      mode: modeArg,
      upscaleMode: e.quality?.upscaleMode ?? null,
      firstFrameMs,
      slInitCalls: stats.slInitCalls,
      slBindCalls: stats.slBindCalls,
      fsrLoadCalls: stats.fsrLoadCalls,
      loadedVendorDlls: stats.loadedVendorDlls,
      fgSupported: fg1.supported,
      fgRequiresRestart: fg1.requiresRestart,
      restartRefused,
    }));
  } finally {
    await e.dispose();
  }
}
