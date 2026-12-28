// Native diagnostic fixtures write to a private sibling of the results. A failed
// assertion (including disposal) must never turn a partial run into a baseline.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { join, relative } from 'node:path';
import { publishBatch } from '../../tools/lib/atomic.mjs';

// Publishing a subset leaves unrelated RGB files in place. Only the last
// successful picture manifest identifies which captures belong together.
export function checkPictureBaseline(run, baseline) {
  for (const key of ['fixture', 'width', 'height', 'preset'])
    assert.equal(run[key], baseline[key], 'baseline ' + key);
  assert.ok(['picture', 'both'].includes(baseline.mode), 'baseline has no pictures');
  for (const key of ['workloads', 'styles'])
    assert.ok(Array.isArray(baseline[key]) && run[key].every(x => baseline[key].includes(x)), 'baseline ' + key);
}

export async function captureRun(out, run, { compare, exclusive = false } = {}) {
  mkdirSync(out, { recursive: true });
  if (compare && !relative(realpathSync(compare), realpathSync(out))) {
    throw new Error('Use a separate --out directory from --compare');
  }
  const stage = mkdtempSync(join(out, '.capture-'));
  try {
    await run(stage);
    const files = readdirSync(stage, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
    // Publish metadata after the images it describes. Save directories are scratch data.
    const order = name => name === 'manifest.json' ? 2 : Number(name.endsWith('.json'));
    files.sort((a, b) => order(a) - order(b));
    publishBatch(tx => {
      for (const name of files) {
        const src = join(stage, name), dest = join(out, name);
        if (exclusive) tx.write(dest, readFileSync(src), true);
        else tx.move(src, dest);
      }
    });
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}
