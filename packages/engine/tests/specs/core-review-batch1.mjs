// Regression guards for core review batch 1 fixes (startup/loading, stacks, input contexts, camera, skip, ops.undo, owned, holds, rebind).
// Run: npm test -- "Core batch1"

const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'Core batch1: failed non-critical module with isReady() does not stall start() or loading.view().done',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-ready' });
        E.loading.timeoutMs = 1500;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        E.use({
          name: 'brokenOpt',
          type: 'picture',
          init() { throw new Error('brokenOpt init failed'); },
          isReady() { return false; },
        });
        let startErr = null;
        try { await E.start(); } catch (err) { startErr = err.message; }
        const view = E.loading.view(), rs = E.runState;
        [console.error, console.warn] = quiet;
        E.dispose();
        return { startErr, done: view.done, state: rs.state };
      });
      check('start() resolves without timing out on the failed non-critical module', r.startErr === null, JSON.stringify(r));
      check('loading.view().done is true and runState is not stuck in loading', r.done === true && r.state !== 'loading', JSON.stringify(r));
    },
  },
  {
    name: 'Core batch1: stacks load preserves non-saved system entries; stacks.changed handles functions and circular objects',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-stacks' });
        await E.start();
        E.stacks.define('cb1.num', { base: 1 });
        const g = E.mod('cb1.num', { owner: 'hero', set: 2, layer: 'game' });
        const saved = E.saves.collect();
        g.remove();
        const sys = E.mod('cb1.num', { owner: 'hero', set: 9, layer: 'system' });
        await E.saves.apply(saved);
        const afterLoad = E.stacks.get('cb1.num').value();
        sys.remove();
        const afterRemove = E.stacks.get('cb1.num').value();

        const fnA = () => 1, fnB = () => 2;
        E.stacks.define('cb1.fn', { kind: 'value', base: fnA, save: false });
        E.mod('cb1.fn', { owner: 'g', set: fnB });
        const fnChanged = E.stacks.changed(10).some(x => x.name === 'cb1.fn');

        const cyc = {}; cyc.self = cyc;
        E.stacks.define('cb1.cyc', { kind: 'value', base: null, save: false });
        E.mod('cb1.cyc', { owner: 'g', set: cyc });
        let descErr = null;
        try { E.stacks.changed(10); } catch (err) { descErr = err.message; }
        E.dispose();
        return { afterLoad, afterRemove, fnChanged, descErr };
      });
      check('system-layer entry survives a load with the same owner on game layer, and its handle still removes it', r.afterLoad === 9 && r.afterRemove === 1, JSON.stringify(r));
      check('stacks.changed detects a different function value and survives circular objects', r.fnChanged === true && r.descErr === null, JSON.stringify(r));
    },
  },
  {
    name: 'Core batch1: same-frame tap does not leak across input context switch or stick muted; rebind validates keys',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-input' });
        await E.start();
        E.input.define('board', { context: 'walk', keys: ['KeyF'] });
        E.input.define('exit', { context: 'vehicle', keys: ['KeyF'] });
        let leaked = false, nextPress = false;
        // same-frame tap (down + up) before fixed step, then push vehicle context
        E.input._keyDown('KeyF', 'keyboard');
        E.input._keyUp('KeyF');
        E.input.push('vehicle');
        const h = E.onFixed(() => { if (E.input.pressed('exit')) leaked = true; });
        E.step(1 / 60, { render: false, describe: false });
        h.remove();
        // next real press must NOT be swallowed by _muted
        E.input._keyDown('KeyF', 'keyboard');
        const h2 = E.onFixed(() => { if (E.input.pressed('exit')) nextPress = true; });
        E.step(1 / 60, { render: false, describe: false });
        h2.remove();
        E.input._keyUp('KeyF');

        let badCode = null;
        try { E.input.rebind('board', ['']); } catch (err) { badCode = err.code; }
        E.dispose();
        return { leaked, nextPress, badCode };
      });
      check('same-frame tap does not trigger the new context action and does not mute the next real press', r.leaked === false && r.nextPress === true, JSON.stringify(r));
      check('input.rebind rejects invalid key names with input-keys', r.badCode === 'input-keys', JSON.stringify(r));
    },
  },
  {
    name: 'Core batch1: camera 0x0 canvas, skip dispose, ops.undo revision, owned.at tick, null freeze value',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-misc' });
        await E.start();

        // 1. 0x0 canvas on camera swap must not produce NaN aspect
        const c = E.renderer.domElement, w0 = c.width, h0 = c.height;
        c.width = 0; c.height = 0;
        const cam = new THREE.PerspectiveCamera(60, 1.5, 0.1, 100);
        E.camera = cam;
        const aspectFinite = Number.isFinite(cam.aspect);
        c.width = w0; c.height = h0;

        // 2. ops.undo returns revision on success and updated revision on failure
        E.ops.define('cb1.ok', { run: () => 1, undo: () => {} });
        E.ops.define('cb1.bad', { run: () => 1, undo: () => { throw new Error('undo boom'); } });
        const uOk = E.ops.undo('cb1.ok', {}, 1), revAfterOk = E.ops.revision;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const uBad = E.ops.undo('cb1.bad', {}, 1), revAfterBad = E.ops.revision;
        E.error = null; E.stacks.get('freeze').release('error');
        [console.error, console.warn] = quiet;

        // 3. owned.at records engine.time.tick (not null)
        E.step(0.1, { render: false, describe: false });
        E.autoView.manual('far');
        const ownedAt = E._owned.get('view.far')?.at;

        // 4. runState survives a freeze entry with value: null
        const fz = E.mod('freeze', { owner: 'raw-null', value: null });
        const rsState = E.runState.state;
        fz.remove();

        // 5. skip stops cleanly if a timer disposes the engine mid-skip
        let skipCallsAfterDispose = 0;
        E.use({ name: 'cb1Skip', type: 'rules', install: () => ({}), skip() { if (E.disposed) skipCallsAfterDispose++; } });
        E.clock.after(1, () => E.dispose());
        await E.skip({ seconds: 5 });

        return { aspectFinite, uOkRev: uOk.revision, revAfterOk, uBadRev: uBad.revision, revAfterBad, ownedAt, rsState, skipCallsAfterDispose };
      });
      check('swapping camera on a 0x0 canvas keeps aspect finite', r.aspectFinite === true, JSON.stringify(r));
      check('ops.undo returns matching revision on success and bumped revision on failure', r.uOkRev === r.revAfterOk && r.uBadRev === r.revAfterBad, JSON.stringify(r));
      check('owned.at records the current fixed tick', typeof r.ownedAt === 'number' && r.ownedAt > 0, JSON.stringify(r));
      check('runState handles freeze entries with null value', r.rsState === 'halted' || r.rsState === 'frozen', JSON.stringify(r));
      check('skip stops immediately when a timer disposes the engine', r.skipCallsAfterDispose === 0, JSON.stringify(r));
    },
  },
  {
    name: 'Core batch1: StateReplace makeTurn re-entrancy, UrlState whole container, stale ctx guards, skip usable()',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-turn' });
        await E.start();
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};

        // 1. Re-entrant ctx.loadSave / saves.load({ turn }) during active load queues instead of inlining
        let val = 0, midReplacing = null, queuedLoad = null, directQueued = null;
        const order = [];
        E.saves.define('cb1Turn', {
          save: () => ({ val }),
          async load(d, ctx) {
            order.push('start:' + d.val);
            val = d.val;
            if (d.val === 1) {
              queuedLoad = ctx.loadSave('slot2');
              directQueued = E.saves.load('slot3', { turn: ctx });
              await new Promise(res => setTimeout(res, 15));
              midReplacing = E.saves.replacing;
            }
            order.push('end:' + d.val);
          },
        });
        val = 1; await E.saves.save('slot1');
        val = 2; await E.saves.save('slot2');
        val = 3; await E.saves.save('slot3');
        val = 0;
        const ok1 = await E.saves.load('slot1');
        const ok2 = await queuedLoad;
        const ok3 = await directQueued;
        const finalVal = val, orderSnapshot = [...order];

        // 2. UrlState whole container still runs saves.load inline
        const appRes = await E.applyState({ save: 'slot2' });
        const afterApplyState = val;

        // 3. Stale ctx.feeds and ctx.things.recordsLoaded after unuse() are no-ops
        let savedCtx = null, feedRan = 0, worldLoads = 0;
        E.events.on('world:load', () => worldLoads++);
        E.use({ name: 'cb1Stale', type: 'rules', install(_e, ctx) { savedCtx = ctx; return {}; } });
        E.unuse('cb1Stale');
        savedCtx.feeds('cb1Target', () => feedRan++);
        savedCtx.things.recordsLoaded({ source: 'stale' });
        E.use({ name: 'cb1Target', type: 'rules', install: () => ({}) });

        // 4. skip.js uses usable() so failed calendar / flow modules are not called
        E.use({
          name: 'calendar', type: 'rules', provides: ['calendar'],
          install: () => ({ timeOfDay: 0, dayLength: 100, hoursPerDay: 24, untilMark: () => 10 }),
          init() { throw new Error('broken calendar'); },
        });
        await E.loading.settled();
        let skipCalCode = null;
        try { await E.skip({ to: '06:00' }); } catch (err) { skipCalCode = err.code; }

        [console.error, console.warn] = quiet;
        E.dispose();
        return { ok1, ok2, ok3, midReplacing, order: orderSnapshot, finalVal, appOk: appRes.ok, afterApplyState, feedRan, worldLoads, skipCalCode };
      });
      check('ctx.loadSave and saves.load({ turn }) inside load() queue behind outer replacement without clearing replacing', r.ok1 && r.ok2 && r.ok3 && r.midReplacing === true && r.order.join(',') === 'start:1,end:1,start:2,end:2,start:3,end:3' && r.finalVal === 3, JSON.stringify(r));
      check('UrlState whole container still loads saves inline', r.appOk === true && r.afterApplyState === 2, JSON.stringify(r));
      check('stale ctx.feeds and ctx.things.recordsLoaded do nothing after unload', r.feedRan === 0 && r.worldLoads === 0, JSON.stringify(r));
      check('skip({ to }) refuses a failed/unusable calendar module with skip-amount', r.skipCalCode === 'skip-amount', JSON.stringify(r));
    },
  },
  {
    name: 'Core batch1: Input BASIC_KEYS users, seat remove without pad, control session tracking, cross-layer @internal primitives',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cb1-prim' });
        await E.start();

        // 1. BASIC_KEYS action keeps valid users count when shared & removed
        const hBasic = E.input.define('moveForward', { owner: 'modA' });
        const usersWhile = E.input.actions.get('moveForward')?.users;
        hBasic.remove();
        const usersAfter = E.input.actions.get('moveForward')?.users;
        const stillHasBasic = E.input.actions.has('moveForward');

        // 2. Keyboard-only seat (pad === undefined) remove() does not touch unrelated keys
        const sKb = E.input.seat({ keys: { jump: 'KeyU' } });
        E.input._keyDown('KeyX@undefined', 'keyboard');
        sKb.remove();
        const keptKey = E.input.keys.has('KeyX@undefined');
        E.input._keyUp('KeyX@undefined');

        // 3. control.take overwrite and forget() clean up session._tracked
        const t0 = E.session._tracked.size;
        E.control.take('npc_a', { owner: 'ai', layer: 'script' });
        E.control.take('npc_a', { owner: 'ai', layer: 'script' });
        const tAfterOverwrite = E.session._tracked.size;
        E.control.forget('npc_a');
        const tAfterForget = E.session._tracked.size;

        // 4. ops.guardClientAllowed allows local writes on routed client while ops.guard warns
        const route = E.ops.route(() => ({ ok: true }));
        const { warns: clientWarns } = await __t.warns(() => {
          E.ops.guardClientAllowed('cb1.move');
          E.ops.guard('cb1.write');
        });
        route.remove();

        // 5. localActors() and liveActorPosition()
        const s1 = E.input.seat({ keys: { jump: 'KeyO' } }); s1.actor = 'p2';
        const s2 = E.input.seat({ keys: { jump: 'KeyP' } }); s2.actor = 'player';
        const actors = E.localActors();
        s1.remove(); s2.remove();
        const liveNull = E.liveActorPosition('player');
        const fallbackPos = E.actorPosition('player');

        // 6. setCamera without camera provider still gives camera-none with factory hint
        let camCode = null, camMsg = '';
        try { E.setCamera('fixed', { position: [1, 2, 3], lookAt: [0, 0, 0] }); } catch (err) { camCode = err.code; camMsg = err.message; }

        // 7. atomicNote in explain
        E.ops.define('cb1.atom', { atomic: true, run: () => 1 });
        const atomDetail = E.explain({ op: 'cb1.atom' }).detail;

        E.dispose();
        return { usersWhile, usersAfter, stillHasBasic, keptKey, t0, tAfterOverwrite, tAfterForget, clientWarns, actors, liveNull, hasFallback: !!fallbackPos, camCode, camMsg, atomDetail };
      });
      check('BASIC_KEYS action keeps numeric users count and survives another owner removing it', r.usersWhile === 2 && r.usersAfter === 1 && r.stillHasBasic, JSON.stringify(r));
      check('keyboard-only seat remove() does not release unrelated @undefined keys', r.keptKey === true, JSON.stringify(r));
      check('control.take overwrite and forget() untrack stale holds from session._tracked', r.tAfterOverwrite === r.t0 + 1 && r.tAfterForget === r.t0, JSON.stringify(r));
      check('ops.guardClientAllowed stays silent on routed client while ops.guard warns', !r.clientWarns.some(w => w.includes('cb1.move')) && r.clientWarns.some(w => w.includes('cb1.write')), JSON.stringify(r.clientWarns));
      check('localActors deduplicates engine.actor and seats; liveActorPosition returns null without player', r.actors.join(',') === 'player,p2' && r.liveNull === null && r.hasFallback === true, JSON.stringify(r));
      check('setCamera throws camera-none naming engine.use(fixedCamera({ position, lookAt }))', r.camCode === 'camera-none' && /engine\.use\(fixedCamera\(\{ position, lookAt \}\)\)/.test(r.camMsg), JSON.stringify(r));
      check('atomic op explain detail includes atomic note', /atomic:.*roll back if run fails/.test(r.atomDetail), JSON.stringify(r));
    },
  },
];
