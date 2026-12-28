// Real runGame entry for m3-visual-contracts-check --managed. Exercise the R48
// surface on the round-trip timeline, with the actual host defaults and no cuts.
import assert from 'node:assert/strict';
import { runGame } from 'threedog-native/core';
import { checkExposure, tripX } from '../exposure-trip-report.mjs';
import { computeRegionStats } from '../../src/control/regionStats.js';
import { buildSurface } from '../surface-exposure-check.mjs';

const rect = { x: 124, y: 68, width: 8, height: 8 };
const delta = (a,b) => Math.max(...a.map((c,i) => Math.abs(c - b[i])));
let baseline;
for (const label of ['auto', 'repeat', 'stable']) {
  const fixed = label === 'stable';
  let e, backdrop;
  await runGame({ width: 256, height: 144, ...(fixed ? { autoExposure: false } : {}) }, engine => {
    e = engine;
    backdrop = buildSurface(e).backdrop;
    backdrop.material.color.setScalar(.025);
  });
  try {
    const draw = () => e.dev.step(1 / 60, { render: true, describe: false });
    for (let i = 0; i < 330; i++) await draw();
    const samples = [];
    for (let f = 0; f < 570; f++) {
      backdrop.material.color.setScalar(.025 + (2 - .025) * tripX(f) / 12);
      await draw();
      if (![0, 29, 35, 41, 222, 234, 569].includes(f)) continue;
      const gain = await e.quality.readExposure();
      const { exposure, path, levers, levels } = e.quality.describe();
      checkExposure({ exposure, path }, fixed ? 'off (exposure 1)' : 'auto', gain);
      const pixels = e.renderer.readPixels();
      const subject = computeRegionStats(pixels, 256, 144, rect).medianRgb;
      const background = computeRegionStats(pixels, 256, 144, { ...rect, x: 4, y: 4 }).medianRgb;
      assert.ok(subject[0] > subject[1] && subject[1] > subject[2], 'colored patch missing');
      const method = [path.path, path.giState.state, path.giState.updated, levers.upscaleMode, levers.ao, levels.renderScale];
      samples.push({ f, gain, subject, background, method });
    }
    const [,dark,,,bright,,back] = samples;
    const shift = delta(dark.subject, bright.subject), recovery = Math.abs(back.gain / dark.gain - 1);
    console.log(label, JSON.stringify({ samples, shift, recovery }));
    assert.ok(bright.background[0] > dark.background[0] + 80, 'background did not change');
    if (!baseline) baseline = samples;
    for (const [i,s] of samples.entries()) {
      assert.deepEqual(s.method, baseline[i].method, 'render path changed');
      if (fixed) assert.ok(Math.abs(s.gain - 1) < .001);
      else if (label === 'repeat') assert.ok(delta(s.subject, baseline[i].subject) <= 3, 'repeat noise');
    }
    if (fixed) assert.ok(shift <= 3 && delta(dark.subject, back.subject) <= 3, 'stable palette');
    else assert.ok(dark.gain > 1.3 * bright.gain && recovery < .05, 'meter response and return');
  } finally { await e.dispose(); }
}
console.log('PASS managed surface stability (fixed) and metering response (auto), no preference verdict');
