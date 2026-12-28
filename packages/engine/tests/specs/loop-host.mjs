// The main loop runs on the host's actions (frames.request, poll, drawReady, render, present) and waits for an async data-world step: one loop in core, whatever
// the host. Each case builds its own engine on the browser's host with those actions logged and drives the frame clock by hand.
const PAGE = '/tests/threads/';

// Runs in the page (sent as source: a spec's functions cannot be closed over). A started live (not headless) engine whose frame clock is the returned frame(ms):
// the callback the loop requested last, called as the host would. log lists what the loop called, in order.
async function make(key, drawReady) {
  const { mk, createEngine } = threedogThreads;
  const base = mk(createEngine, key + '-base').host, log = [];
  let cb = null, t = 0;
  const host = {
    ...base,
    frames: { request: fn => { cb = fn; return 1; }, cancel: () => {} },
    poll: () => log.push('poll'), present: () => log.push('present'),
    drawReady: () => { log.push('drawReady'); return drawReady ? drawReady() : null; },
    render: (e, dt, target) => { log.push('render'); return base.render(e, dt, target); },
  };
  const E = mk(createEngine, key, { host, headless: false });
  const run = E._runHooks.bind(E);
  E._runHooks = (k, dt) => { if (k === 'afterRender') log.push('afterRender'); return run(k, dt); };
  await E.start();
  t = performance.now();
  const frame = ms => { t += ms; cb(t); };
  frame(0);   // the first frame's dt is measured from the loop's own start: spend it, so the frames the cases drive have exactly the dt they pass
  E._acc = 0;   // discard the warm-up remainder. 17 ms per call avoids rounding below one tick.
  log.length = 0;
  return { E, log, frame };
}

const tick = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };   // let a settled Promise's continuations run

export const specs = [
  {
    name: '[guard] loop host: a real frame polls, steps, asks drawReady, draws, runs afterRender, then presents: once each, in that order',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async ({ src }) => {
        window.__lh = (0, eval)(`(${src})`);
        const { E, log, frame } = await window.__lh('lh-order');
        const t0 = E.time.tick;
        frame(17);
        const out = { log: log.join(' '), steps: E.time.tick - t0, played: E._played };
        E.dispose();
        return out;
      }, { src: String(make) });
      check('the order of one frame', r.log === 'poll drawReady render afterRender present', r.log);
      check('the frame ran its fixed step and marked the engine played', r.steps === 1 && r.played === true, JSON.stringify(r));
    },
  },
  {
    name: '[guard] loop host: drawReady pending skips the draw (no render, no afterRender) while fixed steps and frame hooks go on; the next frame draws once it is ready',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async ({ src }) => {
        let ready = false;
        const make = (0, eval)(`(${src})`);
        const { E, log, frame } = await make('lh-wait', () => (ready ? null : Promise.resolve()));
        let frames = 0; E.onFrame(() => { frames++; });
        const t0 = E.time.tick;
        frame(17); frame(17);
        const waiting = { log: log.join(' '), steps: E.time.tick - t0, frames };
        ready = true; log.length = 0;
        frame(17);
        const after = log.join(' ');
        E.dispose();
        return { waiting, after };
      }, { src: String(make) });
      check('while waiting: polled and asked every frame, never drew, still presented the frame slot, fixed steps and frame hooks ran',
        !/render|afterRender/.test(r.waiting.log) && r.waiting.log.startsWith('poll drawReady') && r.waiting.steps === 2 && r.waiting.frames === 2, JSON.stringify(r.waiting));
      check('once ready the next frame draws', r.after === 'poll drawReady render afterRender present', r.after);
    },
  },
  {
    name: '[guard] loop host: an async data step holds the draw half until it ends (no second frame on top), onFixed late runs after it, the frame then draws once',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async ({ src, tickSrc }) => {
        const make = (0, eval)(`(${src})`), tick = (0, eval)(`(${tickSrc})`);
        const { E, log, frame } = await make('lh-async');
        let release; const order = [];
        E._runtime.compute = () => new Promise(res => { release = res; });
        E.onFixed(() => order.push('late'), { phase: 'late' });
        const t0 = E.time.tick;
        frame(17);
        const during = { log: log.join(' '), flight: !!E._tickInFlight, inFixed: E._inFixed, late: order.length };
        frame(17); frame(17);   // clock callbacks while the step is in flight
        const stacked = { log: log.join(' '), steps: E.time.tick - t0 };
        release(); await tick();
        const done = { log: log.join(' '), flight: E._tickInFlight, inFixed: E._inFixed, late: order.length, steps: E.time.tick - t0 };
        log.length = 0; release = null;
        frame(17); const next = { log: log.join(' '), flight: !!E._tickInFlight };
        release(); await tick();
        E._runtime.compute = null; E.dispose();
        return { during, stacked, done, next };
      }, { src: String(make), tickSrc: String(tick) });
      check('in flight: polled, stepped, did not draw, the step is open (_inFixed) and tracked', r.during.log === 'poll' && r.during.flight && r.during.inFixed && r.during.late === 0, JSON.stringify(r.during));
      check('later clock callbacks poll but start nothing (one step, no draw)', r.stacked.log === 'poll poll poll' && r.stacked.steps === 1, JSON.stringify(r.stacked));
      check('when it ends: the step is closed, late ran once, the frame drew and presented once', r.done.log === 'poll poll poll drawReady render afterRender present' && r.done.flight === null && !r.done.inFixed && r.done.late === 1 && r.done.steps === 1, JSON.stringify(r.done));
      check('the next frame starts normally (a new step in flight)', r.next.log === 'poll' && r.next.flight, JSON.stringify(r.next));
    },
  },
  {
    name: '[guard] loop host: a failed async data step is reported, the step still ends (clock, input, flight cleared) and publication stops; StateReplace waits while one is in flight',
    url: PAGE,
    expectErrors: /data step boom/,   // the failure is provoked on purpose
    async run({ check, ev }) {
      const r = await ev(async ({ src, tickSrc }) => {
        const make = (0, eval)(`(${src})`), tick = (0, eval)(`(${tickSrc})`);
        const { E, log, frame } = await make('lh-fail');
        let fail;
        E._runtime.compute = () => new Promise((_, rej) => { fail = rej; });
        frame(17);
        const pending = E.saves._replace._beforeAccess();
        let waited = false;
        const outcome = pending.then(() => 'unexpected success', err => err.message).finally(() => { waited = true; });
        await tick();
        const whileFlight = { waited, isPromise: typeof pending?.then === 'function' };
        fail(new Error('data step boom')); await tick();
        const out = { whileFlight, rejected: await outcome, halted: E._runtime.halted, fixed: E.input._inFixed, waited, flight: E._tickInFlight, inFixed: E._inFixed, log: log.join(' '), reported: E.dev.error?.message ?? null };
        E._runtime.compute = null; E.dispose();
        return out;
      }, { src: String(make), tickSrc: String(tick) });
      check('StateReplace\'s access waits while the step is in flight', r.whileFlight.isPromise && r.whileFlight.waited === false, JSON.stringify(r.whileFlight));
      check('the failure is reported on engine.dev.error', /data step boom/.test(r.reported ?? ''), JSON.stringify(r.reported));
      check('the step ended anyway: waiter released, flight cleared, input.endFixed done, the failed frame stays unpublished', r.waited && r.rejected === 'data step boom' && r.halted && r.flight === null && !r.inFixed && !r.fixed && r.log === 'poll', JSON.stringify(r));
    },
  },
  {
    name: '[guard] loop host: dev.step is synchronous with a sync (or no) data world, and a Promise with the right step count when the data step is async; poll runs once per frame-hook cycle, present once at the end',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, base = mk(createEngine, 'lh-st-base').host, log = [];
        const host = { ...base, poll: () => log.push('poll'), present: () => log.push('present'), drawReady: () => null, render: (e, dt, t) => { log.push('render'); return base.render(e, dt, t); } };
        const E = mk(createEngine, 'lh-step', { host });
        await E.start();
        log.length = 0;
        let t0 = E.time.tick, s = E.dev.step(0.1, { describe: false });
        const plain = { sync: !(s instanceof Promise), steps: E.time.tick - t0, log: log.join(' ') };
        let calls = 0; E._runtime.compute = () => { calls++; };
        t0 = E.time.tick; s = E.dev.step(0.1, { describe: false });
        const syncData = { sync: !(s instanceof Promise), steps: E.time.tick - t0, calls };
        calls = 0; log.length = 0;
        E._runtime.compute = () => { calls++; return Promise.resolve(); };
        t0 = E.time.tick; s = E.dev.step(0.1);
        const isPromise = s instanceof Promise, midSteps = E.time.tick - t0;
        const state = await s;
        const asyncData = { isPromise, midSteps, steps: E.time.tick - t0, calls, described: !!state && typeof state === 'object', log: log.join(' ') };
        E._runtime.compute = null; E.dispose();
        return { plain, syncData, asyncData };
      });
      check('no data world: step returns synchronously, six fixed steps, three cycles of poll, one draw and one present', r.plain.sync && r.plain.steps === 6 && r.plain.log === 'poll poll poll render present', JSON.stringify(r.plain));
      check('a sync data step: still synchronous, called once per fixed step', r.syncData.sync && r.syncData.steps === 6 && r.syncData.calls === 6, JSON.stringify(r.syncData));
      check('an async data step: a Promise that is not done after the first step, then six steps, six data steps and the describe() result', r.asyncData.isPromise && r.asyncData.midSteps === 1 && r.asyncData.steps === 6 && r.asyncData.calls === 6 && r.asyncData.described, JSON.stringify(r.asyncData));
      check('the async step run polls and presents the same way', r.asyncData.log === 'poll poll poll render present', r.asyncData.log);
    },
  },
  {
    name: '[guard] loop host: time.skip says once that a data world with systems does not advance during the skip; one without systems is quiet',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const E = mk(createEngine, 'lh-skip');
        await E.start();
        E.data = { skip() {}, describe: () => ({ systems: [] }) };
        const quiet = await __t.warns(() => E.time.skip({ seconds: 1 }));
        E.data = { skip() {}, describe: () => ({ systems: [{ name: 'move' }] }) };
        const first = await __t.warns(() => E.time.skip({ seconds: 1 }));
        const again = await __t.warns(() => E.time.skip({ seconds: 1 }));
        E._runtime.compute = null; E.dispose();
        return { quiet: quiet.warns.length, first: first.warns.filter(w => w.includes('data world')).length, again: again.warns.filter(w => w.includes('data world')).length };
      });
      check('no systems: no warning; with systems: said on the first skip only', r.quiet === 0 && r.first === 1 && r.again === 0, JSON.stringify(r));
    },
  },
];
