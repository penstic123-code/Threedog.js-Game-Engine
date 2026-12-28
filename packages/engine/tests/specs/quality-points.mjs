// Every graphics point and every switch changes the picture and puts it back (tests/quality-points: one scene with every effect on screen). The rows come from the
// engine (engine.gfx.quality and the post chain), so an effect added later is walked without an edit here: one that changes nothing is a reader that was never
// wired, and the fix is the reader, not a skip. A point is skipped only where its lowest level is the level it already runs at (said in the check).
export const specs = [
  {
    name: 'quality points: every switch off and every point at its lowest level changes the picture, and the base picture comes back',
    url: '/tests/quality-points/index.html',
    timeout: 1800000,
    // alone on the GPU: the whole quality scene at every level is the heaviest GPU load of the suite, and three of these side by side hung the
    // GPU (Windows TDR, DXGI_ERROR_DEVICE_HUNG) and took the shared browser down with them
    serial: true,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 900000 });
      // Dev aids (no part of the check; env vars): QP_PNG=<file> writes the base picture to look at. QP_LOOK=1 runs nothing else: it writes one picture per group of
      // switches turned off, QP_OFF='[["fog"],["bloom","dof"]]' (QP_PNG with -0, -1 ... before the extension). QP_ROWS=gi,environment walks only those rows. QP_JS=<js> runs a page function first (window.qp: frame, changed,
      // where, png, refill, settle, rt); returning { files: { name: dataURL } } writes those pictures as QP_PNG-name.png
      const png = file => async r => { (await import('node:fs')).writeFileSync(file, Buffer.from(r.split(',')[1], 'base64')); };
      if (process.env.QP_JS) {
        const res = await ev(js => (0, eval)(js), process.env.QP_JS);
        for (const [name, shot] of Object.entries(res?.files ?? {})) await png(process.env.QP_PNG.replace('.png', `-${name}.png`))(shot);   // { files: { name: dataURL } }: pictures to look at
        delete res?.files; console.log('QPJS', JSON.stringify(res));
      }
      if (process.env.QP_LOOK) { for (const [i, shot] of (await ev(off => window.qualityLook(off), JSON.parse(process.env.QP_OFF ?? '[[]]'))).entries()) await png(process.env.QP_PNG.replace('.png', `-${i}.png`))(shot); check('picture written', true); return; }
      const r = await ev(only => window.qualityRun(only), process.env.QP_ROWS?.split(',') ?? null);
      if (r.png) { if (process.env.QP_PNG) await png(process.env.QP_PNG)(r.png); delete r.png; }
      console.log('  quality points:', JSON.stringify(r));
      // A restore may not be bit-exact: any rebuild of the post chain (a switch, a level of ao or exposure) draws through freshly built passes, and measured on this page that leaves
      // 1 to 2 levels of difference on about 3 % of the pixels, more than 6 / 255 on 10 to 45 of 76800 (max 21; with grain off only 5 above 6), the same on every row that rebuilds the chain,
      // never growing with repeats. 0.1 % of the pixels (77) allows that and nothing more: a restore that leaves something behind (a level not put back, a bake not redone) is hundreds to thousands.
      const tol = Math.max(r.noise * 2 + 3, Math.round(r.pixels * 0.001)), need = Math.max(r.noise * 4, 8);
      check(`the page shows the engine's own effects (${r.points.join(', ')})`, ['shadows', 'lightShadows', 'fog', 'weather', 'particles', 'decals', 'gi', 'reflectionProbes', 'terrain', 'environment'].every(n => r.points.includes(n)), r.points.join(','));
      for (const row of r.rows) {
        // the fog row's switch and levels act on the fog volume (the light shafts and the lamps' glow in the air); the analytic fog stays at every setting. The software page runs on WebGL2,
        // which cannot write the volume's 3D storage textures: there the row has nothing to change. Said here, and only for that reason (describe().fog.why), not skipped silently
        if (row.name === 'fog' && !r.fogVolume) {
          check('fog: the row acts on the fog volume, which this backend cannot draw (the walk of it needs a GPU page)', r.fogWhy.some(w => /WebGL2/.test(w)), r.fogWhy.join('; '));
          continue;
        }
        if (row.switchKey) {
          check(`${row.name}: switch off changes the picture (${row.switchOff} pixels, noise ${r.noise})`, row.switchOff >= need, JSON.stringify(row));
          check(`${row.name}: switch back on, the base picture again (${row.switchBack} pixels)`, row.switchBack <= tol, JSON.stringify(row));
        }
        if (row.key && row.levelLow !== undefined) {
          if (row.name === 'shadows') {
            check('sun cascade render targets shrink at low and return at ultra',
              row.mapsWas.length === 4 && row.mapsWas.every(x => x === 4096) && row.mapsLow.length === 2 && row.mapsLow.every(x => x === 1024)
              && row.mapsBack.join() === row.mapsWas.join(), JSON.stringify(row));
          }
          if (row.stateWas !== undefined) check(`${row.name}: lowest level (${row.level.lowest}) sets its state (${row.stateLow}, was ${row.stateWas})`, row.stateLow !== row.stateWas, JSON.stringify(row));
          if (row.pixelsLow !== false) check(`${row.name}: lowest level (${row.level.lowest}) changes the picture (${row.levelLow} pixels)`, row.levelLow >= need, JSON.stringify(row));
          if (row.stateWas !== undefined) check(`${row.name}: level back, its state again (${row.stateBack}, was ${row.stateWas}; the picture is not compared: see the state table in tests/quality-points/main.js)`, row.stateBack === row.stateWas, JSON.stringify(row));
          else check(`${row.name}: level back, the base picture again (${row.levelBack} pixels)`, row.levelBack <= tol, JSON.stringify(row));
        }
      }
    },
  },
  {
    // The player's menu path: every preset and 'auto' picked in turn, a frame drawn after each, three rounds. Run it on both backends (the spec decides by the page: on the
    // GPU it is WebGPU where the browser has it, `--software` runs the same spec on WebGL2).
    name: 'quality points: every preset and auto picked in turn at run time raises no error and leaves no geometry or texture behind',
    url: '/tests/quality-points/index.html',
    timeout: 1800000,
    // alone on the GPU: the whole quality scene at every level is the heaviest GPU load of the suite, and three of these side by side hung the
    // GPU (Windows TDR, DXGI_ERROR_DEVICE_HUNG) and took the shared browser down with them
    serial: true,
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 900000 });
      const r = await ev(() => window.presetCycle(5));
      console.log('  preset cycle:', JSON.stringify(r));
      check(`no error raised in ${r.rounds.length} rounds over ${r.names.join(', ')} (${r.backend})`, r.errors.length === 0, r.errors.slice(0, 3).join(' | '));
      // round 0 may still build what each level needs once; from round 1 on the counts are the same
      check(`geometries and textures: the last round holds what the one before held (${r.backend}): ${JSON.stringify(r.rounds.at(-2))} then ${JSON.stringify(r.rounds.at(-1))}`, JSON.stringify(r.rounds.at(-1)) === JSON.stringify(r.rounds.at(-2)), `${JSON.stringify(r.rounds)}; textures the last round holds beyond the one before: ${r.extra.join(', ') || 'none'}; held before and not now: ${r.fewer.join(', ') || 'none'}`);
    },
  },
];
