// [guard] The picture ruler: eight Khronos glTF sample models under a Poly Haven HDRI, one fixed camera, fixed tone map and exposure, drawn through the
// engine's own loader and renderer on software rendering (SwiftShader: the same pixels on every machine), compared by FLIP with the committed
// pictures in tests/picture-ruler/refs/. What it is: a REGRESSION ruler. The references are what this engine drew on the day they were taken, not
// what a path tracer or the glTF spec says; a red line means "the picture moved", and whether the new picture is better is a human question
// (take it with --update-snapshots once it is). What it is not: a correctness measure (the physics guards, tests/specs/picture-physics.mjs, are).
// Models, licences and the page: tests/picture-ruler/ASSETS.md. The threshold and how it was derived: below, THRESHOLD.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { flipMap, heatmapRgb } from '@threedog/tools/flip';
import { readRgb } from '@threedog/tools/image';
import { pngFromPixels } from '@threedog/tools/png-fixture';

const DIR = fileURLToPath(new URL('../picture-ruler/', import.meta.url));
const REFS = join(DIR, 'refs');
const OUT = join(fileURLToPath(new URL('../../', import.meta.url)), '.threedog', 'picture-ruler');   // what the last run drew, and a FLIP heat map per scene

/**
 * Limits for one scene against its reference (the numbers and their derivation are also in tests/picture-ruler/ASSETS.md "Threshold").
 * Noise: three runs of the whole ruler on one machine drew the same pixels every time (SwiftShader is deterministic), so every scene measured the floor
 * of the metric itself: mean FLIP 3.236e-7 (what two identical pictures give), 0 pixels above 0.1. The rule "twice the largest noise" gives 6.5e-7, but a
 * single pixel off by one level in one channel already measures 7.2e-7, so that would go red on a one-pixel rounding difference. mean is therefore 1e-5,
 * 30 x the floor: above one off-by-one pixel (7.2e-7), below one pixel off by 40 levels (2.3e-5) and a 20 x 20 block off by 20 levels (6.6e-4), and far
 * below what a material slip does (the control below moves the weakest scene, the normal-map one, by 2.2e-3). bad: no pixel may differ perceptibly
 * (FLIP above badAt), so a small broken patch cannot hide in the mean of 230 400 pixels.
 */
const THRESHOLD = { mean: 1e-5, bad: 0, badAt: 0.1 };

/** Mean FLIP, and the share of pixels with FLIP above `at`: a small broken material moves the share long before it moves the mean */
function measure(ref, now, at = THRESHOLD.badAt) {
  const map = flipMap(ref.data, now.data, ref.width, ref.height);
  let sum = 0, bad = 0;
  for (const v of map) { sum += v; if (v > at) bad++; }
  return { mean: sum / map.length, bad: bad / map.length, map };
}

export const specs = [{
  name: '[guard] picture-ruler: Khronos glTF models under a CC0 HDRI stay within FLIP of their references (regression, not correctness)',
  url: '/tests/picture-ruler/?threedog-preset=high', timeout: 600000,
  // the references are SwiftShader pictures: on a GPU the FLIP would measure the GPU against SwiftShader, not a regression
  software: true,
  async run({ page, check }) {
    const update = !!process.env.THREEDOG_UPDATE_SNAPSHOTS;
    mkdirSync(OUT, { recursive: true }); mkdirSync(REFS, { recursive: true });
    await page.waitForFunction(() => window.ready === true, null, { timeout: 120000 });
    const names = await page.evaluate(() => Object.keys(window.SCENES));
    const canvas = page.locator('#view'), report = {};
    const take = async (name, wrong) => {
      const info = await page.evaluate(([n, w]) => window.show(n, { wrong: w }), [name, wrong]);
      const shot = join(OUT, `${name}${wrong ? '.wrong' : ''}.png`);
      await canvas.screenshot({ path: shot, type: 'png' });
      return { info, shot };
    };
    for (const name of names) {
      const { info, shot } = await take(name, false);
      const refFile = join(REFS, `${name}.png`);
      if (update) { writeFileSync(refFile, readFileSync(shot)); check(`${name}: reference written`, true); continue; }
      if (!existsSync(refFile)) { check(`${name}: has a reference picture`, false, `${refFile} is missing: run threedog test picture-ruler --update-snapshots`); continue; }
      const [ref, now] = await Promise.all([readRgb(refFile), readRgb(shot)]);
      if (ref.width !== now.width || ref.height !== now.height) { check(`${name}: same size as its reference`, false, `${now.width}x${now.height} vs ${ref.width}x${ref.height}`); continue; }
      const { mean, bad, map } = measure(ref, now);
      report[name] = { mean, bad, backend: info.backend };
      writeFileSync(join(OUT, `${name}.flip.png`), pngFromPixels(now.width, now.height, heatmapRgb(map), 2));
      check(`${name}: FLIP to reference mean ${mean.toExponential(2)} <= ${THRESHOLD.mean}, pixels above ${THRESHOLD.badAt} ${(bad * 100).toFixed(3)}% <= ${THRESHOLD.bad * 100}%`,
        mean <= THRESHOLD.mean && bad <= THRESHOLD.bad, `heat map ${join(OUT, name + '.flip.png')}`);
    }
    // The control: the same scenes with every material's roughness 0.1 toward the middle. A ruler that cannot see that is not measuring: every scene must be red.
    if (!update) for (const name of names) {
      const { shot, info } = await take(name, true), [ref, now] = await Promise.all([readRgb(join(REFS, `${name}.png`)), readRgb(shot)]);
      const m = measure(ref, now); report[name].control = { mean: m.mean, bad: m.bad, materials: info.touched };
      check(`${name}: control (roughness 0.1 off on ${info.touched} materials) is seen: mean ${m.mean.toExponential(2)} > ${THRESHOLD.mean}`, info.touched > 0 && m.mean > THRESHOLD.mean);
    }
    writeFileSync(join(OUT, 'flip.json'), JSON.stringify(report, null, 1));
  },
}];
