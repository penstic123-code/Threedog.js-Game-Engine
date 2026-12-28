// Flow x music: a state's track is held by the live state (not saved, so not inherited by the next playthrough), a transition keeps it,
// explicit silence survives a save, and removing / redefining the active state still lets it exit.
const READY = { timeout: 60000 };
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const specs = [
  ...[true, false].map(flowFirst => ({
    name: `flow music: boot, New Game, Quit, New Game plays title / field / title / field (flow ${flowFirst ? 'before' : 'after'} music, with rules)`,
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.flowMusic, null, READY);
      const r = await ev(async flowFirst => {
        const E = await window.flowMusic({ flowFirst, key: 'a' + flowFirst }), m = E.audio.music, seq = [m.current];
        for (const step of ['newGame', 'quit', 'newGame']) { await E.session[step](); await new Promise(r => setTimeout(r, 300)); seq.push(m.current); }
        return { seq, override: m.state.override };
      }, flowFirst);
      check('title, field, title, field', r.seq.join() === 'title,field,title,field', r.seq.join());
      check('no override left from the title in the new playthrough', r.override === null, String(r.override));
    },
  })),
  {
    name: 'flow music: a transition inside a state with music keeps the state hold, and leaving the state restores the rules',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.flowMusic, null, READY);
      const r = await ev(async () => {
        const E = await window.flowMusic({ flowFirst: true, key: 'c' }), m = E.audio.music, wait = () => new Promise(r => setTimeout(r, 300)), o = {};
        await E.session.newGame(); await wait();
        E.flow.define('boss', { music: 'boss' }); E.flow.go('boss'); await wait();
        await E.flow.transition(() => {}, { fade: 0 }); await wait();
        o.during = { current: m.current, override: m.state.override };
        try { await E.flow.transition(() => { throw new Error('failed swap'); }, { fade: 0 }); }
        catch (err) { o.recovered = err.message === 'failed swap' && m.current === 'boss' && !E.flow.transitioning; }
        E.flow.go('playing'); await wait();
        o.after = { current: m.current, override: m.state.override };
        return o;
      });
      check('a failed swap releases the transition and resumes its track', r.recovered, JSON.stringify(r));
      check('the state track and its hold survive the transition', r.during.current === 'boss' && r.during.override === 'boss', JSON.stringify(r.during));
      check('leaving the state hands the rules back', r.after.current === 'field' && r.after.override === null, JSON.stringify(r.after));
    },
  },
  {
    name: 'flow music: explicit silence is saved and restored on load',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.flowMusic, null, READY);
      const r = await ev(async () => {
        const E = await window.flowMusic({ flowFirst: true, key: 'd' }), m = E.audio.music, wait = () => new Promise(r => setTimeout(r, 300));
        await E.session.newGame(); await wait();
        m.override(false); await wait();
        await E.saves.save('s'); m.override('boss'); await wait();
        const mid = m.current;
        await E.session.load('s'); await wait();
        return { mid, current: m.current, silent: m._override === false };
      });
      check('the silence comes back', r.mid === 'boss' && r.current === null && r.silent, JSON.stringify(r));
    },
  },
  {
    name: 'flow: removing or redefining the active state still runs its exit and releases its holds',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.flowMusic, null, READY);
      const r = await ev(() => {
        const E = engine, log = [], o = {};
        const h = E.flow.define('x', { freeze: true, exit: () => log.push('x-exit') });
        E.flow.go('x'); h.remove();
        try { E.flow.go('playing'); o.removed = 'ok'; } catch (err) { o.removed = err.message; }
        E.flow.define('y', { exit: () => log.push('old-exit') }); E.flow.go('y');
        E.flow.define('y', { exit: () => log.push('new-exit') });
        E.flow.go('playing');
        return { log, o, state: E.flow.state };
      });
      check('removed active state exits through its definition', r.o.removed === 'ok' && r.log.includes('x-exit'), JSON.stringify(r));
      check('a redefined active state exits with the definition that was entered', r.log.includes('old-exit') && !r.log.includes('new-exit') && r.state === 'playing', JSON.stringify(r));
    },
  },
];
