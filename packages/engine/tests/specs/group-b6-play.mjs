// Group B6-play: cross-change conflicts found in review. One test item per fix in a page; the contract engine and rule R67 are guarded in the tools tests
// (packages/tools/tests/contracts.mjs, atomic-parts-rule.mjs).
const PAGE = '/tests/threads/';

export const specs = [
  {
    // the bloom row follows effects by role, and the role's effects change while the row is off: the row must give back what it holds, not what a fresh query finds
    name: '[guard] group B6-play item 1: a legacy bloom switched off by its settings row comes back on, a glow effect that joins has a row of its own the bloom row does not take, and unloading settings leaves nothing held',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = threedogThreads, E = T.mk(T.createEngine, 'b6-1');
        E.use(T.all.settings());
        await E.start(); E.dev.halt();
        const stub = c => c;
        const old = E.gfx.post.add({ name: 'bloom', slot: 'hdr', node: stub });   // written before roles existed: no about.acts
        E.settings.set('bloom', false); const off = old.enabled;
        const glow = E.gfx.post.add({ name: 'glow', slot: 'hdr', order: 40, about: { acts: 'glow' }, node: stub });   // its own effect, so its own row: the 'bloom' row is not its row
        const glowOff = glow.enabled;
        E.settings.set('bloom', true);
        const on = { old: old.enabled, glow: glow.enabled };
        E.settings.set('bloom', false); E.settings.set('glow', false);
        E.unuse('settings');
        const unloaded = { old: old.enabled, glow: glow.enabled };
        E.dispose();
        return { off, glowOff, on, unloaded };
      });
      check('off holds the legacy bloom; the glow joining keeps its own row (the bloom row leaves it on); on lifts; unloading lifts what both rows held', r.off === false && r.glowOff === true && r.on.old && r.on.glow && r.unloaded.old && r.unloaded.glow, JSON.stringify(r));
    },
  },
];
