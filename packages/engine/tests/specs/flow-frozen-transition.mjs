// flow.transition whose fn lands in a frozen state (title screen etc.) finishes on a stepped page too, and the next transition runs.
export const specs = [
  {
    name: 'flow: a stepped transition into a frozen state finishes, then the next one runs',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const tick = () => new Promise(r => setTimeout(r, 0));
        engine.dev.halt();
        engine.flow.define('frozenTitle', { freeze: true, lockInput: true });
        engine.flow.transition(() => engine.flow.go('frozenTitle'), {});
        await tick(); for (let i = 0; i < 10 && engine.flow.transitioning; i++) { await tick(); engine.dev.step(1, { render: false }); engine.dev.step(1 / 60); await tick(); }
        const first = { done: !engine.flow.transitioning, state: engine.flow.state };
        let ran2 = false;
        engine.flow.transition(() => { ran2 = true; engine.flow.go('playing'); }, {});
        await tick(); for (let i = 0; i < 10 && engine.flow.transitioning; i++) { await tick(); engine.dev.step(1, { render: false }); engine.dev.step(1 / 60); await tick(); }
        return { first, second: { done: !engine.flow.transitioning, ran2 } };
      });
      check('first transition ends in the frozen state', r.first.done && r.first.state === 'frozenTitle', JSON.stringify(r.first));
      check('the next transition runs', r.second.done && r.second.ran2, JSON.stringify(r.second));
    },
  },
  {
    name: 'flow: transition while paused completes and newGame drops stale fade callback',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const tick = () => new Promise(r => setTimeout(r, 0));
        engine.dev.halt();
        engine.flow.go('paused');
        const evs = [];
        const off = engine.events.on('flow:transition', p => evs.push(p.phase));
        let cb = 0;
        const p1 = engine.flow.transition(() => { cb++; }, { fade: 0.2 });
        await tick();
        for (let i = 0; i < 60 && engine.flow.transitioning; i++) {
          await tick();
          engine.dev.step(1 / 60, { render: false });
          await tick();
        }
        await p1;
        off.remove();
        const paused = {
          done: !engine.flow.transitioning,
          cb,
          events: evs.join(','),
          state: engine.flow.state,
          frozen: engine.time.frozen,
        };

        // Start a second transition out of paused and interrupt it mid-fade with session.newGame().
        let staleCb = 0;
        const staleP = engine.flow.transition(() => { staleCb++; }, { fade: 0.5 });
        await tick();
        engine.dev.step(2 / 60, { render: false });
        const wasTransitioning = engine.flow.transitioning;
        const ngOk = await engine.session.newGame();
        await tick();
        for (let i = 0; i < 60 && engine.flow.transitioning; i++) {
          await tick();
          engine.dev.step(1 / 60, { render: false });
          await tick();
        }
        await staleP;
        return {
          paused,
          stale: { wasTransitioning, ngOk, staleCb, done: !engine.flow.transitioning, state: engine.flow.state },
        };
      });
      check(
        'transition while already paused finishes once and keeps paused freeze',
        r.paused.done && r.paused.cb === 1 && r.paused.events === 'start,end' && r.paused.state === 'paused' && r.paused.frozen === true,
        JSON.stringify(r.paused),
      );
      check(
        'newGame during mid-fade drops stale transition callback',
        r.stale.wasTransitioning && r.stale.ngOk === true && r.stale.staleCb === 0 && r.stale.done && r.stale.state === 'playing',
        JSON.stringify(r.stale),
      );
    },
  },
  {
    name: 'Lifetime: dispose during pending async module init rejects start with engine-disposed',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};
        let release = null;
        let lateWrote = false;
        const E = mk(createEngine, 'l1-dispose-init');
        E.use({
          name: 'l1-pending-init',
          type: 'rules',
          init: () => new Promise(res => { release = () => { res(); }; }).then(() => {
            if (E.phase === 'running' || E._modState.get('l1-pending-init') === 'running') lateWrote = true;
          }),
        });
        const startP = E.start().then(() => 'resolved', err => err?.code ?? String(err));
        const deadline = performance.now() + 5000;
        while (E._modState.get('l1-pending-init') !== 'initializing' && performance.now() < deadline) {
          await new Promise(r => setTimeout(r, 5));
        }
        const sawInit = E._modState.get('l1-pending-init') === 'initializing';
        E.dispose();
        const startRes = await startP;
        release?.();
        await new Promise(r => setTimeout(r, 20));
        console.error = quiet[0];
        console.warn = quiet[1];
        return { sawInit, startRes, phase: E.phase, modState: E._modState.get('l1-pending-init'), lateWrote };
      });
      check(
        'dispose while module init is pending rejects start with engine-disposed and ignores late completion',
        r.sawInit && r.startRes === 'engine-disposed' && r.phase === 'disposed' && r.modState === 'disposed' && r.lateWrote === false,
        JSON.stringify(r),
      );
    },
  },
];
