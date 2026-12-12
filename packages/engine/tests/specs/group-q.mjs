// Group Q (docs/plans/done/2026-11-10-group-q.md): cross-group fixes the post-fix review found, one test item each so one throw stops no other.
// (Batching's hide / show check is in batching.mjs.) Page: the small town (engine.triggers, a calendar and a sky).
const url = '/tests/city/index.html';

export const specs = [
  {
    name: '[guard] group Q 2: a device preset change tells every follower of a precision point once per real change (small town)',
    url,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const Q = engine.gfx.quality;
        let n = 0; const sub = engine.mod.get('gfx.shadows').watch(() => n++);
        const was = Q.devicePreset;
        Q.rebase({ preset: 'high' }); const nHigh = n;
        Q.rebase({ preset: 'low' });
        const out = { nHigh, afterLow: n, read: Q.get('shadows') };
        Q.rebase({ preset: 'low' }); out.same = n;   // no change, no notice
        Q.rebase({ preset: was }); sub.remove();
        return out;
      });
      check('rebase: followers run once per real change', r.nHigh <= 1 && r.afterLow === r.nHigh + 1 && r.same === r.afterLow && r.read === 'low', JSON.stringify(r));
    },
  },
  {
    name: '[guard] group Q 3: removing zone records with a throwing onExit frees every zone and debug mesh and reports the error (small town)',
    url,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const T = engine.triggers;
        engine.dev.viewMode('triggers');
        engine.world.define('q-zone', { parts: { trigger: { onExit: rec => { if (rec.bad) throw new Error('exit boom'); } } } });
        const mk = (x, bad) => engine.world.add({ id: 'q' + x, kind: 'q-zone', bad, position: [x, 0, 900], trigger: { shape: 'sphere', radius: 1, tag: 'q' + x } });
        const hs = [mk(0, true), mk(10), mk(20)];
        T._syncView();   // the frame does this while the view is on
        const zs = hs.map(h => engine.world.partItems('trigger').get(h.id).state); zs.forEach(z => { z._in = new Map([['who', { id: null, from: null }]]); z.inside = true; });   // occupied as the module keeps it: inside means a record in _in
        const before = zs.filter(z => z._mesh).length, err0 = engine.dev.error;
        const e0 = console.error; console.error = () => {};   // dev reports the error loudly: that is the point, the page check must not count it
        let threw = false;
        try { engine.ops.allow(() => hs.forEach(h => h.remove())); } catch { threw = true; } finally { console.error = e0; }
        const out = { before, after: hs.filter(h => engine.world.partItems('trigger').has(h.id)).length, meshes: zs.map(z => z._mesh), gone: zs.every(z => z._gone), reported: !!engine.dev.error && engine.dev.error !== err0, threw };
        engine.dev.error = null; engine.dev.viewMode('off');
        return out;
      });
      check('removing the records: every zone and debug mesh gone although one onExit throws, and the error is reported', r.before === 3 && r.after === 0 && r.gone && r.meshes.every(x => x === null) && r.reported && !r.threw, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group Q 4: a failing content undo warns rollback-incomplete, not content-misuse (small town)',
    url,
    async run({ check, ev }) {
      const seen = await ev(() => {
        const { runSections } = window.internals;
        const w0 = console.warn, seen = []; console.warn = (...a) => seen.push(String(a[0]));
        try {
          const bad = { name: 'x', commit() {}, undo: () => () => { throw new Error('undo boom'); } }, boom = { name: 'y', commit() { throw new Error('commit boom'); } };
          try { runSections([{ s: bad, data: 1 }, { s: boom, data: 1 }], {}); } catch {}
        } finally { console.warn = w0; }
        return seen;
      });
      check('a failing content undo warns with rollback-incomplete, not content-misuse', seen.some(s => s.includes('rollback-incomplete')) && !seen.some(s => s.includes('content-misuse')), JSON.stringify(seen));
    },
  },
  {
    name: '[guard] group Q 5: when the last day source goes, uNight, uDaylight and uTimeOfDay reset on the same write (small town)',
    url,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { writeDaylight } = window.internals;
        const m = engine.audio.measures, saved = [m.get('daylight'), m.get('timeOfDay')];
        m.set('daylight', () => 0); m.set('timeOfDay', () => 0.9);
        writeDaylight(engine);
        m.delete('daylight'); m.delete('timeOfDay');
        const U = engine.gfx.uniforms, read = () => [U.uNight.value, U.uDaylight.value, U.uTimeOfDay.value];
        const night = read(); writeDaylight(engine); const one = read(); writeDaylight(engine); const two = read();
        if (saved[0]) m.set('daylight', saved[0]); if (saved[1]) m.set('timeOfDay', saved[1]);
        return { night, one, two };
      });
      const { night: a, one: b, two: c } = r;
      check('last day source gone: night, daylight and time of day stay together on the first write and all reset on the second', a[0] === 1 && b[0] === a[0] && b[1] === a[1] && b[2] === a[2] && c[0] === 0 && c[1] === 1 && c[2] === 0.5, JSON.stringify(r));
    },
  },
  {
    name: "[guard] group Q 3b: occupancy 'each': a first occupant's throwing onExit does not stop the later occupants' exits (small town)",
    url,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const T = engine.triggers, got = [];
        engine.world.define('qe-zone', { parts: { trigger: { onExit: (rec, { actor }) => { got.push(actor); if (actor === 'a') throw new Error('exit boom'); } } } });
        const h = engine.world.add({ id: 'qe', kind: 'qe-zone', position: [0, 0, 900], trigger: { shape: 'sphere', radius: 1, tag: 'qe', occupancy: 'each' } });
        const z = engine.world.partItems('trigger').get('qe').state;
        z._in = new Map([['a', { id: 'a', from: 'a' }], ['b', { id: 'b', from: 'b' }]]); z.inside = true;
        const e0 = console.error; console.error = () => {};
        try { engine.ops.allow(() => h.remove()); } finally { console.error = e0; }
        const out = { got, gone: z._gone, reported: !!engine.dev.error };
        engine.dev.error = null;
        return out;
      });
      check('both occupants got their exit, the zone is gone, the error is reported', r.got.join() === 'a,b' && r.gone && r.reported, JSON.stringify(r));
    },
  },
];
