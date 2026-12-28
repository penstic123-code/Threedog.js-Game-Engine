// Engineering checks for the four explicit state configurations.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEngine, runFrames } from 'threedog-native/core';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const root = mkdtempSync(join(tmpdir(), 'threedog-rebuild-state-'));

try {
  for (const files of [false, true]) for (const restart of [false, true]) {
    const saveDir = join(root, `${files}-${restart}`);
    const make = () => createEngine({
      headless: true, warp: true, width: 64, height: 64, saveDir,
      state: { files, restart }, draw() {},
    });
    const e = make();
    const state = { ammo: 3 };
    try {
      assert.equal(e.saves.store != null, files);
      if (files && !e.saves.ready) assert.throws(() => e.saves.list(), { code: 'save-index-pending' });
      if (!files) assert.throws(() => e.saves.save('slot'), { code: 'save-files-disabled' });
      if (!restart) assert.throws(() => e.session.newGame(), { code: 'session-restart-disabled' });

      e.saves.define('round', { state });
      const blocker = { armed: false };
      e.saves.define('blocker', {
        save: () => ({ armed: blocker.armed }),
        load(d) {
          if (d.armed) throw new Error('reject candidate');
          blocker.armed = d.armed;
        },
      });
      await e.start();
      assert.equal(e.session._base != null, restart);

      const held = Promise.withResolvers();
      let removed = 0;
      const baseline = e.session._base;
      e.use({ name: 'lateFailure', install(_e, ctx) {
        ctx.saves.define('aborted', { state: { n: 7 }, initial: { n: 7 } });
        ctx.track({ remove() { ++removed; } });
      }, async init() { await held.promise; throw new Error('injected late rejection'); } });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(e.saves.providers.has('aborted'), false);
      held.resolve();
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(removed, 1);
      assert.equal(e.session._base, baseline);
      assert.equal(e.saves.providers.has('aborted'), false);

      const opening = e.saves.collect();
      const candidate = structuredClone(opening);
      candidate.parts.round.ammo = 99;
      candidate.parts.blocker.armed = true;
      const epoch = e.saves.generation;
      assert.equal(await e.saves.apply(candidate), false);
      assert.equal(state.ammo, 3);
      assert.equal(e.saves.generation, epoch);

      const late = { ammo: 17 };
      if (restart) {
        const restartBase = e.session._base;
        for (const opts of [{}, { initial: [] }, { initial: () => Promise.reject(Error('async initial')) }]) {
          assert.throws(() => e.saves.define('late', { state: late, ...opts }),
            err => err.code === 'save-initial-required' && /before start/.test(err.fix));
          assert.equal(e.session._base, restartBase);
          assert.equal(e.saves.providers.has('late'), false);
        }
      }
      e.saves.define('late', { state: late, initial: { ammo: 8 } });
      state.ammo = 5;
      if (files) assert.equal(await e.saves.save('slot'), true);
      if (restart) {
        assert.equal(await e.session.newGame(), true);
        assert.deepEqual([state.ammo, late.ammo], [3, 8]);
      }
      if (files) {
        assert.equal(await e.saves.load('slot'), true);
        assert.equal(state.ammo, 5);
      }

      const committed = e._runtime.committed;
      let cancelled;
      e.onFixed(() => {
        --state.ammo;
        cancelled = files ? e.saves.save('slot') : e.saves.apply(opening);
        assert.ok(cancelled instanceof Promise);
        throw new Error('injected failed step');
      });
      await assert.rejects(async () => runFrames(e, 1), /injected failed step/);
      assert.equal(await cancelled, false);
      assert.equal(e._runtime.committed, committed);
      assert.throws(() => e.saves.collect(), /injected failed step/);
      if (files) await e.saves.flush();
    } finally {
      await e.dispose();
    }

    const reopened = make();
    try {
      const recovered = { ammo: 0 };
      reopened.saves.define('round', { state: recovered });
      await reopened.start();
      if (files) {
        assert.equal(await reopened.saves.load('slot'), true);
        assert.equal(recovered.ammo, 5);
        recovered.ammo = 8;
        const saving = reopened.saves.save('slot');
        await reopened.dispose();
        assert.equal(await saving, true);
      }
    } finally {
      await reopened.dispose();
    }
  }
  // A genuine rows system has already written part of a column when mandatory work fails.
  const world = createEngine({ headless: true, warp: true, width:64, height:64, draw() {}, data:true,
    state: {files:false, restart:false} });
  try {
    const w = world.data;
    w.define.component('X', { n:'f32' });
    for (let i=0; i<3; i++) w.spawn({X:{n:i}});
    const apply = w.system('inc', {rows:true,writes:['X']}, (x,i) => { x.n[i]++; });
    await world.start();
    await runFrames(world, 2);
    const ref = [2,3,4];
    assert.deepEqual([...w.columns.X.n.slice(0,3)], ref);
    apply.remove();
    await runFrames(world, 1);
    assert.deepEqual([...w.columns.X.n.slice(0,3)], ref);
    const before = world._runtime.committed, frames = world.renderCount;
    w.system('broken', {rows:true,writes:['X']}, (x,i) => { x.n[i]++; if (i===1) throw new Error('row rejected'); });
    await assert.rejects(runFrames(world,1), /row rejected/);
    assert.deepEqual([...w.columns.X.n.slice(0,3)], [3,4,4]);
    assert.throws(() => world.saves.collect(), /row rejected/);
    await assert.rejects(runFrames(world,1), /row rejected/);
    assert.deepEqual([world._runtime.committed,world.renderCount],[before,frames]);
  } finally { await world.dispose(); }
} finally {
  rmSync(root, { recursive: true, force: true });
}
