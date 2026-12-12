// The fog's volume (render/fx/froxel.tsl.js, modules/fog) on tests/fog-look's accuracy scene: a black card at chosen distances, so its pixel is the in-scatter
// alone, drawn with the volume and with the closed form (fog.enabled held off, the same shader). Ordinary runs land on the WebGL2 backend, where the module
// must stay analytic and say why; `node packages/tools/real-webgpu.mjs fog volume` runs the volume itself.
export const specs = [
  {
    // 不许绕开: the volume must integrate the same medium as the closed form (it is what the picture falls back to), near the camera too and across `distance`,
    // switching it must compile nothing, and its passes must be timed by name
    name: '[guard] fog volume: integrates like the closed form (<3%, near <2%, seam <2%), switching compiles nothing, passes timed by name; analytic on WebGL2',
    url: '/tests/fog-look/index.html?scene=accuracy&threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.fogAccuracy());
      const d = r.info.fog;
      if (r.info.adapter !== 'webgpu') {
        check('on WebGL2 the fog is analytic, builds no volume and says why', d.mode === 'analytic' && d.volume === null && d.why.some(w => /WebGL2/.test(w)), JSON.stringify(d.why));
        return;
      }
      console.log('  fog volume numbers:', JSON.stringify(Object.fromEntries(Object.entries(r.cases).map(([k, c]) => [k, { integrationPct: c.integrationPct, nearPct: c.nearPct, seamPct: c.seamPct }]))));
      check('on WebGPU the fog is volumetric and computing', d.mode === 'volumetric' && d.volume?.computing === true, JSON.stringify(d.volume));
      for (const [name, c] of Object.entries(r.cases)) {
        check(`${name}: mean error against the closed form ${c.integrationPct}% from 1 to 94 m (limit 3)`, c.integrationPct < 3, JSON.stringify(c.rows));
        check(`${name}: near the camera (0.15 to 0.45 m) ${c.nearPct}% (limit 2)`, c.nearPct < 2, JSON.stringify(c.rows.slice(0, 3)));
        check(`${name}: the step across distance is ${c.seamPct}% (limit 2)`, c.seamPct < 2, JSON.stringify(c.rows.slice(10, 14)));
      }
      check(`switching fog.enabled ${r.switches} times compiled ${r.compiled} programs (must be 0)`, r.compiled === 0, String(r.compiled));
      check('describe().perf.compute times fog.inject and fog.integrate', r.compute['fog.inject'] > 0 && r.compute['fog.integrate'] > 0, JSON.stringify(r.compute));
    },
  },
  {
    // 不许绕开: the sun's visibility in the fog must come from the cascades a game has on (the same cascade per point as the ground's shadows), cell for cell what
    // an exact ray cast toward the sun says; a column straddles a few shadow edges, where a cell's one sample may fall on either side
    name: "[guard] fog volume: the sun's cascades shadow the fog cell for cell like ray casts toward the sun",
    url: '/tests/fog-look/index.html?threedog-preset=high&jitter=0',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const info = await ev(() => window.fogInfo());
      if (info.adapter !== 'webgpu') {
        check('on WebGL2 the fog is analytic and says why', info.fog.mode === 'analytic' && info.fog.why.some(w => /WebGL2/.test(w)), JSON.stringify(info.fog.why));
        return;
      }
      check(`the volume reads the sun's cascades: "${info.fog.volume?.visibility}"`, /cascades/.test(info.fog.volume?.visibility ?? ''), JSON.stringify(info.fog.volume));
      // cells on the centre row across the colonnade: through the shafts, the shadows of the columns and the roof's
      for (const gx of [20, 32, 40, 48, 60]) {
        const r = await ev(c => window.fogProbe(c, 22), gx);
        check(`cell column ${gx}, 22: ${r.vMismatch} of 64 cells disagree with the ray cast (limit 3)`, r.vMismatch <= 3, JSON.stringify(r.rows.filter(x => Math.abs(x[2] - x[3]) > 0.5)));
      }
    },
  },
  {
    // 不许绕开: the temporal blend must settle a still view (the default picture, jitter on): consecutive frames may differ by under 1% on average (§9.2)
    name: '[guard] fog volume: a still camera settles, consecutive frames differ by under 1%',
    url: '/tests/fog-look/index.html?threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.fogTemporal({ n: 10, seconds: 0 }));
      if (!r.volume) { check('no volume on WebGL2: nothing to settle', true, ''); return; }
      const worst = Math.max(...r.still.map(s => s.meanPct));
      check(`the history keeps ${r.volume.history} of the last update (e^(-dt / 0.16 s) on a still view: 0.9 at 60 fps, more at a higher rate)`, r.volume.history > 0.5 && r.volume.history < 1, JSON.stringify(r.volume));
      check(`consecutive frames differ by ${worst}% at most (limit 1)`, worst < 1, JSON.stringify(r.still));
    },
  },
  {
    // 不许绕开: point and spot lights must light the fog, and a shadow-casting spot must read its own map: the half of its cone behind the board stays dark
    // while the lit half is the same with and without the map (no light lost, none leaked)
    name: "[guard] fog volume: a spot's cone in the fog is cut by its own shadow map, the lit half unchanged; point and spot lights counted",
    url: '/tests/fog-look/index.html?threedog-preset=high&scene=lamps',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.fogLamps());
      if (r.error) { check('no volume on WebGL2: no lamps to read', r.adapter !== 'webgpu', JSON.stringify(r)); return; }
      console.log('  fog lamps numbers:', JSON.stringify(r));
      check(`both lamps lit, the spot reads its map: ${JSON.stringify(r.lamps)}`, r.lamps.lit === 2 && r.lamps.shadowedSpots === 1, JSON.stringify(r.lamps));
      check(`behind the board ${r.shadowed.behind} with the map, ${r.open.behind} without (must be under half)`, r.shadowed.behind < 0.5 * r.open.behind, JSON.stringify(r));
      check(`the lit half ${r.shadowed.lit} with the map, ${r.open.lit} without (within 3%)`, Math.abs(r.shadowed.lit - r.open.lit) <= 0.03 * r.open.lit && r.open.lit > 40, JSON.stringify(r));
    },
  },
];
