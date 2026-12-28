// M1 P0-5 (Core unit test, zero GPU/browser):
// Verifies fixed-step error tiering & damaged simulation isolation across core/engine/loop.js,
// core/engine/runtime.js, core/base/errors.js, and core/saves/stateReplace.js:
// 1. picture & ui modules throwing in fixed soft-degrade once via module:disabled and simulation continues (with and without dev).
// 2. gameplay onFixed / fixedLate / async compute throwing mid-step reports engine:error ONCE with original stack location,
//    never formats "[object Object]", never advances committed tick, restores _curModule in finally, and blocks state/save access on the damaged instance.
import assert from 'node:assert/strict';
import { Events } from '../core/base/Events.js';
import { Runtime } from '../core/engine/runtime.js';
import { loopMethods, safe } from '../core/engine/loop.js';
import { StateReplace } from '../core/saves/stateReplace.js';

function makeHarness({ withDev = true } = {}) {
  const events = new Events();
  const dropped = [];
  const modState = new Map();
  const hooks = { fixed: [], frame: [], afterRender: [] };
  const ac = new AbortController();
  let tick = 0;

  const engine = {
    phase: 'running',
    ready: true,
    signal: ac.signal,
    dev: withDev ? { error: null } : null,
    events,
    _runtime: new Runtime(false),
    _hookErrors: new Set(),
    _softErrors: [],
    _modState: modState,
    _hooks: hooks,
    _fixed: [],
    _fixedLate: [],
    _curModule: null,
    _inStart: false,
    _played: false,
    _commits: { tick: () => {} },
    time: {
      get tick() { return tick; },
      frozen: false,
      still: false,
      stepBlend: 0,
      _beginStep() { tick++; },
      _endStep() {},
      _frozenStep() {},
      freeze() { this.frozen = true; },
    },
    input: { beginFixed() {}, endFixed() {}, endFrame() {} },
    host: {
      reportSoft: () => {},
      poll: () => {},
      drawReady: () => null,
      present: () => {},
    },
    _dropTracked(name) { dropped.push(name); },
    _setModState(m, st) {
      modState.set(m.name, st);
      if (st === 'disabled') hooks.fixed = hooks.fixed.filter(h => h.name !== m.name);
    },
    _beginFixed: loopMethods._beginFixed,
    _fixedTail: loopMethods._fixedTail,
    _fixedStep: loopMethods._fixedStep,
    _runHooks: loopMethods._runHooks,
  };
  engine._beginFixed = engine._beginFixed.bind(engine);
  engine._fixedTail = engine._fixedTail.bind(engine);
  engine._fixedStep = engine._fixedStep.bind(engine);
  engine._runHooks = engine._runHooks.bind(engine);
  const stateReplace = new StateReplace(engine);
  return { engine, stateReplace, dropped };
}

// ---- Case 1: picture & ui module fixed-step throws soft-degrade once and simulation continues ----
for (const withDev of [true, false]) {
  const { engine, dropped } = makeHarness({ withDev });
  const disabled = [];
  const errors = [];
  engine.events.on('module:disabled', d => disabled.push(d));
  engine.events.on('engine:error', e => errors.push(e));

  const picMod = { name: 'brokenPic', type: 'picture' };
  const uiMod = { name: 'brokenUi', type: 'ui' };
  engine._modState.set(picMod.name, 'running');
  engine._modState.set(uiMod.name, 'running');
  let picCalls = 0, uiCalls = 0, gameTicks = 0;

  engine._hooks.fixed.push(
    { name: picMod.name, mod: picMod, fn() { picCalls++; throw new Error('pic-fixed-boom'); } },
    { name: uiMod.name, mod: uiMod, fn() { uiCalls++; throw new Error('ui-fixed-boom'); } },
  );
  engine._fixed.push(() => { gameTicks++; });

  // Step 1: picture & ui throw once -> soft disabled, simulation step commits!
  await engine._fixedStep();
  assert.equal(engine._runtime.failure, null, `withDev=${withDev}: picture/ui throw must NOT poison runtime`);
  assert.equal(engine._runtime.halted, false, `withDev=${withDev}: picture/ui throw must NOT halt runtime`);
  assert.equal(engine._runtime.committed, 1, `withDev=${withDev}: committed tick must advance`);
  assert.equal(engine._curModule, null, `withDev=${withDev}: _curModule must be restored`);
  assert.equal(picCalls, 1);
  assert.equal(uiCalls, 1);
  assert.equal(gameTicks, 1);
  assert.deepEqual(disabled.map(d => d.name).sort(), ['brokenPic', 'brokenUi']);
  assert.deepEqual(dropped.sort(), ['brokenPic', 'brokenUi']);
  assert.equal(errors.length, 0);

  // Step 2: disabled modules never run again; gameplay keeps advancing
  await engine._fixedStep();
  assert.equal(engine._runtime.committed, 2);
  assert.equal(picCalls, 1);
  assert.equal(uiCalls, 1);
  assert.equal(gameTicks, 2);
  assert.equal(disabled.length, 2);
}
console.log('ok   Case 1: picture & ui fixed-step throws soft-degrade once and simulation continues (withDev=true/false)');

// ---- Case 2: gameplay throw mid-step (sync onFixed, fixedLate, async compute) ----
for (const mode of ['sync-onFixed', 'fixedLate', 'async-compute']) {
  for (const withDev of [true, false]) {
    const { engine, stateReplace } = makeHarness({ withDev });
    const errors = [];
    engine.events.on('engine:error', e => errors.push(e));
    let gold = 100;
    let shouldFail = false;

    if (mode === 'sync-onFixed') {
      engine._fixed.push(() => {
        if (!shouldFail) return;
        gold -= 40;
        throw new Error('debit-before-grant-sync');
      });
    } else if (mode === 'fixedLate') {
      engine._fixedLate.push(() => {
        if (!shouldFail) return;
        gold -= 40;
        throw new Error('debit-before-grant-late');
      });
    } else {
      engine._runtime.compute = async () => {
        if (!shouldFail) return;
        gold -= 40;
        throw new Error('debit-before-grant-async');
      };
    }

    // Step 1 succeeds cleanly
    await engine._fixedStep();
    assert.equal(engine._runtime.committed, 1);

    // Step 2 throws after partial debit
    shouldFail = true;
    await assert.rejects(async () => engine._fixedStep(), /debit-before-grant/);

    assert.equal(gold, 60, 'partial JS write happened in memory');
    assert.equal(engine._runtime.committed, 1, `${mode}: committed tick must NOT advance`);
    assert.equal(engine._runtime.halted, true, `${mode}: damaged runtime must halt`);
    assert.ok(engine._runtime.failure instanceof Error, `${mode}: failure must be set`);
    assert.equal(engine._curModule, null, `${mode}: _curModule must be restored in finally`);
    assert.equal(errors.length, 1, `${mode} (withDev=${withDev}): engine:error must fire exactly once`);
    assert.ok(engine._runtime.error, `${mode} (withDev=${withDev}): engine._runtime.error must be populated`);
    assert.ok(!String(engine._runtime.error.where).includes('[object Object]'));
    assert.ok(engine._runtime.error.at, 'original stack frame must be preserved');

    // StateReplace MUST reject state/save access on damaged runtime!
    await assert.rejects(async () => stateReplace._beforeAccess(), /debit-before-grant/);
    const submitted = await stateReplace.submit(() => true);
    assert.equal(submitted, false, `${mode}: stateReplace.submit must refuse damaged instance`);
  }
}
console.log('ok   Case 2: sync onFixed, fixedLate, and async compute throws isolate damaged runtime & fire engine:error once');

// ---- Case 3: module hook returning a Promise formats clean module name (never "[object Object]" or duplicate suffix)
// and synchronous gameplay module throw restores _curModule in finally ----
{
  const { engine } = makeHarness({ withDev: true });
  const mod = { name: 'asyncRulesMod', type: 'rules' };
  engine._modState.set(mod.name, 'running');
  engine._hooks.fixed.push({ name: mod.name, mod, fn: async () => {} });
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...a) => warns.push(a.join(' '));
  try {
    await engine._fixedStep();
  } catch (err) {
    warns.push(String(err?.message ?? err));
  } finally {
    console.warn = origWarn;
  }
  const msg = warns.join('\n');
  assert.match(msg, /fixed hook of module asyncRulesMod returned a Promise/);
  assert.ok(!msg.includes('[object Object]'), `unexpected [object Object] in: ${msg}`);
  assert.ok(!msg.includes('of module asyncRulesMod of module asyncRulesMod'), `duplicated module suffix in: ${msg}`);
  assert.equal(engine._curModule, null, '_curModule must be null after hook completes');

  const { engine: e2 } = makeHarness({ withDev: true });
  const badMod = { name: 'throwingRulesMod', type: 'rules' };
  e2._modState.set(badMod.name, 'running');
  e2._hooks.fixed.push({ name: badMod.name, mod: badMod, fn() { throw new Error('rules-sync-boom'); } });
  await assert.rejects(async () => e2._fixedStep(), /rules-sync-boom/);
  assert.equal(e2._curModule, null, '_curModule must be restored in finally after gameplay module throw');
}
console.log('PASS p0-loop-error-isolation: all P0-5 core invariants verified');
