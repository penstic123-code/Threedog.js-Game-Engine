import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { captureRun, checkPictureBaseline } from './captureRun.mjs';

test('a picture comparison only uses pairs published in the baseline run', () => {
  const run = { fixture: 1, width: 960, height: 540, preset: 'high', mode: 'picture', workloads: ['room'], styles: ['flat'] };
  const compare = patch => checkPictureBaseline(run, { ...run, ...patch });
  compare({});
  compare({ mode: 'both', workloads: ['glass', 'room'], styles: ['lit', 'flat'] });
  assert.throws(() => compare({ mode: 'perf' }), /no pictures/);
  assert.throws(() => compare({ styles: ['lit'] }), /styles/);
  assert.throws(() => compare({ workloads: ['glass'] }), /workloads/);
  assert.throws(() => compare({ preset: 'low' }), /preset/);
});

function output(t) {
  const dir = mkdtempSync(join(tmpdir(), '3dog-capture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a comparison cannot overwrite its baseline via a directory alias', async t => {
  const dir = output(t), sibling = output(t), alias = join(sibling, 'alias');
  symlinkSync(dir, alias, 'junction');
  for (const out of [dir, alias]) {
    await assert.rejects(captureRun(out, () => assert.fail('should never run'), { compare: dir }), /separate --out/);
  }
});

test('unsuccessful validation leaves the last image and report untouched', async t => {
  const dir = output(t);
  const report = join(dir, 'report.json');
  writeFileSync(report, 'old');
  await assert.rejects(captureRun(dir, async stage => {
    writeFileSync(join(stage, 'report.json'), 'new');
    writeFileSync(join(stage, 'image.png'), 'bad');
    throw Error('validation');
  }), /validation/);
  assert.equal(readFileSync(report, 'utf8'), 'old');
  assert.ok(!existsSync(join(dir, 'image.png')));
});

test('exclusive publication rolls back a new image on a late report conflict', async t => {
  const dir = output(t);
  const write = stage => {
    writeFileSync(join(stage, 'report.json'), 'new');
    writeFileSync(join(stage, 'image.png'), 'ok');
  };
  writeFileSync(join(dir, 'report.json'), 'old');
  await assert.rejects(captureRun(dir, write, { exclusive: true }), /exists/);
  assert.equal(readFileSync(join(dir, 'report.json'), 'utf8'), 'old');
  assert.ok(!existsSync(join(dir, 'image.png')));
  await captureRun(dir, write);
  assert.equal(readFileSync(join(dir, 'report.json'), 'utf8'), 'new');
  assert.equal(readFileSync(join(dir, 'image.png'), 'utf8'), 'ok');
});
