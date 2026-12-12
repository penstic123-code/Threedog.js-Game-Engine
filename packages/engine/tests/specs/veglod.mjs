// [guard] Per-plant LOD (modules/vegetation/draw.js, lodFade.tsl.js): each plant takes its level by its own distance from the camera and the two levels trade
// pixels by dither across a band in metres, so no row of plants switches together. Not to be bypassed by
// choosing a level per chunk again. Run: threedog test "veglod"
export const specs = [
  {
    name: '[guard] per-plant LOD: near and far plants of one chunk draw different levels at once; the band mixes both without holes',
    url: '/tests/veglod/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const c = await ev(() => window.lodChunk()), b = await ev(() => window.lodBand());
      console.log('  veglod numbers:', JSON.stringify({ c, b }));
      check('no frame error', !c.error && !b.error, JSON.stringify([c.error, b.error]));
      check(`one chunk holds both plants (${c.treesInChunk}) and both levels are drawn: mesh ${c.meshVisible}, low-poly ${c.lowVisible}`, c.chunksWithTrees === 1 && c.treesInChunk === 2 && c.meshVisible && c.lowVisible);
      check(`the near plant is the mesh (${c.red} red pixels) and the far one the low-poly level (${c.blue} blue) in the same picture, on their own sides of the screen`,
        c.red > 150 && c.blue > 40 && (c.redCols[1] < c.blueCols[0] || c.blueCols[1] < c.redCols[0]), JSON.stringify({ red: c.redCols, blue: c.blueCols }));
      check(`below the band only the mesh (${b.near.red} red, ${b.near.blue} blue)`, b.near.red > 150 && b.near.blue === 0);
      check(`above the band only the far level (${b.far.red} red, ${b.far.blue} blue)`, b.far.blue > 40 && b.far.red === 0);
      const m = b.mid, share = m.blue / (m.red + m.blue);
      check(`in the band both levels draw (${m.red} red, ${m.blue} blue; blue share ${share.toFixed(2)} of 0.5 at the middle)`, m.red > 40 && m.blue > 40 && share > 0.3 && share < 0.7);
      check(`and they are dithered pixel by pixel, not split: ${(m.mixed * 100).toFixed(0)}% of the red pixels touch a blue one`, m.mixed > 0.2, String(m.mixed));
      check(`the band leaves no holes: ${m.red + m.blue} pixels against ${m.whole} of the mesh alone (within 8%)`, Math.abs(m.red + m.blue - m.whole) <= 0.08 * m.whole);
    },
  },
  {
    name: '[guard] per-plant LOD: chunks built and released again and again leave no render objects behind; a second camera sees the level the main camera chose',
    url: '/tests/veglod/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const l = await ev(() => window.lodLeak()), s = await ev(() => window.lodCamera()), g = await ev(() => window.lodEdge()), sp = await ev(() => window.lodSplit());
      console.log('  veglod leak/camera:', JSON.stringify({ l, s, g }));
      check('no frame error', !l.error && !s.error && !g.error, JSON.stringify([l.error, s.error, g.error]));
      check('the low-poly mesh was built in every cycle (the test reaches the leak)', l.builtLow && l.counts.length === 8, JSON.stringify(l));
      check(`render objects stay flat over 8 build/release cycles: ${l.counts.join(',')}`, l.counts[7] <= l.counts[1], JSON.stringify(l.counts));
      check(`a second camera beside the tree sees the far level the main camera chose (${s.blue} blue, ${s.red} red): no hole`, s.blue > 150 && s.red === 0, JSON.stringify(s));
      check(`split screen: drawn for a second render camera 14 m from the tree it shows the mesh (${sp.red} red, ${sp.blue} blue) though the main camera is 80 m away`, !sp.error && sp.red > 150 && sp.blue === 0, JSON.stringify(sp));
      check(`band 0: no hole at the switch distance nor beside it (${g.d39_9}, ${g.d40}, ${g.d40_1} pixels)`, [g.d39_9, g.d40, g.d40_1].every(n => n > 150), JSON.stringify(g));
      check(`band 0: one level or the other, never both (the smaller colour holds ${g.d39_9mixed}, ${g.d40mixed}, ${g.d40_1mixed} pixels)`, [g.d39_9mixed, g.d40mixed, g.d40_1mixed].every(n => n === 0), JSON.stringify(g));
      check(`a species redefined without its far level draws the mesh far away (${g.redefined.red} red, ${g.redefined.blue} blue) and keeps no dither parameters (${g.lodLeft})`, g.redefined.red > 40 && g.redefined.blue === 0 && !g.lodLeft, JSON.stringify(g));
    },
  },
  {
    name: '[guard] terrain tiles: chunks built and released again and again leave no render objects behind',
    url: '/tests/veglod/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const t = await ev(() => window.terrainLeak());
      console.log('  terrain leak:', JSON.stringify(t));
      check('no frame error', !t.error, String(t.error));
      check(`no render object is left behind by a released tile over 8 build/release cycles: ${t.counts.join(',')}`, t.counts.every(n => n === 0), JSON.stringify(t));
    },
  },
  {
    name: '[report] vegetation LOD cost: draw calls and CPU per frame of a forest (numbers only)',
    url: '/tests/veglod/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const p = await ev(() => window.lodPerf());
      console.log('  veglod perf:', JSON.stringify(p));
      check('the forest ran', p.draws > 0);
    },
  },
];
