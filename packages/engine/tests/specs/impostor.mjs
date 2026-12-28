// [guard] Impostor cards for far plants (docs/plans/done/2026-11-09-impostors.md). Not to be bypassed: beyond lodDistance an impostor species is drawn by one
// card mesh per species (render/impostor.tsl.js, built by modules/vegetation/draw.js updateCards), baked from its own model and materials, and it
// reads the chunk meshes' instance arrays, so felling (zero-scale slots) reaches the cards with no path of its own. Run: threedog test "impostor"
export const specs = [
  {
    name: '[guard] impostor cards: fewer draws beyond lodDistance than meshes, non-black and close to the mesh colour, felled plants lose their card',
    url: '/tests/impostor/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.impostorCards());
      const single = await ev(() => window.singleView());
      check('a one-view card draws with 2D textures', single.views === 1 && !single.array && single.count > 50 && single.trees > 0, JSON.stringify(single));
      console.log('  impostor numbers:', JSON.stringify(r));
      check('no frame error on either engine', r.errors.length === 0, JSON.stringify(r.errors));
      check(`the camera looks over far chunks (${r.far} past the switch distance) and the card mesh holds their trees (${r.cardMesh.count}, ${r.cardMesh.layers} baked views)`,
        r.far >= 3 && r.cardMesh.made && r.cardMesh.count > 50 && r.cardMesh.layers === 8, JSON.stringify(r.cardMesh));
      check(`fewer draw calls with cards: ${r.mesh.draws} (meshes) -> ${r.card.draws} (cards)`, r.card.draws < r.mesh.draws, JSON.stringify({ mesh: r.mesh.draws, card: r.card.draws }));
      const [a, b] = [r.mesh.color, r.card.color];
      check(`cards draw the trees, not black or missing: tree pixels ${r.mesh.trees} (meshes) / ${r.card.trees} (cards), within 0.5x to 2x`,
        r.card.trees > 0.5 * r.mesh.trees && r.card.trees < 2 * r.mesh.trees && r.mesh.trees > 100, JSON.stringify({ mesh: r.mesh.trees, card: r.card.trees }));
      check(`card colour close to the mesh colour: ${JSON.stringify(a)} vs ${JSON.stringify(b)} (each channel within 40 levels)`,
        !!a && !!b && a.every((v, i) => Math.abs(v - b[i]) <= 40), JSON.stringify({ mesh: a, card: b }));
      check('a species\' own material: the bake reads a copy without the engine patches (no wind, no season baked in), the drawn material keeps them',
        r.bakeSource.drawn.includes('wind') && !r.bakeSource.baked.some(n => n === 'wind' || n === 'season'), JSON.stringify(r.bakeSource));
      check('impostor values that would size a render target wrong throw (views 0 / NaN / 2.5, size 1e5, a string)', r.refused.every(Boolean), JSON.stringify(r.refused));
      check(`felling every far tree hides its card: tree pixels ${r.card.trees} -> ${r.felled.trees}, card slots kept (${r.felledCount})`,
        r.felled.trees < 0.05 * r.card.trees && r.felledCount === r.cardMesh.count, JSON.stringify({ felled: r.felled, count: r.felledCount }));
    },
  },
  {
    name: '[guard] impostor cards: where the card colour departs from the mesh (baked albedo, one ambient light, sun only, sky ambient only), within 10% of the mesh',
    url: '/tests/impostor/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.impostorMeasure());
      console.log('  impostor measure:', JSON.stringify(r));
      check('no frame error on either engine', r.errors.length === 0, JSON.stringify(r.errors));
      check('the startup bake already has unit diffuse gain', Math.abs(r.startupRed - r.A.expected[0]) < 0.01, JSON.stringify(r));
      const a = r.A.perLayerRatio.flat();
      check(`the baked albedo holds the material colour (every layer and channel 0.97 to 1.03 of it): ${JSON.stringify(r.A.perLayerRatio[0])}`, a.length === 24 && a.every(v => v >= 0.97 && v <= 1.03), JSON.stringify(r.A));
      for (const k of ['ambientPI', 'sunOnly', 'skyOnly', 'all'])
        check(`card / mesh linear brightness under "${k}" is within 0.9 to 1.1: ${r[k].ratio}`, r[k].ratio >= 0.9 && r[k].ratio <= 1.1, JSON.stringify(r[k]));
    },
  },
];
