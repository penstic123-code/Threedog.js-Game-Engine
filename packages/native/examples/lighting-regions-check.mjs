// The light regions (packages/tools/lib/lightRegions.mjs) must stay cell for cell what the lighting gate always cut: the cell geometry of two Lucent views
// (villa kitchen_island, the dusk pool_exterior) is the fixture, the counts and mask hashes were taken from the old in-gate code before the definition moved to the shared module.
// No GPU: classifyRegions works on the cell geometry only.
//   node examples/lighting-regions-check.mjs                 check
//   node examples/lighting-regions-check.mjs --make <dir>    rebuild the fixture from <dir>/<name>.aov.bin|json (archived AOV frames, 960x540); the expected hashes then come from the CURRENT code, so only do it for a reviewed, intended region change
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync, gzipSync } from 'node:zlib';
import { throws } from 'node:assert/strict';
import { classifyRegions, cellsFromAov, cellsFromRays, newCells } from '../../tools/lib/lightRegions.mjs';

for (const read of [cellsFromAov, cellsFromRays]) {
  for (const [w, h] of [[1366, 768], [8, 10], [0, 4], [4, NaN]]) throws(() => read(null, null, w, h), /positive multiple/);
}

const FIXTURE = new URL('./fixtures/lighting-regions-lucent.json.gz', import.meta.url), W = 960, H = 540;
const VIEWS = ['villa-day__kitchen_island', 'villa-dusk__pool_exterior'];
const FIELDS = [['hit', Uint8Array], ['glass', Uint8Array], ['sun', Uint8Array], ['px', Float32Array], ['py', Float32Array], ['pz', Float32Array], ['ny', Float32Array], ['up', Float32Array]];
const sha = a => createHash('sha1').update(Buffer.from(a.buffer, a.byteOffset, a.byteLength)).digest('hex').slice(0, 12);
const summary = (cell, panes) => {
  const R = classifyRegions(cell, panes), hash = {};
  for (const k in R.m) hash[k] = sha(R.m[k]);
  return { count: R.count, floorY: R.floorY, panes: R.panes, paneDist: sha(R.paneDist), hash };
};

const make = process.argv.indexOf('--make');
if (make > 0) {
  const dir = process.argv[make + 1], out = {};
  for (const n of VIEWS) {
    const meta = JSON.parse(readFileSync(`${dir}/${n}.aov.json`, 'utf8')), bin = readFileSync(`${dir}/${n}.aov.bin`);
    const cell = cellsFromAov(meta, new Float32Array(bin.buffer, bin.byteOffset, bin.byteLength / 4), W, H);
    out[n] = { panes: meta.panes, N: cell.N, cells: Object.fromEntries(FIELDS.map(([f]) => [f, Buffer.from(cell[f].buffer).toString('base64')])), expect: summary(cell, meta.panes) };
  }
  writeFileSync(FIXTURE, gzipSync(JSON.stringify(out)));
  console.log(`wrote ${FIXTURE.pathname}`);
  process.exit(0);
}

let bad = 0;
const fixture = JSON.parse(gunzipSync(readFileSync(FIXTURE)).toString());
for (const n of VIEWS) {
  const v = fixture[n], cell = newCells(v.N);
  for (const [f, T] of FIELDS) { const b = Buffer.from(v.cells[f], 'base64'); cell[f] = new T(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); }
  const got = summary(cell, v.panes), same = JSON.stringify(got) === JSON.stringify(v.expect);
  console.log(`${same ? 'ok ' : 'FAIL'} ${n}: ${Object.entries(got.count).map(([k, c]) => `${k} ${c}`).join(', ')}`);
  if (!same) { bad++; console.log('  expected', JSON.stringify(v.expect)); console.log('  got     ', JSON.stringify(got)); }
}
if (bad) process.exit(1);
