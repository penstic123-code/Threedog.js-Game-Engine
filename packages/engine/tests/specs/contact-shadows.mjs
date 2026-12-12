// Contact-shadows technique example (examples/techniques/contact-shadows, page /contact-shadows.html). Reads the frame's brightness just beside the
// base of a 10 cm cup on a table and a 12 cm block on the ground, on the side away from the sun, against open spots on the same surfaces.
// With the technique the base is clearly darker (the object sits); with the example's loose settings (?mode=float, 70 m box, 4 cm normal bias, full
// fill) the contact stays near open brightness (it floats). Also: the handle writes on the page's own lights and gives their values back, the AO pass joins the chain.

// brightness (0..1, mean of rgb over 3x3 px) at world points; contact points are pushed out of the base along the ground, away from the sun
const read = async () => {
  const { THREE, points, picture } = window.contactTest;
  const sun = picture.sun.position.clone().sub(picture.sun.target.position).setY(0).normalize();
  engine.dev.step(1 / 60);   // render, then read the canvas in the same task (engine.dev.pixels copies it before its first await)
  const { width: W, height: H, data } = await engine.dev.pixels();   // top row first on every backend
  const at = (p) => {
    const v = new THREE.Vector3(...p).project(engine.camera), px = Math.floor((v.x + 1) / 2 * W), py = Math.floor((1 - v.y) / 2 * H);
    let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((py + dy) * W + px + dx) * 4; s += data[i] + data[i + 1] + data[i + 2]; }
    return +(s / 27 / 255).toFixed(3);
  };
  const contact = ({ at: [x, y, z], r }) => at([x - sun.x * (r + 0.015), y, z - sun.z * (r + 0.015)]);
  const o = { cup: contact(points.cup), tableOpen: at(points.tableOpen), block: contact(points.block), groundOpen: at(points.groundOpen) };
  return { ...o, cupRatio: +(o.cup / o.tableOpen).toFixed(3), blockRatio: +(o.block / o.groundOpen).toFixed(3) };
};

// auto exposure off: each page load eases to its own average, so the technique and the loose page compared their ratios through two different
// exposures on the tone curve's bent part (on a GPU that alone ate the block margin)
const measure = (ev) => ev(src => { try { engine.gfx.post.get('autoExposure').enabled = false; engine.dev.step(0.5); return (0, eval)(`(${src})`)(); } catch (err) { return { err: String(err.stack) }; } }, read.toString());

export const specs = [
  {
    name: 'contact-shadows technique: small objects darken their base (loose settings float); the handle writes and gives back shadow, fill and AO',
    url: '/contact-shadows.html?threedog-headless',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      const fixed = await measure(ev);
      if (fixed.err) { check('runs without error', false, fixed.err); return; }
      check('with the technique the cup\'s base on the table is clearly darker than open table (< 0.75)', fixed.cupRatio < 0.75, JSON.stringify(fixed));
      check('with the technique the block\'s base on the ground is clearly darker than open ground (< 0.75)', fixed.blockRatio < 0.75, JSON.stringify(fixed));

      const h = await ev(() => { try {
        const { cs, picture: { sun, hemi } } = window.contactTest, values = () => ({ extent: sun.shadow.camera.right, nb: sun.shadow.normalBias, fill: hemi.intensity });
        const on = values(), d = cs.describe();
        cs.remove();
        return { on, off: values(), d };
      } catch (err) { return { err: String(err.stack) }; } });
      if (h.err) { check('handle runs without error', false, h.err); return; }
      check('the handle writes the page\'s sun and fill (8 m box, 1.2 cm normal bias, fill x 0.4; texel 0.78 cm)',
        h.on.extent === 8 && h.on.nb === 0.012 && Math.abs(h.on.fill - 0.4 * h.off.fill) < 1e-9 && h.d.texelCm === 0.78, JSON.stringify(h));
      check('remove() gives back the values it found (70 m, 4 cm normal bias, full fill)', h.off.extent === 70 && h.off.nb === 0.04 && h.off.fill === 1.2, JSON.stringify(h.off));

      await page.goto(page.url().replace('?threedog-headless', '?threedog-headless&ao=1'));
      await page.waitForFunction(() => window.engine?.ready, null, { timeout: 60000 });
      const ao = await ev(() => { try { engine.dev.step(0.2); return { post: engine.gfx.post.list?.().map(e => `${e.name}:${e.enabled}`) ?? [] }; } catch (err) { return { err: String(err.stack) }; } });
      check('?ao=1 puts the AO pass in the post chain, on', !ao.err && ao.post.includes('ao:true'), JSON.stringify(ao));

      await page.goto(page.url().replace('&ao=1', '&mode=float'));
      await page.waitForFunction(() => window.engine?.ready, null, { timeout: 60000 });
      const float = await measure(ev);
      if (float.err) { check('float mode runs without error', false, float.err); return; }
      check('loose settings (?mode=float): the cup\'s base barely darkens (the failure the README shows) and less than with the technique',
        float.cupRatio > fixed.cupRatio + 0.15, JSON.stringify({ fixed, float }));
      // the engine's default GTAO now darkens a block's base on the open ground even with loose settings (the cup on the table is out of its reach), so the technique's margin there is smaller than before: still darker, but no longer by 0.1
      check('loose settings: the block on the ground darkens its base less than with the technique', float.blockRatio > fixed.blockRatio + 0.03, JSON.stringify({ fixed, float }));
      check('no page or shader errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    },
  },
  {
    // no WebGPU, as on a machine without it: the engine's renderer falls back to three's WebGL2 backend, still with a reversed depth buffer.
    // A map size changed after the first draw goes through engine.gfx.shadows.setMapSize: three's shadow node owns the map it made, so dropping
    // light.shadow.map by hand leaves it null for good (fog's sun test and inspect read it there) and, at an unchanged size, breaks the frame
    name: 'contact-shadows technique on the WebGL2 backend: a new map size after the first draw keeps the shadow and light.shadow.map',
    url: '/contact-shadows.html?threedog-headless',
    async run({ page, check, ev }) {
      await page.addInitScript(() => Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true }));
      await page.reload();
      await page.waitForFunction(() => window.engine?.ready, null, { timeout: 60000 });
      const map = () => ev(() => { const s = window.contactTest.picture.sun.shadow; return { width: s.map?.width ?? null, backend: engine.describe().renderer.backend, reversed: !!engine.renderer.reversedDepthBuffer }; });
      const first = await measure(ev), m0 = await map();
      check('the page runs on WebGL2 with reversed depth', m0.backend === 'webgl2' && m0.reversed, JSON.stringify(m0));
      check('first draw: the cup and the block darken their base (< 0.75)', !first.err && first.cupRatio < 0.75 && first.blockRatio < 0.75, JSON.stringify(first));
      await ev(() => { const t = window.contactTest, { sun, hemi } = t.picture; t.cs.remove(); t.cs = t.applyContactShadows(engine, { sun, hemi, mapSize: 4096 }); });
      const big = await measure(ev), m1 = await map();
      check('after applying with mapSize 4096: light.shadow.map is there at 4096', m1.width === 4096, JSON.stringify(m1));
      check('after applying with mapSize 4096: the cup and the block still darken their base (< 0.75)', !big.err && big.cupRatio < 0.75 && big.blockRatio < 0.75, JSON.stringify(big));
      await ev(() => { window.contactTest.cs.remove(); engine.dev.step(1 / 60); });   // the new map is made at the next draw
      const m2 = await map();
      check('remove() puts the 2048 map back', m2.width === 2048, JSON.stringify(m2));
    },
  },
];
