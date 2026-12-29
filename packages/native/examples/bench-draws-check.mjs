import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { meter } from '../src/frameMeter.js';

const path = join(tempProject('draw-cadence-'), 'test.json');
function record(draws, workload = false, noOpRecords = 0) {
  let scene;
  const render = {};
  const m = meter({
    renderer: { info: { render }, frame: { describe(totalsOnly) {
      assert.equal(totalsOnly, true, 'meter must avoid building the pass list');
      return { scene, graph: { initialBufferReads: 17 } };
    } } },
    quality: { describe: () => ({ levers: {} }), caps: {} },
  }, 1);
  for (const [i, value] of [1000, 999, ...draws].entries()) {
    scene = value == null ? null : { fast: value - 3 + noOpRecords, js: 3, mergedDraws: value - 10, trimmedInstances: value * 3 };
    render.triangles = value == null ? undefined : value * 12;
    render.drawCalls = value;
    m.take(i);
  }
  m.save(path);
  const report = JSON.parse(readFileSync(path, 'utf8'));
  return workload ? report.workload : report.drawCadence;
}
const pattern = Array.from({ length: 32 }, (_, i) => i % 7 === 1 ? 300 : 100);
const result = record(pattern);
assert.equal(result?.periodFrames, 7);
assert.equal(result.peakDraws, 300);
assert.equal(record(pattern, false, 20).peakDraws, 300, 'ignore records that emit no GPU draw');
assert.equal(result.medianDraws, 100);
assert.equal(result.peakFrames, 5);
assert.equal(record(pattern.slice(0, 9)), null);
assert.equal(record(pattern.with(12, 300)), null);
assert.equal(record(pattern.with(12, null)), null);
assert.equal(record(Array(32).fill(100)), null);
assert.deepEqual(record(pattern, true), {
  drawsMedian: 100, drawsP95: 300, trianglesMedian: 1200, trianglesP95: 3600,
  mergedDrawsMedian: 90, mergedDrawsP95: 290, trimmedInstancesMedian: 300, trimmedInstancesP95: 900,
  initialBufferReadsMedian: 17, initialBufferReadsP95: 17,
  replayMedian: 97, replayP95: 297, jsMedian: 3, jsP95: 3,
});
assert.equal(record([null, null], true).trianglesMedian, null);
console.log('Native bench recurring draws OK');
