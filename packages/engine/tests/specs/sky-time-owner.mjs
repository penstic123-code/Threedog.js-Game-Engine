// sky({ time }) next to a calendar sits unused, and the sky module says so once, whichever of the two the game installed first (the one check lives in the sky,
// at session start, when every module is in). One page per order: the warning is once per page.
const PAGE = '/tests/threads/';
const order = (name, calendarFirst) => ({
  name,
  url: PAGE,
  async run({ check, ev }) {
    const r = await ev(async first => {
      const { mk } = threedogThreads, T = threedogThreads.all, warns = [], was = console.warn;
      console.warn = (...a) => { warns.push(String(a[0])); };
      try {
        const E = mk(T.createEngine, 'sky-time-owner');
        E.use(...(first ? [T.calendar(), T.sky({ time: 0.5 })] : [T.sky({ time: 0.5 }), T.calendar()]));
        await E.start();
        E.dev.step(0.05, { render: false });
        const out = { warned: warns.filter(w => w.includes('calendar owns the time of day')).length, drawn: E.gfx.sky.drawnTime, cal: E.calendar.timeOfDay };
        E.dispose();
        return out;
      } finally { console.warn = was; }
    }, calendarFirst);
    check('the unused sky time is said once', r.warned === 1, JSON.stringify(r));
    check('the calendar time is the one drawn', Math.abs(r.drawn - r.cal) < 0.02, JSON.stringify(r));
  },
});
export const specs = [
  order('sky({ time }) with a calendar installed first: one warning that the time is unused', true),
  order('sky({ time }) with a calendar installed after it: one warning that the time is unused', false),
];
