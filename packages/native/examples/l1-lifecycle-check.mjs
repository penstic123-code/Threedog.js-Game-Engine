#!/usr/bin/env node
// L1 native lifecycle verification:
// (1) Fixed-step, render-clock, and session event ordering.
// (2) dispose() mid-start() at 0 ms, 5 ms (mid-onBoot), and mid-async module init().
// (3) Paused flow.transition(), stale transition interrupted by session.newGame(), and dispose() mid-transition.
// (4) 20 consecutive session.newGame() restarts and 20 consecutive createEngine/start/step/dispose cycles
//     with heap warmup (1-3) vs steady-state (4-20) tracking.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { flow } = await import('../../engine/modules/flow/index.js');
const { timeline } = await import('../../engine/modules/timeline/Timeline.js');
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');

const saveDir = mkdtempSync(join(tmpdir(), 'native-l1-'));
let failed = 0;
const check = (ok, msg) => {
  if (!ok) {
    failed++;
    console.error(`FAIL ${msg}`);
  } else {
    console.log(`ok   ${msg}`);
  }
};

const heapMB = () => Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
const maybeGc = () => { if (typeof globalThis.gc === 'function') globalThis.gc(); };

function makeEngine(opts = {}) {
  return createEngine({ state: true, gameplay: true, streaming: true, tools: true, data: true,
    title: 'L1 Check',
    name: 'l1-check',
    width: 64,
    height: 64,
    headless: true,
    warp: true,
    draw: () => {},
    saveDir,
    ...opts,
  });
}

async function pumpTransition(e, maxSteps = 120) {
  const tick = () => new Promise(r => setTimeout(r, 0));
  await tick();
  for (let i = 0; i < maxSteps && e.flow.transitioning; i++) {
    await tick();
    await e.dev.step(1 / 60, { render: false });
    await tick();
  }
}

try {
  // (1) Fixed-step, render-clock, and session reset event order.
  {
    const e = makeEngine({ search: '?play' });
    try {
      const hookOrder = [];
      let captureHooks = false;
      e.onFixed(() => { if (captureHooks) hookOrder.push('onFixed'); });
      e.onFixed(() => { if (captureHooks) hookOrder.push('onFixed:late'); }, { phase: 'late' });
      e.onFrame(() => { if (captureHooks) hookOrder.push('onFrame'); });
      e.onRender(() => { if (captureHooks) hookOrder.push('onRender'); });
      await e.use({
        name: 'l1-order',
        type: 'rules',
        afterRender: () => { if (captureHooks) hookOrder.push('afterRender'); },
      });
      e.use(flow());
      await e.start();

      captureHooks = true;
      await e.dev.step(1 / 60, { render: true });
      captureHooks = false;
      check(
        hookOrder.join(' -> ') === 'onFixed -> onFixed:late -> onFrame -> onRender -> afterRender',
        `hook order exact: ${hookOrder.join(' -> ')}`
      );

      // Verify render/ambient clock still advances while paused, while fixed tick/world/real freeze.
      e.flow.go('paused');
      const tick0 = e.time.tick;
      const world0 = e.time.now('world');
      const real0 = e.time.now('real');
      const amb0 = e.time.now('ambient');
      await e.dev.step(10 / 60, { render: true });
      check(
        e.time.frozen === true &&
        e.time.tick === tick0 &&
        e.time.now('world') === world0 &&
        e.time.now('real') === real0 &&
        e.time.now('ambient') > amb0,
        `paused clocks: frozen=${e.time.frozen} tick=${tick0}->${e.time.tick} world=${world0}->${e.time.now('world')} real=${real0}->${e.time.now('real')} ambient=${amb0.toFixed(3)}->${e.time.now('ambient').toFixed(3)}`
      );

      // Verify session reset event order when leaving paused via newGame().
      // (world:load is emitted only when the optional world module is installed.)
      const evOrder = [];
      for (const name of ['session:end', 'world:load', 'session:start', 'flow:change']) {
        e.events.on(name, () => evOrder.push(name));
      }
      const ok = await e.session.newGame();
      const idxEnd = evOrder.indexOf('session:end');
      const idxStart = evOrder.indexOf('session:start');
      const idxFlow = evOrder.indexOf('flow:change');
      check(
        ok === true &&
        idxEnd >= 0 && idxFlow > idxEnd && idxStart > idxFlow &&
        e.flow.state === 'playing' && e.time.frozen === false,
        `session reset order: ${evOrder.join(' -> ')} (final state=${e.flow.state}, frozen=${e.time.frozen})`
      );
    } finally {
      await e.dispose();
    }
  }

  // (2) Dispose mid-start() at three timing points: 0 ms, 5 ms (onBoot), and async module init().
  {
    const runMidStart = async (label, trigger) => {
      const baseListeners = process.listenerCount('unhandledRejection');
      const logs = [];
      const origLog = console.log, origWarn = console.warn, origErr = console.error;
      let disposedAt = -1;
      const cap = lvl => (...a) => {
        const msg = a.map(String).join(' ');
        if (disposedAt >= 0) logs.push({ lvl, afterMs: Math.round(performance.now() - disposedAt), msg });
      };
      console.log = cap('log');
      console.warn = cap('warn');
      console.error = cap('err');
      // Use full quality pipeline (no draw override) so onBoot exercises createAssets and makeQuality.
      const e = createEngine({ state: true, gameplay: true, streaming: true, tools: true, data: true,
        title: `L1 MidStart ${label}`,
        name: `l1-midstart-${label}`,
        width: 64,
        height: 64,
        headless: true,
        warp: true,
        saveDir,
      });
      let releaseInit = null;
      let initEntered = false;
      const bootGate = Promise.withResolvers();
      if (label === 'mid-onBoot') {
        const origInit = e.renderer.init.bind(e.renderer);
        // Hold the real device promise until dispose has begun. A 1ms poll can miss a warm boot.
        e.renderer.init = async () => {
          initEntered = true;
          const result = await origInit();
          await bootGate.promise;
          return result;
        };
      }
      if (label === 'async-init') {
        e.use({
          name: 'l1-hanging-init',
          type: 'rules',
          init: () => new Promise(res => { releaseInit = res; }),
        });
      }
      try {
        const startP = e.start().then(() => 'resolved', err => `rejected:${err?.code ?? err?.message}`);
        await trigger(e, () => initEntered);
        const dispP = e.dispose().then(() => { disposedAt = performance.now(); return e.phase; });
        bootGate.resolve();
        const [sRes, dRes] = await Promise.all([startP, dispP]);
        if (releaseInit) releaseInit();
        await new Promise(r => setTimeout(r, 200));
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        const afterListeners = process.listenerCount('unhandledRejection');
        // Upstream three.webgpu Renderer.dispose() does not flip _initialized back to false;
        // verify native release via backend._deviceRef, backend._frame, and backend.windowId.
        const deviceReleased = e.renderer.backend._deviceRef === false &&
          e.renderer.backend._frame === null &&
          e.renderer.backend.windowId === null;
        const noLateBoot = label !== 'mid-onBoot'
          ? true
          : (initEntered && !!e.quality?.pending && e.describe().vram === null);
        check(
          sRes === 'rejected:engine-disposed' &&
          dRes === 'disposed' &&
          logs.length === 0 &&
          deviceReleased &&
          noLateBoot &&
          afterListeners === baseListeners,
          `mid-start (${label}): start=${sRes} phase=${dRes} lateLogs=${logs.length} deviceRef=${e.renderer.backend._deviceRef} _initialized=${e.renderer._initialized} qualityPending=${!!e.quality?.pending} vram=${e.describe().vram} listeners=${baseListeners}->${afterListeners}`
        );
        if (logs.length > 0) console.error('  late logs:', logs);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        if (releaseInit) releaseInit();
        await e.dispose();
      }
    };

    await runMidStart('0ms-sync', async () => {});
    await runMidStart('mid-onBoot', async (_e, didInitEnter) => {
      const deadline = performance.now() + 10000;
      while (!didInitEnter() && performance.now() < deadline) {
        await new Promise(r => setTimeout(r, 1));
      }
      assert.equal(didInitEnter(), true, 'mid-onBoot must enter renderer.init() before dispose');
    });
    await runMidStart('async-init', async e => {
      const deadline = performance.now() + 10000;
      while (e._modState.get('l1-hanging-init') !== 'initializing' && performance.now() < deadline) {
        await new Promise(r => setTimeout(r, 5));
      }
      assert.equal(e._modState.get('l1-hanging-init'), 'initializing', 'async init must reach initializing before dispose');
    });

    // (2b) Dispose mid-onPrepare() with delayed engine.data.sync() (0 ms and 50 ms) and full Quality pipeline.
    for (const delayMs of [0, 50]) {
      const logs = [];
      const origLog = console.log, origWarn = console.warn, origErr = console.error;
      let disposedAt = -1;
      const cap = lvl => (...a) => {
        if (disposedAt >= 0) logs.push({ lvl, afterMs: Math.round(performance.now() - disposedAt), msg: a.map(String).join(' ') });
      };
      console.log = cap('log');
      console.warn = cap('warn');
      console.error = cap('err');
      let readyFired = 0;
      let warmupDrawn = 0;
      const e = createEngine({ state: true, gameplay: true, streaming: true, tools: true, data: true,
        title: `L1 MidPrepare sync ${delayMs}ms`,
        name: `l1-midprep-sync-${delayMs}`,
        width: 64,
        height: 64,
        headless: true,
        warp: true,
        draw: () => { warmupDrawn++; },
        saveDir,
      });
      let releaseSync = null;
      try {
        e.events.on('engine:ready', () => { readyFired++; });
        e.data.hasGpuColumns = () => true;
        e.data.sync = () => new Promise(res => { releaseSync = res; });
        const startP = e.start().then(() => 'resolved', err => `rejected:${err?.code ?? err?.message}`);
        const deadline = performance.now() + 10000;
        while (!releaseSync && performance.now() < deadline) {
          await new Promise(r => setTimeout(r, 1));
        }
        assert.equal(typeof releaseSync, 'function', `mid-prepare sync (${delayMs}ms) must enter data.sync()`);
        const dispP = e.dispose().then(() => { disposedAt = performance.now(); return e.phase; });
        if (delayMs > 0) await new Promise(r => setTimeout(r, delayMs));
        releaseSync();
        const [sRes, dRes] = await Promise.all([startP, dispP]);
        await new Promise(r => setTimeout(r, 100));
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        check(
          sRes === 'rejected:engine-disposed' &&
          dRes === 'disposed' &&
          readyFired === 0 &&
          warmupDrawn === 0 &&
          logs.length === 0,
          `mid-prepare sync (${delayMs}ms): start=${sRes} phase=${dRes} readyFired=${readyFired} warmupDrawn=${warmupDrawn} lateLogs=${logs.length}`
        );
        if (logs.length > 0) console.error('  late logs:', logs);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        releaseSync?.();
        await e.dispose();
      }
    }

    {
      const logs = [];
      const origLog = console.log, origWarn = console.warn, origErr = console.error;
      let disposedAt = -1;
      const cap = lvl => (...a) => {
        if (disposedAt >= 0) logs.push({ lvl, afterMs: Math.round(performance.now() - disposedAt), msg: a.map(String).join(' ') });
      };
      console.log = cap('log');
      console.warn = cap('warn');
      console.error = cap('err');
      let readyFired = 0;
      const e = createEngine({ state: true, gameplay: true, streaming: true, tools: true, data: true,
        title: 'L1 MidPrepare FullQuality',
        name: 'l1-midprep-quality',
        width: 64,
        height: 64,
        headless: true,
        warp: true,
        saveDir,
      });
      try {
        e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicNodeMaterial({ color: 0x33aa55 })));
        e.events.on('engine:ready', () => { readyFired++; });
        const origPrepare = e.host.prepare;
        let prepEntered = false;
        e.host.prepare = async eng => {
          prepEntered = true;
          return origPrepare(eng);
        };
        const startP = e.start().then(() => 'resolved', err => `rejected:${err?.code ?? err?.message}`);
        const deadline = performance.now() + 10000;
        while (!prepEntered && performance.now() < deadline) {
          await new Promise(r => setTimeout(r, 1));
        }
        assert.equal(prepEntered, true, 'mid-prepare fullQuality must enter host.prepare()');
        const dispP = e.dispose().then(() => { disposedAt = performance.now(); return e.phase; });
        const [sRes, dRes] = await Promise.all([startP, dispP]);
        await new Promise(r => setTimeout(r, 100));
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        check(
          sRes === 'rejected:engine-disposed' &&
          dRes === 'disposed' &&
          readyFired === 0 &&
          logs.length === 0,
          `mid-prepare fullQuality: start=${sRes} phase=${dRes} readyFired=${readyFired} lateLogs=${logs.length}`
        );
        if (logs.length > 0) console.error('  late logs:', logs);
      } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origErr;
        await e.dispose();
      }
    }
  }

  // (3) Paused flow.transition(), stale transition dropped by newGame(), and dispose() mid-transition.
  {
    const e = makeEngine({ search: '?play' });
    try {
      e.use(flow());
      await e.start();
      const trEvents = [];
      e.events.on('flow:transition', ev => trEvents.push(ev.phase));

      e.flow.go('paused');
      const lockCountPaused = e.input.holders.filter(h => h.context === 'flow').length;
      let cb1 = 0;
      const p1 = e.flow.transition(() => { cb1++; }, { fade: 0.2 });
      await pumpTransition(e);
      await p1;
      const lockCountAfter1 = e.input.holders.filter(h => h.context === 'flow').length;
      check(
        !e.flow.transitioning &&
        cb1 === 1 &&
        trEvents.join(',') === 'start,end' &&
        e.flow.state === 'paused' &&
        e.time.frozen === true &&
        lockCountAfter1 === lockCountPaused && lockCountPaused === 1,
        `paused transition preserves freeze/lock: cb=${cb1} events=${trEvents.join(',')} state=${e.flow.state} frozen=${e.time.frozen} flowLocks=${lockCountAfter1}`
      );

      // Second transition switches out of paused to playing.
      let cb2 = 0;
      const p2 = e.flow.transition(() => { cb2++; e.flow.go('playing'); }, { fade: 0.2 });
      await pumpTransition(e);
      await p2;
      check(
        !e.flow.transitioning &&
        cb2 === 1 &&
        e.flow.state === 'playing' &&
        e.time.frozen === false,
        `second transition to playing: cb=${cb2} state=${e.flow.state} frozen=${e.time.frozen}`
      );

      // Stale transition interrupted mid-fade by session.newGame() must never run its callback.
      let staleCb = 0;
      const staleP = e.flow.transition(() => { staleCb++; }, { fade: 0.5 });
      await new Promise(r => setTimeout(r, 0));
      await e.dev.step(2 / 60, { render: false });
      assert.equal(e.flow.transitioning, true, 'stale transition should be mid-fade before newGame');
      const ngOk = await e.session.newGame();
      await pumpTransition(e);
      await staleP;
      check(
        ngOk === true && staleCb === 0 && !e.flow.transitioning && e.flow.state === 'playing',
        `stale transition dropped on newGame: ngOk=${ngOk} staleCb=${staleCb} transitioning=${e.flow.transitioning} state=${e.flow.state}`
      );

      // dispose() mid-transition must finish cleanly with zero TypeError.
      const trMid = e.flow.transition(() => {}, { fade: 0.5 }).then(
        () => 'resolved',
        err => `rejected:${err?.name}:${err?.message}`
      );
      await new Promise(r => setTimeout(r, 10));
      const dispErr = await e.dispose().then(() => null, err => err);
      const trRes = await trMid;
      check(
        dispErr === null && trRes === 'resolved' && e.phase === 'disposed',
        `dispose mid-transition clean: dispErr=${dispErr} transition=${trRes} phase=${e.phase}`
      );
    } finally {
      await e.dispose();
    }
  }

  // (4a) 20 consecutive session.newGame() restarts on one engine.
  {
    const e = makeEngine({ search: '?play' });
    try {
      e.use(flow());
      e.use(timeline());
      e.data.define.component('Counter', { v: 'f32' });
      const baseEnt = e.data.spawn({ Counter: { v: 1 } });
      let ngCount = 0;
      e.events.on('session:start', () => { ngCount++; });
      await e.start();

      // Establish baseline counts after one full warm-up cycle so lazy timeline setup is included.
      await e.dev.step(2 / 60, { render: false });
      e.timeline.play([{ wait: 5 }], { actors: [] });
      await e.session.newGame();
      await e.dev.step(2 / 60, { render: false });
      ngCount = 0;
      const baseCounts = e.dev.counts();
      const baseTracked = e.session.describe().tracked;
      const trackedKeys = ['listeners', 'fixed', 'frame', 'timers', 'jobs', 'commits'];
      const heapSeries = [];
      let allMatch = true;
      let droppedTotal = 0;
      let leakedActions = 0;

      for (let i = 1; i <= 20; i++) {
        // Play phase: spawn extra entity, add play timer, track listener, start cutscene, queue pending commit.
        await e.dev.step(2 / 60, { render: false });
        e.data.spawn({ Counter: { v: i } });
        e.time.after(5, () => { leakedActions++; });
        e.session.track(e.events.on('l1:ghost', () => { leakedActions++; }));
        e.timeline.play([{ wait: 5 }], { actors: [] });
        e._commits.request({ lag: 1, apply: () => { leakedActions++; }, fallback: () => 1 });
        const dropBefore = e._commits.stats.dropped;

        const ok = await e.session.newGame();
        if (!ok) allMatch = false;
        await e.dev.step(2 / 60, { render: false });
        droppedTotal += e._commits.stats.dropped - dropBefore;
        e.events.emit('l1:ghost');

        const c = e.dev.counts();
        const tr = e.session.describe().tracked;
        if (tr !== baseTracked || e.data.count !== 1 || e.data.columns.Counter.v[baseEnt] !== 1) {
          allMatch = false;
          console.error(`  cycle ${i} mismatch: tracked=${tr} (base ${baseTracked}) entities=${e.data.count}`);
        }
        for (const k of trackedKeys) {
          if (c[k] !== baseCounts[k]) {
            allMatch = false;
            console.error(`  cycle ${i} count ${k}=${c[k]} (base ${baseCounts[k]})`);
          }
        }
        maybeGc();
        heapSeries.push(heapMB());
      }
      const warmup = heapSeries.slice(0, 3);
      const steady = heapSeries.slice(3);
      const steadyDelta = Number((steady[steady.length - 1] - steady[0]).toFixed(2));
      console.log(`info newGame heapMB warmup(1-3)=[${warmup.join(', ')}] steady(4-20)=[${steady.join(', ')}] steadyDelta=${steadyDelta}MB`);
      check(
        allMatch && ngCount === 20 && leakedActions === 0 && droppedTotal >= 20,
        `20x session.newGame: allMatch=${allMatch} session:start=${ngCount} leakedActions=${leakedActions} droppedCommits=${droppedTotal}`
      );
    } finally {
      await e.dispose();
    }
  }

  // (4b) 20 consecutive createEngine + start + step + dispose cycles.
  {
    const baseListeners = process.listenerCount('unhandledRejection');
    const heapSeries = [];
    let listenerLeak = false;
    let errors = 0;
    const onErr = () => { errors++; };
    process.on('unhandledRejection', onErr);
    try {
      for (let i = 1; i <= 20; i++) {
        const e = makeEngine({ search: '?play', name: `l1-cycle-${i}` });
        try {
          await e.start();
          await e.dev.step(2 / 60, { render: true });
        } finally {
          await e.dispose();
        }
        const cur = process.listenerCount('unhandledRejection') - 1; // exclude our temporary onErr
        if (cur !== baseListeners) {
          listenerLeak = true;
          console.error(`  cycle ${i} unhandledRejection listeners=${cur} (base ${baseListeners})`);
        }
        maybeGc();
        heapSeries.push(heapMB());
      }
    } finally {
      process.off('unhandledRejection', onErr);
    }
    const warmup = heapSeries.slice(0, 3);
    const steady = heapSeries.slice(3);
    const steadyDelta = Number((steady[steady.length - 1] - steady[0]).toFixed(2));
    console.log(`info create/dispose heapMB warmup(1-3)=[${warmup.join(', ')}] steady(4-20)=[${steady.join(', ')}] steadyDelta=${steadyDelta}MB`);
    check(
      !listenerLeak && errors === 0,
      `20x createEngine/dispose: listenerLeak=${listenerLeak} baseListeners=${baseListeners} unhandledErrors=${errors}`
    );
  }
} finally {
  rmSync(saveDir, { recursive: true, force: true });
}

if (failed) {
  console.error(`[l1-lifecycle-check] FAILED (${failed})`);
  process.exit(1);
}
console.log('[l1-lifecycle-check] ok');
