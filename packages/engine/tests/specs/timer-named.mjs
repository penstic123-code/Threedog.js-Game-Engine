// The one countdown: engine.time.after(seconds, event | fn, { name }) and engine.time.left(name).
// Same name = restart; an event timer is saved with its name; time.skip fires it; hud ttl is a timer. Run: npm test -- timer
const PAGE = '/tests/threads/';
const show = r => JSON.stringify(r).slice(0, 700);

export const specs = [
  {
    name: 'timer named: the same name restarts the countdown, left() reads it, a fired or removed timer reads 0, the handle has left',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'tn-named');
        await E.start();
        let fired = 0; E.events.on('tn:ready', () => fired++);
        const a = E.time.after(10, 'tn:ready', { name: 'chest/trigger' });
        E.dev.step(4, { render: false });
        out.mid = [Math.round(E.time.left('chest/trigger')), Math.round(a.left)];
        const b = E.time.after(10, 'tn:ready', { name: 'chest/trigger' });   // restart
        out.restart = [Math.round(E.time.left('chest/trigger')), Math.round(b.left), a.left, E.time.size];
        E.dev.step(7, { render: false });
        out.beforeDue = [fired, Math.round(E.time.left('chest/trigger'))];
        E.dev.step(4, { render: false });
        out.after = [fired, E.time.left('chest/trigger'), E.time.left('nobody')];
        let fn = 0; const f = E.time.after(5, () => fn++, { name: 'f' }); f.remove();
        out.removed = E.time.left('f'); E.dev.step(6, { render: false }); out.fn = fn;
        let bad; try { E.time.after(1, 'x', { name: '' }); } catch (e) { bad = e.code; }
        out.bad = bad;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('left counts down, handle.left agrees', r.mid[0] === 6 && r.mid[1] === 6, show(r));
      check('same name restarts: left is back to 10, the old handle reads 0, one timer in the queue', r.restart[0] === 10 && r.restart[1] === 10 && r.restart[2] === 0 && r.restart[3] === 1, show(r));
      check('the restarted timer fires once at its own due, not the old one', r.beforeDue[0] === 0 && r.beforeDue[1] === 3 && r.after[0] === 1, show(r));
      check('fired / unknown / removed read 0, a removed function timer never fires', r.after[1] === 0 && r.after[2] === 0 && r.removed === 0 && r.fn === 0, show(r));
      check('an empty name throws a coded error', r.bad === 'time-interval', show(r));
    },
  },
  {
    name: 'timer skip: time.skip over a cooldown fires its event once and leaves left at 0; a longer one only shortens it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'tn-skip');
        await E.start();
        let fired = 0; E.events.on('tn:cool', () => fired++);
        E.time.after(600, 'tn:cool', { name: 'slow' });
        E.time.after(100, 'tn:cool', { name: 'fast' });
        await E.time.skip({ seconds: 300 });
        out.mid = [fired, Math.round(E.time.left('slow')), E.time.left('fast')];
        await E.time.skip({ seconds: 400 });
        out.end = [fired, E.time.left('slow')];
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('skipping past the short cooldown fired it once, the long one lost 300 s', r.mid[0] === 1 && r.mid[1] === 300 && r.mid[2] === 0, show(r));
      check('skipping past the long one fires it too', r.end[0] === 2 && r.end[1] === 0, show(r));
    },
  },
  {
    name: 'timer load: save and load keep the name and the seconds left; naming again after a load replaces the loaded timer',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'tn-load');
        await E.start();
        E.time.after(30, 'tn:l', { name: 'cd' });
        E.time.after(50, 'tn:l');   // no name: the old form
        E.dev.step(10, { render: false });
        out.saved = Math.round(E.time.left('cd'));
        await E.saves.save('a');
        E.dev.step(15, { render: false });
        out.later = Math.round(E.time.left('cd'));
        await E.saves.load('a');
        out.loaded = Math.round(E.time.left('cd'));
        out.timers = E.time.size;
        E.time.after(99, 'tn:l', { name: 'cd' });
        out.afterRestart = E.time.size;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('left before save 20, 5 after more steps, back to 20 after load', r.saved === 20 && r.later === 5 && r.loaded === 20, show(r));
      check('both event timers came back (named and unnamed); naming again replaces rather than doubles', r.timers === 2 && r.afterRestart === 2, show(r));
    },
  },
  {
    name: 'timer hud ttl: a counter with ttl is removed by a timer after ttl + fade, and a changed call restarts it',
    url: '/tests/ui/index.html?mode=default',
    async run({ check, ev }) {
      const r = await ev(async () => {
        await __t.until(() => engine.dev.state.applied, 10000);
        const out = {}, E = engine;
        await E.session.newGame(); E.dev.step(0.1);   // the title freezes the world: leave it first
        const base = E.time.size;
        const has = () => document.querySelectorAll('.threedog-hud-counter').length > 0;
        const c = E.hud.add({ kind: 'counter', id: 'c', label: 'x', ttl: 2, fade: 0.2 });
        out.shown = has();
        E.dev.step(1.5);
        c.set({ label: 'y', ttl: 2, fade: 0.2 });   // changed: restart
        E.dev.step(1.5);
        out.restarted = has();
        E.dev.step(1);
        out.gone = !has();
        out.timers = E.time.size - base;
        return out;
      });
      check('counter shows, survives a restart past the first ttl, and is gone after the second', r.shown && r.restarted && r.gone, show(r));
      check('no timer is left behind', r.timers === 0, show(r));
    },
  },
];
