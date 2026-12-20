// node examples/bedroom-shadow-check.mjs [bedroom.png ...]
// Default: render both import paths. Inputs must use the bedroom's fixed 16:9 camera.
// --furniture [bedroom-lit.png ...]: include the ceiling fixture's projected shadows.
// --lighting [reference.png realtime.png]: check the 120-frame cold start against 4096 spp.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import sharp from 'sharp';

const files = process.argv.slice(2);
const furniture = !files.length || files[0] === '--furniture';
if (files[0] === '--furniture') files.shift();
if (files[0] === '--lighting') {
  files.shift();
  if (!files.length) {
    for (const [name, flags] of [['reference', ['--reference', '4096']], ['high', ['--quality', 'high', '--frames', '120']]]) {
      const file = resolve(import.meta.dirname, '../out/bedroom-light-' + name + '.png');
      execFileSync(process.execPath, [resolve(import.meta.dirname, '../bin/shot.mjs'), 'bedroom', file,
        '--size', '640x360', '--exposure', '3.6', ...flags], { stdio: 'inherit', timeout: 300000 });
      files.push(file);
    }
  }
  assert.equal(files.length, 2, 'expected a reference and a realtime image');
  const { flipError } = await import('../../tools/lib/flip.mjs');
  const { readRgb } = await import('../../tools/lib/image.mjs');
  const [a, b] = await Promise.all(files.map(file => readRgb(file)));
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  const { mean } = flipError(a.data, b.data, a.width, a.height);
  console.log('Bedroom mean FLIP', mean);
  // Fixed camera, exposure and resolution above. The slow warmup measured 0.295.
  assert(mean < 0.22, 'indirect lighting has not converged enough at frame 120');
}
if (!files.length) {
  for (const mode of ['raw', 'hot']) {
    const file = resolve(import.meta.dirname, '../out/bedroom-shadow-' + mode + '.png');
    execFileSync(process.execPath, [resolve(import.meta.dirname, 'asset-demo/main.js'),
      '--headless', '--run', mode, '--frames', '48', '--shot', file], { stdio: 'inherit', timeout: 300000 });
    files.push(file);
  }
}
for (const file of files) {
  const pixels = await sharp(file).resize(1280, 720).removeAlpha().greyscale().raw().toBuffer();
  const sample = (x, y) => pixels[y * 1280 + x];
  if (furniture) {
    // Each pair stays on one surface, clear of the furniture geometry.
    // The daylight-only control has no tabletop/leg projection in these spots.
    const patch = (x, y) => {
      let sum = 0;
      for (let j = -2; j <= 2; j++) for (let i = -2; i <= 2; i++) sum += sample(x + i, y + j);
      return sum / 25;
    };
    for (const [name, x, y, lx, ly] of [
      ['desk leg', 297, 557, 296, 572],
      ['chair', 412, 541, 354, 562],
      ['bed', 490, 625, 450, 625],
    ]) {
      const ratio = patch(x, y) / patch(lx, ly);
      console.log(name, 'shadow/lit', ratio.toFixed(3));
      assert(ratio > 0 && ratio < 0.75, name + ' shadow missing or crushed');
    }
  }
  // The pane divider crosses the yellow throw diagonally. Average along
  // its projected line, comparing the same fabric on either side.
  const stripe = offset => {
    let sum = 0;
    for (let x = 580; x <= 680; x++) sum += sample(x, Math.round(505 + (x - 633) * 0.355) + offset);
    return sum / 101;
  };
  const lit = (stripe(-10) + stripe(10)) / 2;
  const bar = Math.min(...[-2, -1, 0, 1, 2].map(stripe));
  let shade = 0;
  for (let y = 556; y <= 564; y++) for (let x = 842; x <= 850; x++) shade += sample(x, y) / 81;
  console.log(file, { lit, bar, shade });
  assert(lit > 0 && shade < lit * 0.8, 'missing direct sun patch');
  assert(bar < lit * 0.96, 'missing window divider shadow');
}
