// Replay only completed captures by default. --legacy reads pre-receipt CSVs for observation only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ev100ToExposure } from '../../engine/render/units.js';

export function tripDirectory(argv) {
  const i = argv.indexOf('--out');
  if (i >= 0) assert.ok(argv[i + 1] && !argv[i + 1].startsWith('--'), '--out needs a directory');
  return resolve(i < 0 ? 'out/exposure-trip' : argv[i + 1]);
}

export const tripCases = ['low', 'high'].flatMap(preset => [1, 8].flatMap(sky =>
  [false, true].map(fixed => ({ name: [preset, sky, fixed ? 'fixed' : 'auto'].join('-'), preset, sky, fixed }))));
export const digest = csv => createHash('sha256').update(csv).digest('hex');
export const tripX = f => Math.max(0, Math.min(12, f - 29, 234 - f));

// Capture and replay use the executed mode, never a default substituted for a missing readback.
export function checkExposure({ exposure, path }, expected, gain) {
  assert.equal(path.path, 'raster');
  assert.equal(path.requested, 'raster');
  assert.equal(path.giState.actualPath, path.path);
  assert.equal(exposure.mode, expected);
  assert.ok(Number.isFinite(gain) && gain > 0, 'missing exposure readback');
  assert.equal(exposure.trim, 1);
  if (expected === 'fixed') {
    assert.ok(Number.isFinite(exposure.ev100));
    assert.ok(Math.abs(gain / ev100ToExposure(exposure.ev100) - 1) < 1e-6);
  } else if (expected === 'off (exposure 1)') assert.ok(Math.abs(gain - 1) < 0.001);
  else {
    assert.equal(expected, 'auto');
    assert.equal(exposure.metering.pinned, false);
    assert.ok(exposure.metering.min < exposure.metering.max, 'meter cannot adapt');
  }
}

function readCurve(csv) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  assert.equal(header, 'f,x,exp,mean,white,black,stepMs,exposureMs,pixelsMs');
  assert.equal(lines.length, 570);
  return lines.map((line, i) => {
    const fields = line.split(',');
    assert.ok(fields.length === 9 && fields.every(v => v.trim() && Number.isFinite(Number(v))), 'invalid CSV sample ' + i);
    const [f, x, exp, mean, white, black] = fields.map(Number);
    assert.equal(f, i);
    assert.equal(x, tripX(f));
    assert.ok(exp > 0 && mean > 0 && mean <= 255 && white >= 0 && black >= 0 && white + black <= 1);
    return { exp, mean, white, black };
  });
}

function review({ name, fixed }, rows, info) {
  const outdoor = rows.slice(41, 223), indoor = rows.slice(234);
  const a = rows[29], b = outdoor.at(-1), c = indoor.at(-1);
  const clipped = rows.flatMap((r, i) => r.white > 0 ? [i] : []);
  console.log(name, 'gains', [a.exp, b.exp, c.exp], 'near-white frames', clipped.length,
    'first/last', clipped[0], clipped.at(-1), 'peak white/black', ...['white', 'black'].map(k => Math.max(...rows.map(r => r[k]))));
  if (!info) return; // Explicitly requested historical observation.
  for (const data of [info.first, info.last]) {
    checkExposure(data, fixed ? 'fixed' : 'auto', data.gain);
    assert.equal(data.path.giState.state, 'none');
    assert.equal(data.path.giState.requested, 'none');
    for (const flag of ['enabled', 'mounted', 'updated']) assert.equal(data.path.giState[flag], false);
    assert.equal(data.levels.shadows, info.task.preset);
    assert.equal(data.upscale, null, 'unexpected upscaler');
    if (fixed) assert.equal(data.exposure.ev100, 10);
  }
  assert.ok(rows.every(r => r.white < 1 && r.black < 1), name + ' blank frame');
  assert.equal(info.last.gain, c.exp);
  if (fixed) assert.ok(rows.every(r => r.exp === info.first.gain), name + ' fixed multiplier changed');
  else assert.ok(a.exp > 1.3 * b.exp, name + ' meter did not respond');
  assert.ok(b.mean > a.mean && Math.abs(c.exp / a.exp - 1) < 0.05, name + ' round trip');
  const flashes = (arr, direction) => arr.slice(1).some((r, i) => {
    const change = r.mean / arr[i].mean - 1;
    return (fixed ? Math.abs(change) : direction * change) > 0.02;
  });
  assert.ok(!flashes(outdoor, 1) && !flashes(indoor, -1), name + ' flash during hold');
  return b;
}

export function reviewTrip(dir, run, legacy = false) {
  if (!legacy) {
    assert.equal(run.status, 'complete', 'incomplete or failed capture');
    assert.match(run.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(Object.keys(run.cases).sort(), tripCases.map(c => c.name).sort());
  }
  const ends = {};
  for (const task of tripCases) {
    const info = legacy ? null : run.cases[task.name];
    const csv = readFileSync(resolve(dir, legacy ? '' : run.id, task.name + '.csv'), 'utf8');
    if (!legacy) {
      assert.equal(info.runId, run.id, 'mixed runs');
      assert.deepEqual(info.task, task);
      assert.equal(info.sha256, digest(csv), 'changed CSV ' + task.name);
    }
    ends[task.name] = review(task, readCurve(csv), info);
  }
  if (legacy) return;
  for (const preset of ['low', 'high']) for (const mode of ['auto', 'fixed']) {
    const [normal, bright] = [1, 8].map(sky => ends[[preset, sky, mode].join('-')]);
    assert.ok(bright.mean > normal.mean, 'sky change must be visible');
    assert.ok(Math.abs(bright.exp / normal.exp - 1) < 0.05, 'background must not dominate surface metering');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = tripDirectory(process.argv), legacy = process.argv.includes('--legacy');
  if (legacy) console.log('OBSERVATION ONLY: no capture receipt, no acceptance verdict');
  reviewTrip(dir, legacy ? null : JSON.parse(readFileSync(resolve(dir, 'run.json'), 'utf8')), legacy);
  if (!legacy) console.log('PASS exposure round trip (meter response and hold limits only)');
}
