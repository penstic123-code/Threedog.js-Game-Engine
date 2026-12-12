// render/giBake.js Pace: GI's drawing account, a debt budget. Each frame credits the frame's budget, a cover pass (giCover.js CoverRing) or a capture step
// (advanceBatch) runs only while the balance is positive, and its measured cost is debited. The clock is replaced by a fake one that each step advances by
// its cost, so the rule is checked exactly: over many frames the mean is the budget, a step costing three budgets still runs (no starvation), idle frames
// bank at most one frame's budget, one huge step is repaid only to DEBT_FRAMES, and a stepped frame (infinite budget) finishes the pass.
import { Pace, advanceBatch } from '../../render/giBake.js';
import { CoverRing } from '../../render/giCover.js';

const url = '/tests/threads/';

/** Runs fn with performance.now on a fake clock that steps advance by hand; the real one comes back after */
function fakeClock(fn) {
  const real = performance.now, clock = { t: 1000 };
  performance.now = () => clock.t;
  try { return fn(clock); } finally { performance.now = real; }
}
/** A synthetic Gi with one batch whose capture steps cost cost(i) ms each (on the fake clock); steps: how many before the pass ends (Infinity: never) */
function batch(clock, cost, steps = Infinity) {
  const job = { reading: false, done: false, shMs: 0, stepMaxMs: 0, reads: [], ran: 0, iter: null };
  job.iter = (function* () { for (let i = 0; i < steps; i++) { clock.t += cost(i); job.ran++; yield; } })();
  const g = { job, _pace: new Pace() };
  return g;
}
/** Runs frames: credit, then advance the batch from the account; returns the budgeted ms of each frame */
function run(g, frames, budget) {
  const per = [];
  for (let f = 0; f < frames; f++) { g._pace.frame(budget); const before = g._pace.now.capture; advanceBatch(g, g._pace); per.push(g._pace.now.capture - before); }
  return per;
}
const mean = a => a.reduce((s, x) => s + x, 0) / a.length;

export const specs = [{
  name: 'gi pace: a capture step costing 3x the budget still runs (one every 3 frames), and over 300 frames the mean is the budget',
  url,
  async run({ check }) {
    const r = fakeClock(clock => { const g = batch(clock, () => 6); const per = run(g, 300, 2); return { ran: g.job.ran, mean: mean(per), gaps: per.map((x, i) => x > 0 ? i : -1).filter(i => i >= 0) }; });
    check(`steps run (${r.ran} in 300 frames, expected 100)`, r.ran === 100, JSON.stringify(r.gaps.slice(0, 10)));
    check(`mean budgeted ms per frame ${r.mean.toFixed(3)} <= budget 2`, r.mean <= 2 + 1e-9);
    check('one step every third frame (the debt of 4 ms is repaid in two frames)', r.gaps.slice(1).every((f, i) => f - r.gaps[i] === 3), JSON.stringify(r.gaps.slice(0, 10)));
  },
}, {
  name: 'gi pace: steps of mixed cost (0.2 to 10 ms) keep the mean within one step of the budget over 600 frames, every frame within budget + one step',
  url,
  async run({ check }) {
    const costs = i => [0.2, 10, 1.3, 0.4, 7, 2.2, 0.9, 3.1][i % 8];
    const r = fakeClock(clock => { const g = batch(clock, costs); const per = run(g, 600, 1.5); return { ran: g.job.ran, mean: mean(per), max: Math.max(...per) }; });
    check(`mean ${r.mean.toFixed(3)} ms within the budget 1.5 + the largest step / frames`, r.mean <= 1.5 + 10 / 600, JSON.stringify(r));
    check(`no frame draws more than the budget plus one step (${r.max.toFixed(2)} ms)`, r.max <= 1.5 + 10 + 1e-9, JSON.stringify(r));
  },
}, {
  name: 'gi pace: idle frames bank one frame of budget, not a burst; one huge step is repaid only to 120 frames of budget',
  url,
  async run({ check }) {
    const r = fakeClock(clock => {
      const g = batch(clock, () => 0.1), job = g.job; g.job = null;
      run(g, 50, 2);   // no batch: the credit is held to one frame's budget
      const held = g._pace.balance;
      g.job = job; const first = run(g, 1, 2)[0];
      // one step of 1000 ms: the account bottoms out at -120 frames of budget, so the next step comes 121 frames later
      const h = batch(clock, i => i === 0 ? 1000 : 0.5); const per = run(h, 200, 2);
      return { held, first, next: per.findIndex((x, i) => i > 0 && x > 0) };
    });
    check(`after 50 idle frames the balance is one budget (${r.held} ms)`, r.held === 2);
    check(`the first frame with work spends about one budget (${r.first.toFixed(2)} ms <= 2 + one 0.1 ms step)`, r.first <= 2.1 + 1e-9);
    check(`after a 1000 ms step the next step runs ${r.next} frames later (debt floor 120 frames x 2 ms: 121)`, r.next === 121);
  },
}, {
  name: 'gi pace: cover passes and capture steps share one account (a cover pass that overdraws holds the capture), a stepped frame finishes the pass',
  url,
  async run({ check }) {
    const r = fakeClock(clock => {
      const g = batch(clock, () => 1);
      // a cover item in flight whose passes cost 5 ms each (giCover.js _drawNext draws the item in flight from the same account)
      const ring = Object.assign(Object.create(CoverRing.prototype), { stats: { passes: 0, drawMs: 0 }, queue: [], busy: { steps: (function* () { for (;;) { clock.t += 5; yield; } })() } });
      const capture = [];
      for (let f = 0; f < 10; f++) { g._pace.frame(2); ring._drawNext(g._pace, false); const ran = g.job.ran; advanceBatch(g, g._pace); capture.push(g.job.ran - ran); }
      // stepping: an infinite budget runs the whole pass in the one frame
      // (the batch is let go before its read-back would finish it: finishBatch returns for a job that is no longer g.job)
      const s = batch(clock, () => 3, 40), job = s.job; s._pace.frame(Infinity); advanceBatch(s, s._pace); s.job = null;
      return { passes: ring.stats.passes, capture, stepped: job.ran, done: job.done, after: (s._pace.frame(2), s._pace.balance) };
    });
    check(`the cover drew 4 passes of 5 ms in 10 frames of 2 ms (${r.passes})`, r.passes === 4, JSON.stringify(r));
    check(`the capture ran no step while the cover's debt was owed (${r.capture.join(' ')})`, r.capture.every(n => n === 0), JSON.stringify(r));
    check(`a stepped frame runs all 40 steps (${r.stepped}) and ends the pass`, r.stepped === 40 && r.done);
    check(`the next real frame starts from one budget, not the stepped frame's infinity (${r.after})`, r.after === 2);
  },
}];
