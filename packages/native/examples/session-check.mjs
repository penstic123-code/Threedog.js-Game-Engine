#!/usr/bin/env node
// Verifies Shared Runtime Step 2b: session lifecycle, unified data tick, whole-tick mutex, GPU column sync, and data save validation.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const { createEngine } = await import('../src/engine.js');

const dir = mkdtempSync(join(tmpdir(), 'native-session-'));
const engines = [];

function trackEngine(opts = {}) {
  const e = createEngine({ state: true, gameplay: true, streaming: true, tools: true, data: true,
    title: 'Session Check',
    name: 'session-check',
    width: 64,
    height: 64,
    headless: true,
    warp: true,
    draw: () => {},
    saveDir: dir,
    ...opts,
  });
  engines.push(e);
  return e;
}

async function captureWarnings(fn) {
  const out = [];
  const origWarn = console.warn;
  const origErr = console.error;
  console.warn = console.error = (...a) => out.push(a.map(String).join(' '));
  try {
    return { value: await fn(), text: out.join('\n') };
  } finally {
    console.warn = origWarn;
    console.error = origErr;
  }
}

try {
  // 1. session.newGame() before engine.start() rejects with code 'session-early'.
  {
    const e = trackEngine();
    await assert.rejects(() => e.session.newGame(), err => err?.code === 'session-early');
  }

  // 2 & 3 & 4. Unified data tick, full newGame / load / quit lifecycle, and same-macrotask step gate.
  {
    const e = trackEngine({
      ui: { title: { title: 'Session Check' } },
      argv: ['--play'],
    });
    e.data.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
    e.data.define.component('Velocity', { x: 'f32', y: 'f32', z: 'f32' });
    e.data.system('move', { reads: ['Velocity'], writes: ['Position'] }, (p, v, dt) => {
      p.x += v.x * dt;
      p.y += v.y * dt;
      p.z += v.z * dt;
    });
    const player = e.data.spawn({ Position: { x: 1, y: 2, z: 3 }, Velocity: { x: 6, y: 0, z: 0 } });
    await e.start();
    assert.equal(e.session.playing, true, 'started with --play');
    assert.equal(e.ui.isOpen('title'), false);

    // 2. engine.data tick matches engine.time.tick and ignores direct data.step() increments.
    await e.dev.step(5 / 60, { render: false });
    assert.equal(e.time.tick, 5);
    assert.equal(e.data.snapshot().tick, 5);
    await e.data.step(1 / 60);
    assert.equal(e.time.tick, 5, 'direct data.step must not increment engine.time.tick');

    // Reset to clean tick 0 before lifecycle checks.
    assert.equal(await e.session.newGame(), true);
    assert.equal(e.time.tick, 0);

    // 3. Full newGame / load / quit lifecycle.
    e.data.spawn({ Position: { x: 10, y: 0, z: 0 }, Velocity: { x: 1, y: 0, z: 0 } });
    e.data.spawn({ Position: { x: 20, y: 0, z: 0 }, Velocity: { x: 2, y: 0, z: 0 } });
    e.data.spawn({ Position: { x: 30, y: 0, z: 0 }, Velocity: { x: 3, y: 0, z: 0 } });
    assert.equal(e.data.count, 4);

    await e.dev.step(30 / 60, { render: false });
    assert.equal(e.time.tick, 30);
    assert.ok(Math.abs(e.time.now('world') - 30 / 60) < 1e-9);
    const savedPosX = e.data.columns.Position.x[player];
    assert.ok(Math.abs(savedPosX - 4) < 1e-4, `expected player x ~4 after 30 ticks, got ${savedPosX}`);

    assert.equal(await e.saves.save('s1'), true);

    e.data.spawn({ Position: { x: 40, y: 0, z: 0 }, Velocity: { x: 0, y: 0, z: 0 } });
    e.data.spawn({ Position: { x: 50, y: 0, z: 0 }, Velocity: { x: 0, y: 0, z: 0 } });
    assert.equal(e.data.count, 6);
    await e.dev.step(20 / 60, { render: false });
    assert.equal(e.time.tick, 50);

    e.session.track(e.time.freeze('pause'));
    assert.equal(e.time.frozen, true);

    let commitApplied = 0;
    e._commits.request({ lag: 1, apply: () => { commitApplied++; }, fallback: () => 1 });

    // newGame() must reset time, entity count, tracked freeze handles, and invalidate pending commits.
    let commitBeforeNew = 0;
    e._commits.request({ lag: 1, apply: () => { commitBeforeNew++; }, fallback: () => 1 });
    const droppedBefore = e._commits.stats.dropped;
    assert.equal(await e.session.newGame(), true);
    assert.equal(e.time.tick, 0);
    assert.equal(e.time.now('real'), 0);
    assert.equal(e.data.count, 1);
    assert.equal(e.time.frozen, false, 'tracked pause handle cleaned up by newGame');
    assert.equal(e.session.playing, true);
    assert.ok(Math.abs(e.data.columns.Position.x[player] - 1) < 1e-5);
    await e.dev.step(2 / 60, { render: false });
    assert.equal(commitApplied, 0, 'commit from previous playthrough must not apply');
    assert.equal(commitBeforeNew, 0, 'commit from previous playthrough must not apply');
    assert.ok(e._commits.stats.dropped > droppedBefore, 'invalidated commit counted as dropped');

    // load('s1') restores saved world time (30 ticks = 0.5 s) and 4 saved entities while resetting session tick to 0.
    assert.equal(await e.session.load('s1'), true);
    assert.equal(e.time.tick, 0);
    assert.ok(Math.abs(e.time.now('world') - 30 / 60) < 1e-9);
    assert.equal(e.data.count, 4);
    assert.ok(Math.abs(e.data.columns.Position.x[player] - savedPosX) < 1e-4);
    assert.equal(e.session.playing, true);

    // Advance 20 more ticks with 2 more entities, then quit() back to title.
    e.data.spawn({ Position: { x: 60, y: 0, z: 0 }, Velocity: { x: 0, y: 0, z: 0 } });
    e.data.spawn({ Position: { x: 70, y: 0, z: 0 }, Velocity: { x: 0, y: 0, z: 0 } });
    await e.dev.step(20 / 60, { render: false });
    assert.equal(e.time.tick, 20);
    assert.equal(e.data.count, 6);

    assert.equal(await e.session.quit(), true);
    assert.equal(e.time.tick, 0);
    assert.equal(e.data.count, 1);
    assert.equal(e.session.playing, false);
    assert.equal(e.ui.isOpen('title'), true);
    assert.equal(e.dev.runState.state, 'title-frozen');

    // Leave title via dev.state.apply({ play: 1 }).
    const applied = await e.dev.state.apply({ play: 1 });
    assert.equal(applied.ok, true);
    assert.equal(e.session.playing, true);
    assert.equal(e.ui.isOpen('title'), false);

    // 4. Same-macrotask step after session.newGame() is gated while StateReplace holds the job.
    await e.dev.step(10 / 60, { render: false });
    assert.equal(e.time.tick, 10);
    const ngPromise = e.session.newGame();
    await e.dev.step(5 / 60, { render: false });
    await ngPromise;
    assert.equal(e.time.tick, 0);
    assert.equal(e.time.now('real'), 0);
    assert.equal(commitApplied, 0);
  }

  // 5. Mid-tick session.newGame() mutex while engine.data.step GPU readback Promise is pending.
  {
    const e = trackEngine({ search: '?play' });
    e.data.define.component('G', { x: 'f32' });
    e.data.define.component('C', { x: 'f32' });
    const baseEnt = e.data.spawn({ G: { x: 10 }, C: { x: 20 } });
    await e.start();
    // Register GPU system after start() once onBoot() has called setGpu().
    e.data.system('gpuInc', { reads: [], writes: ['G'], target: 'gpu' }, g => { g.x = g.x + 1; });
    e.data.system('cpuCopy', { reads: ['G'], writes: ['C'], target: 'js' }, (c, g) => { c.x = g.x * 2; });

    e.data.spawn({ G: { x: 99 }, C: { x: 0 } });
    assert.equal(e.data.count, 2);

    const order = [];
    const origEndFixed = e.input.endFixed.bind(e.input);
    e.input.endFixed = () => { order.push('endFixed'); origEndFixed(); };
    e.events.on('session:end', () => order.push('session:end'));
    e.events.on('session:start', () => order.push('session:start'));

    const tickP = e.dev.step(1 / 60, { render: false });
    assert.notEqual(e._tickInFlight, null, 'GPU readback tick sets _tickInFlight synchronously');
    const ngP = e.session.newGame();
    await Promise.all([tickP, ngP]);

    const endFixedIdx = order.indexOf('endFixed');
    const sessionEndIdx = order.indexOf('session:end');
    const sessionStartIdx = order.indexOf('session:start');
    assert.ok(endFixedIdx >= 0 && sessionEndIdx > endFixedIdx, `expected endFixed before session:end, got ${order.join(',')}`);
    assert.ok(sessionStartIdx > sessionEndIdx, `expected session:end before session:start, got ${order.join(',')}`);
    assert.equal(e.time.tick, 0);
    assert.equal(e.data.count, 1);
    await e.data.sync();
    assert.equal(e.data.columns.G.x[baseEnt], 10);
    assert.equal(e.data.columns.C.x[baseEnt], 20);
  }

  // 6. GPU-resident columns (where === 'gpu') auto-synced on saves.save() and session.load().
  {
    const e = trackEngine({ search: '?play' });
    e.data.define.component('G', { x: 'f32' });
    const id = e.data.spawn({ G: { x: 5 } });
    await e.start();
    e.data.system('gpuOnly', { reads: [], writes: ['G'], target: 'gpu' }, g => { g.x = g.x + 3; });

    await e.dev.step(5 / 60, { render: false });
    assert.equal(e.data.hasGpuColumns(), true, 'GPU column should stay GPU-resident before save');
    assert.equal(await e.saves.save('gpu-only'), true);

    await e.dev.step(5 / 60, { render: false });
    assert.equal(await e.session.load('gpu-only'), true);
    await e.data.sync();
    assert.equal(e.time.tick, 0);
    assert.ok(Math.abs(e.time.now('world') - 5 / 60) < 1e-9);
    assert.equal(e.data.columns.G.x[id], 20, '5 + 5 * 3 = 20 after restoring 5-tick save');
  }

  // 6b. 自动存档和手动存档走同一条 saves.save：GPU 列先同步（_beforeAccess），不会抛 data-world-gpu
  {
    const e = trackEngine({ search: '?play' });
    e.data.define.component('G', { x: 'f32' });
    e.data.spawn({ G: { x: 5 } });
    await e.start();
    e.data.system('gpuAuto', { reads: [], writes: ['G'], target: 'gpu' }, g => { g.x = g.x + 1; });
    let written = 0; e.events.on('save:written', () => written++);
    e.saves.autosave(3 / 60 / 60);   // every 3 fixed steps
    const { text: warnings } = await captureWarnings(async () => { for (let i = 0; i < 8; i++) await e.dev.step(1 / 60, { render: false }); await e.saves.flush(); });
    assert.equal(e.dev.error, null, `autosave with GPU columns failed: ${e.dev.error?.message}`);
    assert.ok(written >= 1, `no autosave was written (${JSON.stringify(warnings)})`);
    assert.equal(await e.saves.check('auto'), null);
  }

  // 7. Schema evolution (warnOnce + 0 fallback) and corruption refusal on 'data' save part.
  {
    const slotEvo = {
      format: 1,
      savedAt: Date.now(),
      versions: { data: 1 },
      parts: {
        data: {
          highWater: 1,
          tick: 12,
          entities: [
            {
              id: 0,
              components: {
                OldComp: { foo: 42 },
                Position: { x: 7, y: 8, extra: 99 },
              },
            },
          ],
        },
      },
    };
    const slotBadId = {
      format: 1,
      savedAt: Date.now(),
      versions: { data: 1 },
      parts: {
        data: {
          highWater: 1,
          tick: 3,
          entities: [{ id: 999999, components: { Position: { x: 1, y: 2, z: 3 } } }],
        },
      },
    };
    const slotBadNum = {
      format: 1,
      savedAt: Date.now(),
      versions: { data: 1 },
      parts: {
        data: {
          highWater: 1,
          tick: 3,
          entities: [{ id: 0, components: { Position: { x: 'bad', y: 2, z: 3 } } }],
        },
      },
    };
    writeFileSync(join(dir, 'evo.json'), JSON.stringify(slotEvo), 'utf8');
    writeFileSync(join(dir, 'bad-id.json'), JSON.stringify(slotBadId), 'utf8');
    writeFileSync(join(dir, 'bad-num.json'), JSON.stringify(slotBadNum), 'utf8');

    const e = trackEngine({ search: '?play' });
    e.data.define.component('Position', { x: 'f32', y: 'f32', z: 'f32' });
    const id = e.data.spawn({ Position: { x: 1, y: 2, z: 3 } });
    await e.start();

    const evoRes = await captureWarnings(() => e.saves.load('evo'));
    assert.equal(evoRes.value, true, 'unknown component/field must drop cleanly and load');
    assert.match(evoRes.text, /save-value/, 'dropping unknown component/field must warn with save-value');
    assert.equal(e.data.columns.Position.x[id], 7);
    assert.equal(e.data.columns.Position.y[id], 8);
    assert.equal(e.data.columns.Position.z[id], 0, 'missing field defaults to 0');

    // Step to advance tick and verify corrupt loads fail cleanly and leave current playthrough intact.
    await e.dev.step(4 / 60, { render: false });
    const tickBeforeBad = e.time.tick;
    let failedEvents = 0;
    e.events.on('session:failed', () => { failedEvents++; });

    const badIdRes = await captureWarnings(() => e.session.load('bad-id'));
    assert.equal(badIdRes.value, false, 'out-of-bounds entity id must be refused');
    assert.equal(failedEvents, 1);
    assert.equal(e.time.tick, tickBeforeBad);
    assert.equal(e.data.count, 1);
    assert.equal(e.data.columns.Position.x[id], 7);

    const badNumRes = await captureWarnings(() => e.session.load('bad-num'));
    assert.equal(badNumRes.value, false, 'non-numeric field value must be refused');
    assert.equal(failedEvents, 2);
    assert.equal(e.time.tick, tickBeforeBad);
    assert.equal(e.data.columns.Position.x[id], 7);
  }

  console.log('[session-check] ok');
} finally {
  for (const e of engines) await e.dispose();
  rmSync(dir, { recursive: true, force: true });
}
