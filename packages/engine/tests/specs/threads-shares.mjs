// engine.threads shares (core/threads/Threads.js), in node with stand-in workers: a lane's share never goes over its `max`, so a worker that empties is not ended for a lane that cannot take it.
import { Threads } from '../../core/threads/Threads.js';


/** A stand-in Worker: answers a task when the test calls answer(); counts how many were made and ended */
function workers() {
  const made = [], ended = [];
  const create = () => {
    const w = { open: [], postMessage(m) { if (m.id) this.open.push(m.id); }, terminate() { ended.push(w); } };
    w.answer = () => { const id = w.open.shift(); w.onmessage({ data: { id, data: 'ok' } }); };
    made.push(w);
    return w;
  };
  return { made, ended, create };
}

// Runs in Node: the page is only what the runner needs to open (not used)
export const specs = [
  {
    name: 'threads: shares respect each lane\'s max, so an idle worker is not ended for a lane already at its max (no start / end churn)',
    url: '/tests/threads/',
    async run({ check }) {
      const t = new Threads(4, 8), wa = workers(), wb = workers();
      const a = t.lane({ name: 'a', max: 1, create: wa.create, local: () => () => 'local' });
      const b = t.lane({ name: 'b', create: wb.create, local: () => () => 'local' });
      const s = t._shares([a, b]);
      check('a lane with max 1 gets 1, the rest of the budget goes to the other', s.get(a) === 1 && s.get(b) === 3, JSON.stringify([s.get(a), s.get(b)]));
      const three = t._shares([a, b, t.lane({ name: 'c', max: 2, priority: 5, create: workers().create, local: () => () => 0 })]);
      check('caps hold with several lanes and the budget is still all given out', [...three.values()].every((n, i) => n <= [1, Infinity, 2][i]) && [...three.values()].reduce((x, y) => x + y, 0) === 4, JSON.stringify([...three.values()]));
      t.lanes.delete([...t.lanes].find(l => l.name === 'c'));

      // both lanes working, the budget full: b's worker that empties stays (a is at its max), nothing is started or ended
      const pa = a.run({}), pb = [b.run({}), b.run({}), b.run({})];
      check('the budget is full: a holds 1, b holds 3', a.size === 1 && b.size === 3 && t.used === 4, `${a.size} ${b.size} used ${t.used}`);
      wb.made[0].answer(); await pb[0];
      check('an emptied worker of b is not ended for a, which is already at its max', b.size === 3 && wb.ended.length === 0 && wa.made.length === 1, `b ${b.size} ended ${wb.ended.length} a made ${wa.made.length}`);
      wa.made[0].answer(); await pa;
      for (const w of wb.made) while (w.open.length) w.answer();
      await Promise.all(pb);
      for (const l of t.lanes) l.dispose?.();
    },
  },
];
