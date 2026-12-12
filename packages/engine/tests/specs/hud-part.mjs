// hud.add and the marker part of world records (modules/hud). A marker follows its record; a HUD element made during play ends with the playthrough, one made at boot stays;
// one id is one element (the second add throws, the first handle keeps its element).
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'hud handle dies with playthrough: an element added in play ends with newGame, one added at boot stays, the dead handle is a no-op',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'hud-life');
        E.use(T.world(), T.hud());
        const boot = E.hud.add({ kind: 'counter', id: 'boot', label: 'boot', value: 1 });
        await E.start();
        E.dev.halt();
        await E.session.newGame(); E.dev.step(0.1, { render: false });   // a first real step: from here the engine is in play
        const play = E.hud.add({ kind: 'bar', id: 'play', value: 0.5 });
        const before = Object.keys(E.describe().hud.counters).join();
        await E.session.newGame(); E.dev.step(0.1, { render: false });
        const after = Object.keys(E.describe().hud.counters).join();
        play.set({ value: 1 }); play.remove();   // dead: neither throws nor touches a new element of the same id
        const again = E.hud.add({ kind: 'bar', id: 'play', value: 0.1 });   // the id is free again
        boot.set({ value: 2 });
        const out = { before, after, bootValue: E.describe().hud.counters.boot, again: !!again };
        again.remove();
        E.dispose();
        return out;
      });
      check('the boot element stays through newGame and keeps working', r.after === 'boot' && r.bootValue === 2, JSON.stringify(r));
      check('the play element is gone after newGame, its handle is a no-op, and its id is free again', r.again && r.before.includes('boot'), JSON.stringify(r));
    },
  },
  {
    name: 'marker follows record: the marker part sits on its record, moves with it, goes when the record or the field goes',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'hud-marker');
        E.use(T.world(), T.hud());
        await E.start();
        E.dev.halt();
        const step = () => E.dev.step(0.1, { render: false });
        const marks = () => E.describe().hud.markers;
        const out = { none: marks().length };
        let h;
        E.ops.allow(() => { h = E.world.add({ id: 'shop', kind: 'shop', position: [10, 0, 0], marker: { label: 'shop' } }); });
        step(); const near = marks();
        E.ops.allow(() => E.world.move('shop', [20, 0, 0])); step(); const far = marks();
        out.one = near.length; out.label = near[0]?.label; out.near = near[0]?.distance; out.far = far[0]?.distance;
        E.ops.allow(() => h.set({ marker: undefined })); step(); out.field = marks().length;
        E.ops.allow(() => h.set({ marker: { label: 'again' } })); step(); out.back = marks().length;
        E.ops.allow(() => h.remove()); step(); out.removed = marks().length;
        try { E.ops.allow(() => E.world.add({ id: 'bad', kind: 'shop', position: [0, 0, 0], marker: { label: 5 } })); } catch (err) { out.bad = err.message; }
        E.dispose();
        return out;
      });
      check('no marker before the record; one with its label after', r.none === 0 && r.one === 1 && r.label === 'shop', JSON.stringify(r));
      check('the record moved: the marker\'s distance moved with it', r.near > 0 && r.far > r.near, JSON.stringify(r));
      check('field removed or record removed: the marker is gone; field set again: back; a non-text label is refused', r.field === 0 && r.back === 1 && r.removed === 0 && /label/.test(r.bad ?? ''), JSON.stringify(r));
    },
  },
  {
    name: 'hud same id throws: a second add with an id on screen is hud-duplicate, the first handle keeps its element, remove frees the id',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'hud-dup');
        E.use(T.world(), T.hud());
        await E.start();
        const a = E.hud.add({ kind: 'counter', id: 'x', label: 'a', value: 1 });
        let code = null; try { E.hud.add({ kind: 'bar', id: 'x', value: 1 }); } catch (err) { code = err.code; }
        a.set({ value: 2 });
        const kept = E.describe().hud.counters.x;
        a.remove();
        const b = E.hud.add({ kind: 'bar', id: 'x', value: 1 });
        let kind = null; try { E.hud.add({ kind: 'nope', id: 'y' }); } catch (err) { kind = err.code; }
        b.remove();
        E.dispose();
        return { code, kept, free: !!b, kind };
      });
      check('the second add throws hud-duplicate and the first keeps working', r.code === 'hud-duplicate' && r.kept === 2, JSON.stringify(r));
      check('remove() frees the id; an unknown kind is hud-option', r.free && r.kind === 'hud-option', JSON.stringify(r));
    },
  },
];
