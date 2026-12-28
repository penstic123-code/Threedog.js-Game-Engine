// M2 Step 3 (05 · C / Task 1B lower half): live multi-step observation regression.
// Verifies end-to-end on real Native runs:
// 1. Same seed sampling steps 2,4,6: mutating stable-ID object A only at step 4 and restoring at step 6
//    is caught at step 4 by v2 compareObservation (while step 6 matches baseline).
// 2. Predicting A's step-4 change passes while protecting object B and save state.
// 3. Accidentally mutating protected object B or save state fails with exact step/path.
// 4. Unmatched prediction path fails.
// 5. Incompatible conditions (different press, quality, or initial save fingerprint) are refused.
// 6. Long hold across sample points (KeyH:1-5) and frozen simTick across steps work deterministically.
// 7. Reverting the edit restores full baseline equivalence under identical conditions.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compareObservation } from '../bin/compareObservation.mjs';
import { handoff } from '../bin/handoff.mjs';

const cliBin = resolve(import.meta.dirname, '../bin/threedog-native.mjs');
const dir = mkdtempSync(join(tmpdir(), '3dog-live-steps-'));

function writeEntry(variant) {
  const entry = join(dir, 'main.mjs');
  const step4Delta = variant === 'mid-A'
    ? 'if (step === 4) boxA.position.x = 3; else boxA.position.x = 0;'
    : variant === 'bad-B'
      ? 'if (step === 4) { boxA.position.x = 3; boxB.position.x = 9; } else { boxA.position.x = 0; boxB.position.x = 5; }'
      : variant === 'bad-save'
        ? 'if (step === 4) { boxA.position.x = 3; engine.vars.set("gold", 88); } else { boxA.position.x = 0; }'
        : 'boxA.position.x = 0;';

  const freezeCode = variant === 'frozen'
    ? 'if (step === 2) engine.time.freeze("test-pause");'
    : '';

  writeFileSync(entry, `
import { runGame, THREE as T } from 'threedog-native/core';

let step = 0;
let holdCount = 0;

await runGame({
  state: true,
  gameplay: true,
  width: 96,
  height: 64,
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off' },
  renderProfile: { exposure: 'fixed' },
}, engine => {
  engine.camera.position.set(0, 0, 5);
  engine.camera.lookAt(0, 0, 0);
  const geo = new T.BoxGeometry(0.5, 0.5, 0.5);
  const mat = new T.MeshStandardMaterial({ color: 0x4488cc });
  const boxA = new T.Mesh(geo, mat);
  boxA.name = 'boxA';
  boxA.position.set(0, 0, 0);
  engine.add(boxA, { id: 'boxA' });

  const boxB = new T.Mesh(geo, mat);
  boxB.name = 'boxB';
  boxB.position.set(5, 0, 0);
  engine.add(boxB, { id: 'boxB' });

  engine.vars.set('gold', 100);
  engine.saves.define('wallet', {
    save: () => ({ gold: engine.vars.get('gold') }),
    load: d => { if (d && typeof d.gold === 'number') engine.vars.set('gold', d.gold); },
  });

  engine.input.bind({ hold: ['KeyH'] });
  engine.describe.add('actors', () => ({
    A: { x: boxA.position.x },
    B: { x: boxB.position.x },
    holding: engine.input.down('hold'),
    holdCount,
  }));

  engine.onFixed(() => {
    step++;
    if (engine.input.down('hold')) holdCount++;
    ${step4Delta}
    ${freezeCode}
  });
});
`);
  return entry;
}

function observe(outName, extraArgs = []) {
  const outPath = join(dir, outName);
  const res = spawnSync(process.execPath, [
    cliBin,
    'main.mjs',
    '--frames', '6',
    '--observe', outPath,
    '--observe-steps', '2,4,6',
    ...extraArgs,
  ], {
    cwd: dir,
    encoding: 'utf8',
    timeout: 90000,
    windowsHide: true,
    env: { ...process.env, THREEDOG_NATIVE_GUIDE: '0' },
  });
  assert.equal(res.status, 0, `observe ${outName} failed:\n${res.stderr}\n${res.stdout}`);
  assert.equal(existsSync(outPath), true, `${outName} must exist`);
  return outPath;
}

function writeRules(name, rules) {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(rules, null, 2));
  return p;
}

try {
  // 1. Baseline
  const entry = writeEntry('base');
  const baseFile = observe('base.json');
  const baseDoc = JSON.parse(readFileSync(baseFile, 'utf8'));
  assert.equal(baseDoc.version, 2);
  assert.deepEqual(baseDoc.steps, [2, 4, 6]);
  assert.deepEqual(baseDoc.samples.map(s => s.record.state.actors.A.x), [0, 0, 0]);
  assert.deepEqual(baseDoc.samples.map(s => s.record.state.actors.B.x), [5, 5, 5]);

  // 2. Step-4-only mutation of A, restored by step 6
  writeEntry('mid-A');
  const midFile = observe('mid.json');
  const midDoc = JSON.parse(readFileSync(midFile, 'utf8'));
  assert.deepEqual(midDoc.samples.map(s => s.record.state.actors.A.x), [0, 3, 0]);
  assert.notEqual(midDoc.revision, baseDoc.revision);

  // handoff reads v2 evidence cleanly
  const h = handoff(entry, 'state:actors', midFile);
  assert.deepEqual(h.evidence.sampling, { version: 2, frames: 6, steps: [2, 4, 6], shownStep: 6 });

  const emptyRules = writeRules('empty.json', {});
  const unpredicted = compareObservation(baseFile, midFile, emptyRules);
  assert.equal(unpredicted.ok, false);
  assert.deepEqual(unpredicted.firstMismatch, {
    step: 4,
    simTick: 4,
    path: '/steps/4/state/actors/A/x',
    before: 0,
    after: 3,
  }, JSON.stringify(unpredicted));

  // 3. Predicting A at step 4 passes while protecting B and vars.gold
  const predA = writeRules('pred-A.json', { '/steps/4/state/actors/A/x': [0, 3] });
  const predOk = compareObservation(baseFile, midFile, predA);
  assert.equal(predOk.ok, true, JSON.stringify(predOk));
  assert.deepEqual(predOk.checked, ['/steps/4/state/actors/A/x']);

  // 4. Missing prediction path fails
  const badPred = writeRules('pred-missing.json', {
    '/steps/4/state/actors/A/x': [0, 3],
    '/steps/4/state/actors/Z/x': [0, 1],
  });
  const missRes = compareObservation(baseFile, midFile, badPred);
  assert.equal(missRes.ok, false);
  assert.ok(missRes.failures.some(f => f.path === '/steps/4/state/actors/Z/x' && f.reason === 'prediction path not observed'));

  // 5. Accidental mutation of protected object B fails at step 4
  writeEntry('bad-B');
  const badBFile = observe('bad-B.json');
  const badBRes = compareObservation(baseFile, badBFile, predA);
  assert.equal(badBRes.ok, false);
  assert.equal(badBRes.firstMismatch.step, 4);
  assert.equal(badBRes.firstMismatch.path, '/steps/4/state/actors/B/x');

  // 6. Accidental mutation of protected save variable fails
  writeEntry('bad-save');
  const badSaveFile = observe('bad-save.json');
  const badSaveRes = compareObservation(baseFile, badSaveFile, predA);
  assert.equal(badSaveRes.ok, false);
  assert.equal(badSaveRes.firstMismatch.step, 4);
  assert.equal(badSaveRes.firstMismatch.path, '/steps/4/state/vars/gold');

  // 7. Incompatible conditions refused: different press, different quality, different initial save
  writeEntry('base');
  const pressFile = observe('press.json', ['--press', 'KeyH:1-5']);
  assert.throws(() => compareObservation(baseFile, pressFile, emptyRules), /Incompatible.*conditions/i);

  const pressDoc = JSON.parse(readFileSync(pressFile, 'utf8'));
  // Long hold across sample points 2 and 4, released by 6 (0-based frames 1..5 -> steps 2..6 hold)
  assert.equal(pressDoc.samples[0].record.state.actors.holding, true, 'KeyH must be held at step 2');
  assert.equal(pressDoc.samples[1].record.state.actors.holding, true, 'KeyH must stay held at step 4');
  assert.ok(pressDoc.samples[2].record.state.actors.holdCount >= 4, 'holdCount should accumulate across steps');

  const medFile = observe('med.json', ['--quality', 'medium']);
  assert.throws(() => compareObservation(baseFile, medFile, emptyRules), /Incompatible.*conditions/i);

  const customSaveDir = join(dir, 'nonempty-save');
  mkdirSync(customSaveDir, { recursive: true });
  writeFileSync(join(customSaveDir, 'slot1.json'), '{"gold":999}\n');
  const saveDiffFile = observe('save-diff.json', ['--save-dir', customSaveDir]);
  assert.throws(() => compareObservation(baseFile, saveDiffFile, emptyRules), /Incompatible.*conditions/i);

  // 8. Frozen simTick across steps stays valid and self-consistent
  writeEntry('frozen');
  const frozenA = observe('frozen-a.json');
  const frozenB = observe('frozen-b.json');
  const frozenDoc = JSON.parse(readFileSync(frozenA, 'utf8'));
  assert.deepEqual(frozenDoc.samples.map(s => s.record.meta.simTick), [2, 2, 2], 'simTick must stay frozen at 2 across steps 2,4,6');
  const frozenCmp = compareObservation(frozenA, frozenB, emptyRules);
  assert.equal(frozenCmp.ok, true, JSON.stringify(frozenCmp));

  // 9. Revert edit -> matches original baseline identically
  writeEntry('base');
  const revertedFile = observe('reverted.json');
  const revCmp = compareObservation(baseFile, revertedFile, emptyRules);
  assert.equal(revCmp.ok, true, JSON.stringify(revCmp));
  assert.equal(revCmp.failureCount, 0);

  console.log('PASS observation-live-steps-check: live v2 2,4,6 capture, mid-step hit, protected B/save guards, incompatibility refusal, long hold, frozen clock, and revert all passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
