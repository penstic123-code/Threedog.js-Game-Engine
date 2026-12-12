#!/usr/bin/env node
// A ray that leaves the scene sees the sky by direction (src/sky.js, one owner for every ray effect and the path tracer).
// scene/skygradient.js is a white sphere under a directional sky and no lights; this draws it at tier high and with the path-traced reference, and compares
// patches of the sphere: top vs bottom (zenith bright, nadir dark), right (+X, red sky) vs left, and the front (+Z, green sky) vs the back-lit rim.
// A flat sky colour (the old ray uniform) gives top = bottom. Pass: both images show top/bottom > 3, red on the +X side, and the realtime ratios stay within 35 % of the reference's.
// Usage: node examples/sky-check.mjs
import { spawnSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';

const HERE = import.meta.dirname, sharp = createRequire(import.meta.url)('sharp');
const dir = mkdtempSync(join(tmpdir(), 'sky-check-'));
const run = (out, ...flags) => {
  const r = spawnSync(process.execPath, [resolve(HERE, '../bin/shot.mjs'), 'skygradient', out, ...flags], { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`shot failed: ${r.stderr || r.stdout}`);
};
// patch mean in linear light (the PNG is sRGB)
const lin = v => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
async function patches(file) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const at = (cx, cy) => { let s = [0, 0, 0], n = 0; for (let y = cy - 6; y <= cy + 6; y++) for (let x = cx - 6; x <= cx + 6; x++) { const i = (y * info.width + x) * info.channels; for (let c = 0; c < 3; c++) s[c] += lin(data[i + c]); n++; } return s.map(v => v / n); };
  const L = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  const top = at(320, 105), bottom = at(320, 255), right = at(385, 180), left = at(255, 180);
  return { topBottom: L(top) / L(bottom), redRight: right[0] / right[1], redLeft: left[0] / left[1], front: at(320, 180) };
}
const EXPOSURE = '0.12';   // fixed, low: both pictures stay in the tone curve's near-linear part, so patch ratios are radiance ratios
const rt = join(dir, 'rt.png'), ref = join(dir, 'ref.png');
run(rt, '--quality', 'high', '--frames', '60', '--exposure', EXPOSURE);
run(ref, '--reference', '256', '--exposure', EXPOSURE);
const a = await patches(rt), b = await patches(ref);
console.log('realtime  ', JSON.stringify(a));
console.log('reference ', JSON.stringify(b));
const fails = [];
for (const [n, p] of [['realtime', a], ['reference', b]]) {
  if (!(p.topBottom > 3)) fails.push(`${n}: top/bottom ${p.topBottom.toFixed(2)} <= 3 (flat sky)`);
  if (!(p.redRight > p.redLeft * 1.1)) fails.push(`${n}: +X side not redder than -X (${p.redRight.toFixed(2)} vs ${p.redLeft.toFixed(2)})`);
}
if (Math.abs(a.topBottom / b.topBottom - 1) > 0.35) fails.push(`top/bottom: realtime ${a.topBottom.toFixed(2)} vs reference ${b.topBottom.toFixed(2)}`);
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'sky-check: ok');
process.exit(fails.length ? 1 : 0);
