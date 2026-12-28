// One fog for every tier (modules/fog): the tier changes the volume's precision, never the medium or the light. Readings on the showcase inn: the lobby (a room whose
// sun is blocked by the roof, where a fog that lit the air with the open sky's sun came out as a golden veil) and the far layers (the aerial perspective the fog is
// for), each drawn with the fog and with density 0 at the same instant, both tiers. Ordinary runs land on the WebGL2 backend (the closed form only);
// `node packages/tools/real-webgpu.mjs fog-unified` runs the volume itself. Display values are 0-255 of the canvas.
const READY = { timeout: 90000 };
const FRAMES = 40;   // dev.step draws each frame at 1/60 s, where the history keeps 0.9 a frame: 1.5% of the first frame is left by then
const open = async (page, cam, tier) => {
  await page.goto(new URL(`/showcase-inn.html?cam=${cam}&threedog-headless&threedog-preset=${tier}`, page.url()).href);
  await page.waitForFunction(() => window.showcaseInn, null, READY);
};

/** Settled frames with the fog, then without (density 0 held by the probe): the display value at the darkest 5% and the median of the whole canvas, and the pixels at the
 *  far layers the camera sees (the first hit of a ray through a grid of pixels) */
const measure = () => page => page.evaluate(async frames => {
  const { THREE, root } = window.showcaseInn, src = engine.renderer.domElement, cam = engine.camera;
  const read = () => {
    const c = Object.assign(document.createElement('canvas'), { width: src.width, height: src.height }), g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(src, 0, 0);
    return g.getImageData(0, 0, c.width, c.height).data;
  };
  const settle = () => { for (let i = 0; i < frames; i++) engine.dev.step(0.02); return read(); };
  const luma = d => { const Y = []; for (let i = 0; i < d.length; i += 4) Y.push(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]); return Y.sort((a, b) => a - b); };
  const stats = d => { const Y = luma(d); return { p5: Y[Math.floor(Y.length * 0.05)], med: Y[Math.floor(Y.length / 2)] }; };
  // the first frame drawn: the sun's shadow maps are drawn inside it, so a volume that read them at once would light every cell with the whole sun
  // start() draws a hidden warm-up frame (headless too: the shadow depth programs compile in the first draw ever), so this first step is the first frame a player sees
  engine.dev.step(0.02);
  const cold = stats(read());
  const on = settle();
  // where the far layers are on the canvas
  const rc = new THREE.Raycaster(); root.updateMatrixWorld(true);
  const hits = {}, openSky = [];
  for (let y = 0.02; y < 0.98; y += 0.02) for (let x = 0.02; x < 0.98; x += 0.02) {
    rc.setFromCamera(new THREE.Vector2(x * 2 - 1, 1 - y * 2), cam); rc.far = 1e5;
    const h = rc.intersectObject(root, true).find(i => i.object.material?.name !== 'glass'), r = h?.object.userData?.region;
    if (!h && rc.ray.direction.y > 0) openSky.push([Math.round(x * src.width), Math.round(y * src.height), rc.ray.direction.y]);
    if (r && /^facade_d\d+$/.test(r)) (hits[r] ??= []).push([Math.round(x * src.width), Math.round(y * src.height)]);
  }
  const mean = (d, ps) => [0, 1, 2].map(k => ps.reduce((s, [px, py]) => s + d[(py * src.width + px) * 4 + k], 0) / ps.length);
  const layers = Object.fromEntries(Object.entries(hits).map(([r, ps]) => [r, { n: ps.length, on: mean(on, ps) }]));
  // Compare rays near the horizon. The top of the canvas sees a much shorter path through the medium.
  const horizon = openSky.sort((a, b) => a[2] - b[2]).slice(0, 12);
  const sky = mean(on, horizon);
  const zenith = mean(on, [[src.width >> 1, 4]]);
  const held = engine.mod('fogDensity', { owner: 'fog-unified', set: 0 });
  const off = settle();
  for (const r of Object.keys(layers)) layers[r].off = mean(off, hits[r]);
  held?.remove?.();
  return { adapter: engine.describe().renderer?.backend ?? null, mode: engine.describe().fog.mode, cold, on: stats(on), off: stats(off), layers, sky, zenith, samples: horizon.length };
}, FRAMES);

const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
const lum = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
const run = async (page, cam, tier) => { await open(page, cam, tier); return measure()(page); };

export const specs = [
  {
    // 不许绕开: the air of a room the roof shades is not lit by the sun: 15 m of it is a few per cent, in both tiers
    name: '[guard] fog: the lobby with the fog differs from the lobby without it by at most 8 levels (darkest 5% and median), at both tiers',
    url: '/showcase-inn.html',
    timeout: 400000,
    async run({ page, check }) {
      for (const tier of ['high', 'low']) {
        const r = await run(page, 'lobby_sunpatch', tier);
        const d5 = Math.abs(r.on.p5 - r.off.p5), dm = Math.abs(r.on.med - r.off.med);
        check(`${tier} (${r.mode}): darkest 5% ${r.off.p5.toFixed(1)} -> ${r.on.p5.toFixed(1)}, median ${r.off.med.toFixed(1)} -> ${r.on.med.toFixed(1)} (each within 8)`, d5 <= 8 && dm <= 8, JSON.stringify(r.on));
        // the first frame (a shot is one): 0.9 of the volume's first cells stay for some 20 frames, so a bad first frame is a veil of that long
        check(`${tier}: the first frame a headless page draws is no veil and has the sun's shadows (its darkest 5% is the settled one: without the warm-up frame it came out 74 against 61, no shadows): median ${r.cold.med.toFixed(1)} against ${r.off.med.toFixed(1)} without fog, darkest 5% ${r.cold.p5.toFixed(1)} against ${r.off.p5.toFixed(1)}`, Math.abs(r.cold.med - r.off.med) <= 8 && Math.abs(r.cold.p5 - r.off.p5) <= 8, JSON.stringify(r.cold));
      }
    },
  },
  {
    // 不许绕开: aerial perspective is what the fog is for: the far layers lose contrast to the sky's colour the further they are
    name: '[guard] fog: outdoors the far layers get brighter and nearer the sky colour with distance',
    url: '/showcase-inn.html',
    timeout: 400000,
    async run({ page, check }) {
      for (const tier of ['high', 'low']) {
        const r = await run(page, 'far_layers', tier);
        console.log('  horizon control', tier, JSON.stringify({ sky: r.sky, top: r.zenith, layers: r.layers, samples: r.samples }));
        const near = r.layers.facade_d150, far = r.layers.facade_d2500;
        check(`${tier}: the 150 m and 2500 m facades are both in view`, !!near && !!far, JSON.stringify(Object.keys(r.layers)));
        if (!near || !far) continue;
        check(`${tier}: the 2500 m facade (${lum(far.on).toFixed(0)}) is brighter than the 150 m one (${lum(near.on).toFixed(0)})`, lum(far.on) > lum(near.on) + 20, JSON.stringify(r.layers));
        check(`${tier}: and nearer the sky colour (${dist(far.on, r.sky).toFixed(0)} against ${dist(near.on, r.sky).toFixed(0)})`, dist(far.on, r.sky) < dist(near.on, r.sky) - 20, JSON.stringify(r.sky));
        check(`${tier}: the fog lifts the 2500 m facade from ${lum(far.off).toFixed(0)} to ${lum(far.on).toFixed(0)}`, lum(far.on) > lum(far.off) + 30, '');
      }
    },
  },
  {
    // 不许绕开: the tiers share one medium and one light, so the fog differs between them by the precision alone. The tiers' pictures differ without fog too (their own
    // lighting), so the lobby, where the fog is a few per cent, compares with minus without; the far layers, which the fog all but replaces, compare the fogged picture
    name: '[guard] fog: one view at both tiers gets the same fog (lobby: with minus without within 4 levels; far layers: the fogged picture within 6)',
    url: '/showcase-inn.html',
    timeout: 600000,
    async run({ page, check }) {
      const [lh, ll, fh, fl] = [await run(page, 'lobby_sunpatch', 'high'), await run(page, 'lobby_sunpatch', 'low'), await run(page, 'far_layers', 'high'), await run(page, 'far_layers', 'low')];
      for (const k of ['p5', 'med']) {
        const dh = lh.on[k] - lh.off[k], dl = ll.on[k] - ll.off[k];
        check(`lobby ${k}: with minus without, high ${dh.toFixed(1)}, low ${dl.toFixed(1)} (${lh.mode} / ${ll.mode})`, Math.abs(dh - dl) < 4, JSON.stringify({ h: lh.on, l: ll.on }));
        check(`far layers ${k}: fogged picture, high ${fh.on[k].toFixed(1)}, low ${fl.on[k].toFixed(1)}`, Math.abs(fh.on[k] - fl.on[k]) < 6, JSON.stringify({ h: fh.on, l: fl.on }));
      }
      for (const r of ['facade_d800', 'facade_d2500']) if (fh.layers[r] && fl.layers[r])
        check(`${r}: fogged facade, high ${lum(fh.layers[r].on).toFixed(1)}, low ${lum(fl.layers[r].on).toFixed(1)}`, Math.abs(lum(fh.layers[r].on) - lum(fl.layers[r].on)) < 6, '');
    },
  },
];
