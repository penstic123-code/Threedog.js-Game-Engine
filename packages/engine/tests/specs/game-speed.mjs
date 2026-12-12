// describe().perf.gameSpeed: fixed seconds played per real second. Run: npm test -- game speed
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'Game speed: a fixed hook that costs 12 ms a step gives describe().perf.gameSpeed < 0.9 and a notice; a cheap one stays 1',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine } = threedogThreads;
        const fast = mk(createEngine, 'sc-fast'), slow = mk(createEngine, 'sc-slow');
        slow.onFixed(() => { const t0 = performance.now(); while (performance.now() - t0 < 12); });
        for (let i = 0; i < 40; i++) { fast._catchUp(0.1); slow._catchUp(0.1); }   // long frames: the real loop would run six steps, the step budget lets two
        const out = { fast: fast.describe({ only: ['perf'] }).perf, slow: slow.describe({ only: ['perf'] }).perf };
        out.fast = { gameSpeed: out.fast.gameSpeed, notice: out.fast.notice }; out.slow = { gameSpeed: out.slow.gameSpeed, notice: out.slow.notice };
        fast.dispose(); slow.dispose();
        return out;
      });
      check('slow hooks: game speed under 0.9', r.slow.gameSpeed < 0.9, JSON.stringify(r));
      check('slow hooks: a notice says so', /game runs at \d+% speed/.test(r.slow.notice ?? ''), JSON.stringify(r));
      check('cheap hooks: speed 1 (the 0.1 s frames are capped by MAX_CATCHUP only, none dropped for cost)', r.fast.gameSpeed >= 0.99 && !/game runs/.test(r.fast.notice ?? ''), JSON.stringify(r));
    },
  },
];
