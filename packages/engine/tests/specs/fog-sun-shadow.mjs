// The analytic fog's sun reads the sun's shadow maps (render/fx/sunVisibility.tsl.js, the same test the volume's cells use): on the WebGL2 backend, where there
// is no volume, a roof must still keep the sun out of a room's air and a hole in it must let a shaft in. tests/fog/main.js fogRoomRun builds the room.
// The suite's Chromium is WebGL2, so these items check the analytic path and say so (adapter, samples); `node packages/tools/real-webgpu.mjs fog-sun` runs the
// same rooms on the volume, and the shaft checked against the CPU's number is then the two backends compared through one truth.
const ROOM = '/tests/fog/index.html';

/** The path the page drew: WebGL2's analytic fog with the level's samples inside the maps' reach, or real WebGPU's volume (no analytic samples there) */
function pathChecks(check, r, samples) {
  if (r.adapter === 'webgpu') { check('on WebGPU the room is drawn by the volume', r.fog.mode === 'volumetric', JSON.stringify(r.fog)); return; }
  const a = r.fog.analyticSun;
  check(`on WebGL2 the analytic fog reads ${a?.visibility} with ${a?.samples} samples (the level's ${samples}) inside a reach of ${a?.reach} m`,
    r.fog.mode === 'analytic' && a?.samples === samples && a?.reach > 0, JSON.stringify(r.fog));
}

const ready = page => page.waitForFunction(() => window.ready, null, { timeout: 60000 });

/** One room item: beside and through the shaft against the CPU's numbers, and the switch */
const room = (label, opts, url = ROOM) => ({
  name: `[guard] fog: on WebGL2 a roofed room's air takes no sun, the shaft under a hole in the roof does${label}`,
  url,
  async run({ page, check, ev }) {
    await ready(page);
    const r = await ev(o => window.fogRoomRun(o), opts);
    console.log('  fog room:', JSON.stringify(r));
    pathChecks(check, r, 12);
    if (url.includes('reversed')) check('the page draws with a reversed depth buffer', r.reversed, JSON.stringify(r));
    // unshadowed, both views would be r.open (~153); the shaft is lit from 3.5 to 5.5 m along the ray: r.truth (~32, 21% of open)
    check(`beside the shaft the shaded air scatters ${r.beside} (under 8% of the unshadowed ${r.open})`, r.beside < 0.08 * r.open, JSON.stringify(r));
    check(`through the shaft ${r.shaft}: within 25% of the CPU's ${r.truth}`, Math.abs(r.shaft - r.truth) < 0.25 * r.truth, JSON.stringify(r));
    if (opts.resize && r.adapter === 'webgl2') {
      check(`the first map and a resized one (${r.resized?.newMap ? 'a new map' : 'the same map'}) swap into the program built at install: no rebuild`,
        r.sameNode?.firstMap && r.sameNode?.resized && r.resized?.newMap, JSON.stringify(r));
      check(`after the resize the shaft ${r.resized?.shaft} is still within 25% of the CPU's ${r.truth}`, Math.abs(r.resized?.shaft - r.truth) < 0.25 * r.truth, JSON.stringify(r));
    }
    if (r.adapter === 'webgl2') check(`density 0 and the switch held off each take the samples to 0 (${r.samplesNoDensity}, ${r.samplesOff})`, r.samplesNoDensity === 0 && r.samplesOff === 0, JSON.stringify(r));
  },
});

export const specs = [
  room(' (and after a resize, in the same program)', { resize: true }),
  {
    name: '[guard] fog: on WebGL2 resizing the sun shadow map leaves no freed depth texture bound and uploaded again (texture count is steady)',
    url: ROOM,
    async run({ page, check, ev }) {
      await ready(page);
      const r = await ev(() => window.fogRoomRun({ leak: true }));
      const c = r.textureCounts;
      console.log('  texture counts after each setMapSize:', JSON.stringify(c));
      if (r.adapter !== 'webgl2') return;
      check(`the count after a size is the same each round (${c})`, c[2] === c[0] && c[4] === c[0] && c[3] === c[1] && c[5] === c[1], JSON.stringify(c));
      check(`a map that fades at its box edge is another program than one that does not (${r.shapes.fading} / ${r.shapes.plain}): the air fades as the ground does`,
        r.shapes.fading !== r.shapes.plain, JSON.stringify(r.shapes));
      check('three keeps its texture store where threeCompat.drawnShadowMap reads it: a drawn map is seen, a disposed one is not (a renamed store turns this red)',
        r.store.has && r.store.drawn && r.store.freed, JSON.stringify(r.store));
    },
  },
  room(' (VSM: a depth texture with no compare function)', { vsm: true }),
  room(' (2 cascades, fade on, the camera inside the shade)', { cascades: { fade: true } }),
  room(' (2 cascades, fade off, the camera inside the shade)', { cascades: { fade: false } }),
  room(' (a reversed depth buffer)', {}, `${ROOM}?reversed=1`),
  {
    name: '[guard] fog: on WebGL2 the sun along a long view is weighted by what reaches the eye (19.5 m in shade, then 180 m of sun)',
    url: ROOM,
    async run({ page, check, ev }) {
      await ready(page);
      const r = await ev(() => window.fogRoomRun({ long: true }));
      console.log('  fog long view:', JSON.stringify(r));
      pathChecks(check, r, 12);
      // the plain mean of the visibility over the reach gives (1 - T(199.5)) * 0.9, 1.36x the truth: the near air in shade is the air the eye sees best
      check(`the in-scatter ${r.long} is within 0.8-1.2x the transmittance-weighted ${r.truth}`, r.long > 0.8 * r.truth && r.long < 1.2 * r.truth, JSON.stringify(r));
    },
  },
  {
    name: "[guard] fog: on WebGL2 the sky's fog (toEnd) seen through a roof hole is the open sky's, not black",
    url: ROOM,
    async run({ page, check, ev }) {
      await ready(page);
      const r = await ev(() => window.fogRoomRun({ sky: true }));
      console.log('  fog sky:', JSON.stringify(r));
      check(`through the hole ${r.hole}: 85-102% of the same view with no room ${r.open}`, r.open > 1 && r.hole > 0.85 * r.open && r.hole < 1.02 * r.open, JSON.stringify(r));
    },
  },
  {
    name: '[guard] fog: on WebGL2 the low, medium and high levels draw the same shaft (fewer samples, same mean)',
    url: ROOM,
    async run({ page, check, ev }) {
      await ready(page);
      const r = await ev(() => window.fogRoomRun({ levels: true }));
      console.log('  fog levels:', JSON.stringify(r));
      if (r.adapter === 'webgpu') { check('on WebGPU the levels change the volume, not analytic samples: nothing to compare', true); return; }
      const L = r.levels ?? {}, want = { low: 6, medium: 8, high: 12 };
      for (const [k, n] of Object.entries(want)) {
        check(`${k}: ${L[k]?.samples} samples (${n}), the shaft ${L[k]?.shaft} within 15% of high's ${L.high?.shaft}`,
          L[k]?.samples === n && Math.abs(L[k].shaft - L.high.shaft) < 0.15 * L.high.shaft, JSON.stringify(L));
      }
    },
  },
];
