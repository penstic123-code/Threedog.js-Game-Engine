// Day-night-grade technique example (examples/techniques/day-night-grade, page /day-night-grade.html). Moves the calendar through noon, dusk and
// night and reads the frame and describe(): the picture darkens in order but night stays readable, the lamps carry light at night (ground under a
// lamp brighter than open ground) and are off at noon, the grade is warm at dusk with saturation below 1 and cool at night; remove() stops
// the cycle and takes the grade pass out of the chain.

// at a time of day: mean brightness of the frame (every 4th pixel), brightness under a lamp and on open ground, the grade and exposure in effect
const at = async (time) => {
  const { THREE, picture } = window.dayNightTest, R = engine.renderer;
  engine.calendar.timeOfDay = time;
  for (let i = 0; i < 6; i++) engine.dev.step(1 / 30);   // picture/ writes the new keyframes
  const { width, height, data: all } = await engine.dev.pixels(), size = { x: width, y: height };   // same task as the last draw; top row first
  const lum = (i) => (0.2126 * all[i] + 0.7152 * all[i + 1] + 0.0722 * all[i + 2]) / 255;
  let s = 0, n = 0;
  for (let i = 0; i < all.length; i += 16) { s += lum(i); n++; }
  const spot = (p) => { const v = new THREE.Vector3(...p).project(engine.camera), x = Math.floor((v.x + 1) / 2 * size.x), y = Math.floor((1 - v.y) / 2 * size.y);
    let t = 0; for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) t += lum(((y + dy) * size.x + x + dx) * 4); return t / 9; };
  const { temperature, saturation } = picture.grade();
  return { mean: +(s / n).toFixed(3), underLamp: +spot([-0.9, 0, 2.1]).toFixed(3), open: +spot([-6, 0, 6]).toFixed(3), level: +picture.level().toFixed(3),
    temperature, saturation, chain: engine.gfx.post.list().map(e => e.name), exposure: +R.toneMappingExposure.toFixed(3) };
};

export const specs = [
  {
    name: 'day-night-grade technique: noon > dusk > night but night readable; lamps carry the night; warm dusk without extra saturation; cool night',
    url: '/day-night-grade.html?threedog-headless',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
      const r = await ev(src => { try { const f = (0, eval)(`(${src})`); return (async () => ({ noon: await f(0.5), dusk: await f(17.25 / 24), night: await f(22 / 24) }))(); }
        catch (err) { return { err: String(err.stack) }; } }, at.toString());
      if (r.err) { check('runs without error', false, r.err); return; }
      const { noon, dusk, night } = r, all = JSON.stringify(r);
      check('the picture darkens in order: noon > dusk > night', noon.mean > dusk.mean && dusk.mean > night.mean, all);
      check('night is dark (mean < 0.6 x noon) but readable (mean > 0.12)', night.mean < 0.6 * noon.mean && night.mean > 0.12, all);
      check('lamps are off at noon and fully on at night', noon.level === 0 && night.level === 1, all);
      check('at night the lamps carry the scene: ground under a lamp > 1.3 x open ground', night.underLamp > 1.3 * night.open, all);
      check('the grade pass is in the post chain', noon.chain.includes('grade'), all);
      check('dusk is warm (temperature > 0.2) with saturation below 1; night is cool (temperature < 0) and desaturated',
        dusk.temperature > 0.2 && dusk.saturation < 1 && night.temperature < 0 && night.saturation < 0.85, all);
      check('exposure follows the keyframes: lifted at night above noon', night.exposure > noon.exposure, all);

      const gone = await ev(() => { try {
        window.dayNightTest.picture.remove();
        engine.dev.step(1 / 30);
        return { chain: engine.gfx.post.list().map(e => e.name) };
      } catch (err) { return { err: String(err.stack) }; } });
      check('remove() takes the grade out of the chain', !gone.err && !gone.chain.includes('grade'), JSON.stringify(gone));
      check('no page or shader errors', errors.length === 0, errors.slice(0, 3).join(' | '));
    },
  },
];
