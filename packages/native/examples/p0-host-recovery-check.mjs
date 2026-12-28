// M1 P0-5 (Native host recovery fixture, WARP):
// Reproduces half-applied gameplay debit before item grant in real Native engine + FsSaveStore + faults.js:
// 1. Persists a known-good save (gold=100, items=0).
// 2. Triggers gameplay failure mid-fixed-step (gold=60, throws before items++).
// 3. Verifies: committed tick does not advance, engine:error fires once, faults.fatal does NOT overwrite the good save
//    with corrupted state, old instance rejects save access, host disposes damaged instance and spawns a fresh instance
//    that loads the untouched good save (gold=100, items=0) — tested for both dev=true and dev=false.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const { createEngine } = await import('../src/engine.js');
const { runWithRecovery } = await import('../src/launch.js');

for (const dev of [true, false]) {
  const saveDir = mkdtempSync(join(tmpdir(), `td-p05-host-${dev ? 'dev' : 'rel'}-`));
  try {
    let gold = 100, items = 0, shouldFail = false;
    const errorEvents = [];
    const e1 = createEngine({
      title: 'p05-host-1',
      width: 64,
      height: 64,
      headless: true,
      warp: true,
      picture: false,
      dev,
      devRoot: saveDir,
      tools: dev,
      state: { files: true },
      saveDir,
      saveKey: 'p05-recovery',
      quality: { preset: 'low', rt: false, upscaler: 'off' },
    });
    e1.events.on('engine:error', info => errorEvents.push(info));
    e1.saves.define('wallet', {
      save: () => ({ gold, items }),
      load: d => { gold = d.gold; items = d.items; },
    });
    e1.onFixed(() => {
      if (!shouldFail) return;
      gold -= 40; // partial debit before failure
      throw new Error('item-delivery-failed');
    });
    await e1.start();

    // Advance 1 clean step and write good save to both auto slot and manual slot
    await e1._step(1 / 60, { render: false, describe: false });
    assert.equal(e1._runtime.committed, 1);
    assert.equal(await e1.saves.save(e1.saves.autoSlot()), true);
    assert.equal(await e1.saves.save('checkpoint'), true);

    // Trigger partial debit + throw
    shouldFail = true;
    await assert.rejects(
      async () => e1._step(1 / 60, { render: false, describe: false }),
      /item-delivery-failed/,
    );
    assert.equal(e1._runtime.committed, 1, `dev=${dev}: committed tick must stay at 1`);
    assert.equal(e1._runtime.halted, true);
    assert.equal(errorEvents.length, 1, `dev=${dev}: engine:error must fire exactly once`);

    // Even if faults fatal triggers on this damaged instance, it MUST NOT overwrite auto slot with gold=60!
    e1.faults?.switchFatal?.(e1._runtime.failure);
    await new Promise(r => setTimeout(r, 150));

    // Old damaged instance rejects direct saves
    const badSave = await e1.saves.save('checkpoint').catch(() => false);
    assert.equal(badSave, false, `dev=${dev}: damaged instance must refuse saving corrupted state`);

    // Host disposes damaged instance and builds a brand-new instance from the last good save
    await e1.dispose();

    let freshGold = -1, freshItems = -1;
    const e2 = createEngine({
      title: 'p05-host-2',
      width: 64,
      height: 64,
      headless: true,
      warp: true,
      picture: false,
      dev,
      devRoot: saveDir,
      tools: dev,
      state: { files: true },
      saveDir,
      saveKey: 'p05-recovery',
      quality: { preset: 'low', rt: false, upscaler: 'off' },
    });
    e2.saves.define('wallet', {
      save: () => ({ gold: freshGold, items: freshItems }),
      load: d => { freshGold = d.gold; freshItems = d.items; },
    });
    await e2.start();
    assert.equal(await e2.saves.load(e2.saves.autoSlot()), true, `dev=${dev}: auto slot must remain intact`);
    assert.equal(freshGold, 100, `dev=${dev}: auto slot must preserve gold=100 (no corrupted overwrite)`);
    assert.equal(freshItems, 0);
    freshGold = -1;
    assert.equal(await e2.saves.load('checkpoint'), true, `dev=${dev}: checkpoint slot must load cleanly`);
    assert.equal(freshGold, 100, `dev=${dev}: checkpoint must preserve gold=100`);
    assert.equal(freshItems, 0);
    await e2.dispose();
    console.log(`ok   Native host recovery (dev=${dev}): damaged instance isolated, good save preserved, rebuilt instance restored gold=100`);
  } finally {
    rmSync(saveDir, { recursive: true, force: true });
  }
}

// ---- Case 2: Live _loop() fixed-step failure + automatic host recovery via runWithRecovery (zero spurious 'frame' log) ----
{
  const saveDir = mkdtempSync(join(tmpdir(), 'td-p05-live-loop-'));
  try {
    let gold = 100, items = 0, injectBoom = false;
    let firstLevels = null;
    const tried = [], restored = [];
    const ctrl = await runWithRecovery(
      onFatal => createEngine({
        title: 'p05-live-recover',
        width: 64,
        height: 64,
        headless: true,
        warp: true,
        picture: false,
        dev: false,
        tools: false,
        state: { files: true },
        saveDir,
        saveKey: 'p05-live',
        onFatal: async entry => {
          firstLevels = ctrl?.engine?.faults?.describe()?.last?.map(x => x.level) ?? null;
          await onFatal(entry);
        },
      }),
      async (e, { isRecovery }) => {
        if (isRecovery) {
          gold = -1; items = -1;
          // A slot which passed the structural check can disappear before load.
          const load = e.saves.load.bind(e.saves);
          e.saves.load = async slot => {
            tried.push(slot);
            if (slot === 'latest') await e.saves.erase(slot);
            return load(slot);
          };
        }
        e.saves.define('wallet', {
          save: () => ({ gold, items }),
          load: d => { gold = d.gold; items = d.items; },
        });
        e.saves.autosave(3, { keep: 3 });
        e.onFixed(() => {
          if (!isRecovery && injectBoom) {
            injectBoom = false;
            gold -= 40;
            throw new Error('live-fixed-boom');
          }
        });
      },
      { maxRecoveries: 1, onRecovered: () => restored.push(gold) },
    );
    const e1 = ctrl.engine;
    await e1._step(1 / 60, { render: false, describe: false });
    const backup = e1.saves.autoSlot();
    assert.equal(await e1.saves.save(backup), true);
    // Ensure the two saves sort unambiguously even with millisecond timestamps.
    await new Promise(r => setTimeout(r, 20));
    assert.equal(await e1.saves.save('latest'), true);

    // Run real _loop() and trigger mid-step failure
    injectBoom = true;
    e1._runtime.halted = false;
    e1._loop();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && !ctrl.waitForRecovery()) {
      await new Promise(r => setTimeout(r, 15));
    }
    const recoveryPromise = ctrl.waitForRecovery();
    assert.ok(recoveryPromise, 'live _loop() simulation failure must trigger host recovery via onFatal');
    const e2 = await recoveryPromise;
    assert.equal(e1.phase, 'disposed', 'damaged live instance must be disposed');
    assert.equal(ctrl.engine, e2, 'ctrl.engine must update to rebuilt live instance');
    assert.deepEqual(tried, ['latest', backup], 'a checked but missing slot must not stop recovery');
    assert.deepEqual(restored, [100], 'only a successful load announces recovery');
    assert.deepEqual(firstLevels, ['game', 'fatal'], `live _loop() must NOT emit spurious 'frame' fault, got ${JSON.stringify(firstLevels)}`);
    assert.equal(gold, 100, `rebuilt instance from runWithRecovery with rotating autosaves (keep=3) must restore gold=100, got ${gold}`);
    assert.equal(items, 0);
    await e2._step(1 / 60, { render: false, describe: false });
    await e2.dispose();
    console.log('ok   Live _loop() fatal isolation + runWithRecovery automatic rebuild verified (zero spurious frame fault)');
  } finally {
    rmSync(saveDir, { recursive: true, force: true });
  }
}

// ---- Case 3: Zero-tool release mode (dev:false, tools:false) listener throw + page:hidden MUST NOT overwrite auto.json ----
{
  const { readFileSync } = await import('node:fs');
  const saveDir = mkdtempSync(join(tmpdir(), 'td-p05-notools-autosave-'));
  try {
    let gold = 100;
    const e = createEngine({
      title: 'p05-notools-autosave',
      width: 64,
      height: 64,
      headless: true,
      warp: true,
      picture: false,
      dev: false,
      tools: false,
      state: { files: true },
      saveDir,
      saveKey: 'p05-notools',
    });
    e.saves.define('w', { save: () => ({ gold }), load: d => { gold = d.gold; } });
    e.events.on('buy', () => { gold = 60; throw new Error('half-debit-listener'); });
    await e.start();
    await e._step(1 / 60, { render: false, describe: false });
    e.saves.autosave(10);
    assert.equal(await e.saves.save('auto'), true);
    e.events.emit('buy');
    assert.ok(e._runtime.error, 'listener gameplay throw must populate _runtime.error even when tools:false');
    e.events.emit('page:hidden');
    await e.saves.flush();
    const saved = JSON.parse(readFileSync(join(saveDir, 'auto.json'), 'utf8'));
    assert.equal(saved.parts.w.gold, 100, `tools:false page:hidden autosave must preserve gold=100, got ${saved.parts.w.gold}`);
    await e.dispose();
    console.log('ok   Zero-tool (dev:false, tools:false) listener error blocks page:hidden corrupted autosave overwrite');
  } finally {
    rmSync(saveDir, { recursive: true, force: true });
  }
}
console.log('PASS p0-host-recovery-check');
