// Readiness: a module whose init is not finished is not ready, even with no isReady. level:playable and a flow transition's end come after it.
export const specs = [
  {
    name: 'readiness: a transition started inside an earlier init ends after a later module with no isReady has finished its init',
    url: '/tests/loading/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('rdy1', { ui: { loading: false } }), o = { slowDone: false };
        E.use(threedogLoad.flow());
        E.use({ name: 'early', init(e) { e.flow.transition(() => {}, { fade: 0 }); } });
        E.use({ name: 'slow', init: () => new Promise(r => setTimeout(() => { o.slowDone = true; r(); }, 400)) });
        E.events.on('flow:transition', ({ phase }) => { if (phase === 'end') o.atEnd = o.slowDone; });
        await E.start();
        await new Promise(r => setTimeout(r, 800));
        o.ended = o.atEnd !== undefined;
        return o;
      });
      check('the transition ended, and only after the slow init', r.ended && r.atEnd === true, JSON.stringify(r));
    },
  },
  {
    name: 'readiness: a module installed after start with no isReady holds the page unsettled until its init ends',
    url: '/tests/loading/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('rdy2', { ui: { loading: false } }), o = {};
        await E.start();
        let done = false;
        E.use({ name: 'lateSlow', init: () => new Promise(r => setTimeout(() => { done = true; r(); }, 300)) });
        o.during = E.loading.view().done; o.names = E.loading.view().waiting ?? null;
        o.pending = E.loading._pending().filter(t => t.name === 'lateSlow').length;
        await new Promise(r => setTimeout(r, 700));
        o.after = E.loading.view().done; o.done = done;
        return o;
      });
      check('while the init runs the view is not done and names the module once', r.during === false && r.pending === 1, JSON.stringify(r));
      check('afterwards it is done', r.done && r.after === true, JSON.stringify(r));
    },
  },
  {
    name: 'readiness: a level that finishes its load inside its own init still starts, and level:playable comes after the init',
    url: '/tests/loading/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const E = threedogLoad.make('rdy3', { ui: { loading: false } }), o = {};
        E.events.on('level:playable', () => { o.stateAtPlayable = E._modState.get('level'); });
        E.use(threedogLoad.level({ url: threedogLoad.gltfUrl() }));
        await E.start();
        await new Promise(r => setTimeout(r, 500));
        o.ready = E.ready; o.playable = E.level?.playable ?? null;
        return o;
      });
      check('start finished and playable came with the level running', r.ready && r.stateAtPlayable === 'running', JSON.stringify(r));
    },
  },
];
