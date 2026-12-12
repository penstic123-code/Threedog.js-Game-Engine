// A reflection probe re-bakes at the face size of the new 'gfx.reflectionProbes' level (render/reflectionProbes.js): a level change has to show at once, so the
// probes that already exist follow it; a probe given its own resolution keeps it.
export const specs = [
  {
    name: '[guard] reflection probes: a level change re-bakes the existing probes at the new face size, a given resolution stays',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, E = mk(T.createEngine, 'probe-rebake'), out = {};
        await E.start();
        const at = v => E.mod('gfx.reflectionProbes', { owner: 'test', layer: 'settings', set: v });
        const auto = E.gfx.probes.addReflection({ bounds: { min: [-3, 0, -3], max: [3, 3, 3] }, owner: 'auto' });
        const given = E.gfx.probes.addReflection({ bounds: { min: [5, 0, -3], max: [9, 3, 3] }, resolution: 64, owner: 'given' });
        const sizes = () => ({ auto: auto._bakedSize, given: given._bakedSize });
        at('low'); out.low = sizes();
        at('high'); out.high = sizes();
        at('medium'); out.medium = sizes();
        // the row (level and switch) leaves with the last probe
        auto.remove(); given.remove(); out.rowAfter = E.mod.has('gfx.reflectionProbes');
        E.dispose();
        return out;
      });
      check('at low the unset probe is baked at 128, at high 256, at medium 192; the given 64 never moves', r.low.auto === 128 && r.high.auto === 256 && r.medium.auto === 192 && [r.low, r.high, r.medium].every(s => s.given === 64), JSON.stringify(r));
      check('the probes row goes with the last probe', r.rowAfter === false, JSON.stringify(r));
    },
  },
];
