// Engine findings of the picture chaos run (docs/plans/research/2026-11-10-chaos-picture.md): non-finite post params refused at add and set.
export const specs = [{
  name: '[guard] Picture chaos fixes: non-finite post params refused',
  url: '/tests/chaos/', timeout: 120000,
  async run({ page, check }) {
    await page.waitForFunction(() => window.threedogChaos, null, { timeout: 30000 });
    const r = await page.evaluate(async () => {
      const { buildGame, FX } = window.threedogChaos;
      const code = f => { try { f(); return 'accepted'; } catch (e) { return e.code ?? `uncoded: ${e.message}`; } };
      const { E } = await buildGame({ saveKey: `chaos-fixes-${Date.now()}`, seed: 1 });
      const out = {};
      try {
        // P3: NaN / Infinity refused on both ways in; a finite wild value is the game's (no clamp)
        const v = E.gfx.post.add(FX.vignette(), { name: 'vignette' });
        out.p3Set = code(() => v.set({ strength: NaN }));
        out.p3Kept = v.params.strength;
        out.p3Add = code(() => E.gfx.post.add(FX.bloom({ strength: Infinity }), { name: 'bloom' }));
        v.set({ strength: -1 }); out.p3Neg = v.params.strength;
        v.remove();
      } finally { E.dispose(); }
      return out;
    });
    check('P3: handle.set({ x: NaN }) is refused and the old value stays', r.p3Set === 'post-effect' && r.p3Kept === 0.35, JSON.stringify(r));
    check('P3: an effect added with Infinity in its params is refused', r.p3Add === 'post-effect', JSON.stringify(r));
    check('P3: a finite negative value is taken as given (no clamp)', r.p3Neg === -1, JSON.stringify(r));
  },
}];
