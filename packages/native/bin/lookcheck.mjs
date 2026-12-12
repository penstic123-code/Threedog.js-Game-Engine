#!/usr/bin/env node
// Look check of one scene: the realtime picture against the path-traced reference (src/pathtrace.js), plus the shared picture checks (packages/tools/picture/look.mjs:
// clipping, luminance percentiles, gamut-edge saturation, colour count; warnings with their sources, never a failure).
//   node bin/lookcheck.mjs <scene> [--quality high] [--spp 1024] [--exposure 1.05]
// Output: mean FLIP (tools/lib/flip.mjs, 0 = same, 1 = worst), the exposure both pictures went through (null: no auto exposure, unmanaged scene), look numbers of both
// pictures with warnings, reference render time. Pictures land in out/lookcheck/<scene>-{realtime,reference}.png (+ .pfm float dump), heat map in <scene>-flip.png.
// Managed scenes (bedroom) are drawn by the engine's Quality tier (--quality); plain scenes (materials-rt) have no tier, their realtime picture is the scene's own ray path (shot --rt).
// Exit code is non-zero only when a step crashes.
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { flipError, heatmapRgb } from '../../tools/lib/flip.mjs';
import { readRgb } from '../../tools/lib/image.mjs';

const argv = process.argv.slice(2);
const val = f => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const scene = argv.find((a, i) => !a.startsWith('--') && !['--quality', '--spp', '--exposure'].includes(argv[i - 1]));
if (!scene) { console.error('usage: node bin/lookcheck.mjs <scene> [--quality high] [--spp 1024] [--exposure <fixed multiplier, both pictures>]'); process.exit(2); }
const quality = val('--quality'), spp = val('--spp') || '1024';
const dir = resolve(import.meta.dirname, '../out/lookcheck');
mkdirSync(dir, { recursive: true });
const shot = resolve(import.meta.dirname, 'shot.mjs');
const run = (label, args) => {
  const r = spawnSync(process.execPath, [shot, scene, ...args], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { console.error(`${label} failed (exit ${r.status}):\n${r.stdout}${r.stderr}`); process.exit(1); }
  return r.stdout;
};

const { build } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene', `${scene}.js`)));
const managed = !!build({}).managed;
const rtPath = resolve(dir, `${scene}-realtime.png`), refPath = resolve(dir, `${scene}-reference.png`);
const fixed = val('--exposure');   // a fixed exposure for both pictures in place of auto exposure (to tell the curve's effect from the exposure's)
const rtOut = run('realtime', [rtPath, ...(managed ? (quality ? ['--quality', quality] : []) : ['--rt']), ...(fixed ? ['--exposure', fixed] : [])]);
// same curve and exposure on both sides: the reference renderer has the same default tone curve, and gets the exposure the realtime picture's auto exposure settled on.
// Why its value and not the reference metering itself: a realtime picture that is too bright would meter itself down to the same grey and hide the error from FLIP
const exposure = +(/exposure=([\d.e+-]+)/.exec(rtOut)?.[1] || 0);
const refOut = run('reference', [refPath, '--reference', spp, ...(exposure > 0 ? ['--exposure', String(exposure)] : [])]);
const refTime = /reference \d+ spp, ([\d.]+) s/.exec(refOut)?.[1];

const [a, b] = await Promise.all([readRgb(refPath), readRgb(rtPath)]);
const { mean, map } = flipError(a.data, b.data, a.width, a.height);
const sharp = createRequire(import.meta.url)('sharp');
await sharp(heatmapRgb(map), { raw: { width: a.width, height: a.height, channels: 3 } }).png().toFile(resolve(dir, `${scene}-flip.png`));
// the picture checks shared with 3.x `threedog shot` (one implementation, thresholds and their sources live there)
const { lookNumbers } = await import(pathToFileURL(resolve(import.meta.dirname, '../../tools/picture/look.mjs')));
const look = { realtime: lookNumbers(b.data, { channels: 3 }), reference: lookNumbers(a.data, { channels: 3 }) };
console.log(JSON.stringify({
  scene, realtime: managed ? `quality ${quality || 'auto'}` : 'rt (shadow+reflect)', referenceSpp: +spp, referenceSeconds: refTime ? +refTime : null,
  exposure: exposure || null, meanFlip: +mean.toFixed(4), look, pictures: dir,
}, null, 1));
