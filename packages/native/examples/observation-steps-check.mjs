// Task 1A offline multi-step observation comparison test (zero GPU / no runtime mutation).
// Verifies:
// 1. v1 reading only step-6 snapshots misses an intermediate balance change [10,10,10] vs [10,9,10].
// 2. v2 catches firstMismatch at step 4 (10 -> 9), passes when predicted, then catches step 6 (10 -> 8).
// 3. Frozen simTick across steps is valid; simTick drift under identical fixed inputs reports first divergent step + both ticks (not swallowed by incompatible conditions).
// 4. Different source revisions are comparable; sample revision mismatch, non-increasing/duplicate/mismatched steps, mixed v1/v2, or mismatched fixed conditions throw clearly.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compareObservation } from '../bin/compareObservation.mjs';

const dir = mkdtempSync(join(tmpdir(), 'td-obs-steps-'));
const writeJson = (name, data) => {
  const file = join(dir, name);
  writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  return file;
};

function makeV1Record({ revision = 'rev-a', frame, simTick, balance, conditions = {} }) {
  return {
    version: 1,
    revision,
    meta: { frame, simTick },
    conditions: {
      frames: 6,
      press: 'KeyB:4',
      search: '',
      surface: false,
      quality: 'low',
      noRt: true,
      warp: false,
      noUpscale: true,
      shot: false,
      watch: ['vars'],
      width: 96,
      height: 64,
      point: null,
      randomSeed: '--random-seed=1',
      simTick,
      ...conditions,
    },
    state: { vars: { balance } },
    recent: { ops: [], trace: [], retained: {} },
  };
}

function makeV2({ revision = 'rev-a', frames = 6, steps = [2, 4, 6], balances, ticks = steps, condOverrides = {} }) {
  return {
    version: 2,
    revision,
    frames,
    steps,
    samples: steps.map((step, i) => ({
      step,
      record: makeV1Record({
        revision,
        frame: step,
        simTick: ticks[i],
        balance: balances[i],
        conditions: condOverrides[i] ?? {},
      }),
    })),
  };
}

try {
  const emptyRules = writeJson('empty-rules.json', {});

  // 1. Demonstrate v1 blind spot: step-6 snapshots are identical even though step 4 dipped 10 -> 9 -> 10
  const v1A = writeJson('v1-a.json', makeV1Record({ revision: 'rev-a', frame: 6, simTick: 6, balance: 10 }));
  const v1B = writeJson('v1-b.json', makeV1Record({ revision: 'rev-b', frame: 6, simTick: 6, balance: 10 }));
  const v1Report = compareObservation(v1A, v1B, emptyRules);
  assert.equal(v1Report.ok, true, 'v1 step-6 snapshots must look identical (confirming blind spot)');
  assert.equal(v1Report.failureCount, 0);

  // 2. v2 detects first mismatch at step 4: 10 -> 9 (different source revisions allowed)
  const v2A = writeJson('v2-a.json', makeV2({ revision: 'rev-a', balances: [10, 10, 10] }));
  const v2B = writeJson('v2-b.json', makeV2({ revision: 'rev-b', balances: [10, 9, 10] }));
  const r2 = compareObservation(v2A, v2B, emptyRules);
  assert.equal(r2.ok, false, JSON.stringify(r2));
  assert.equal(r2.failureCount, 1);
  assert.deepEqual(r2.revisions, ['rev-a', 'rev-b']);
  assert.deepEqual(r2.firstMismatch, {
    step: 4,
    simTick: 4,
    path: '/steps/4/state/vars/balance',
    before: 10,
    after: 9,
  }, JSON.stringify(r2));
  assert.equal(r2.failures[0].path, '/steps/4/state/vars/balance');
  assert.equal(r2.failures[0].before, 10);
  assert.equal(r2.failures[0].after, 9);

  // 3. Declaring the step-4 prediction passes
  const predStep4 = writeJson('pred-step4.json', { '/steps/4/state/vars/balance': [10, 9] });
  const rPredOk = compareObservation(v2A, v2B, predStep4);
  assert.equal(rPredOk.ok, true, JSON.stringify(rPredOk));
  assert.equal(rPredOk.failureCount, 0);
  assert.deepEqual(rPredOk.checked, ['/steps/4/state/vars/balance']);
  assert.equal(rPredOk.firstMismatch, null);

  // 4. Changing step-6 balance to 8 fails at step 6 with the same step-4 prediction
  const v2C = writeJson('v2-c.json', makeV2({ revision: 'rev-c', balances: [10, 9, 8] }));
  const rStep6 = compareObservation(v2A, v2C, predStep4);
  assert.equal(rStep6.ok, false, JSON.stringify(rStep6));
  assert.equal(rStep6.failureCount, 1);
  assert.deepEqual(rStep6.firstMismatch, {
    step: 6,
    simTick: 6,
    path: '/steps/6/state/vars/balance',
    before: 10,
    after: 8,
  }, JSON.stringify(rStep6));

  // 5. Unmatched prediction must fail (never silently pass)
  const unmatchedPred = writeJson('unmatched-pred.json', { '/steps/4/state/vars/missingKey': [0, 1] });
  const rUnmatched = compareObservation(v2A, v2A, unmatchedPred);
  assert.equal(rUnmatched.ok, false, JSON.stringify(rUnmatched));
  assert.equal(rUnmatched.failureCount, 1);
  assert.equal(rUnmatched.failures[0].reason, 'prediction path not observed');

  // 6. Frozen simTick across increasing steps is valid
  const v2FrozenA = writeJson('v2-frozen-a.json', makeV2({ revision: 'rev-f', balances: [10, 10, 10], ticks: [2, 2, 2] }));
  const v2FrozenB = writeJson('v2-frozen-b.json', makeV2({ revision: 'rev-f', balances: [10, 10, 10], ticks: [2, 2, 2] }));
  const rFrozen = compareObservation(v2FrozenA, v2FrozenB, emptyRules);
  assert.equal(rFrozen.ok, true, JSON.stringify(rFrozen));

  // 7. simTick drift under identical fixed inputs reports first divergent step + both ticks (must NOT throw Incompatible)
  const v2DriftA = writeJson('v2-drift-a.json', makeV2({ revision: 'rev-a', balances: [10, 10, 10], ticks: [2, 4, 6] }));
  const v2DriftB = writeJson('v2-drift-b.json', makeV2({ revision: 'rev-b', balances: [10, 10, 10], ticks: [2, 3, 5] }));
  const rDrift = compareObservation(v2DriftA, v2DriftB, emptyRules);
  assert.equal(rDrift.ok, false, JSON.stringify(rDrift));
  assert.deepEqual(rDrift.tickDrift, { step: 4, before: 4, after: 3 }, JSON.stringify(rDrift));
  assert.deepEqual(rDrift.firstMismatch, {
    step: 4,
    simTick: { before: 4, after: 3 },
    path: '/steps/4/simTick',
    before: 4,
    after: 3,
  }, JSON.stringify(rDrift));

  // 8. Incomparable / malformed inputs must throw with clear reason (not count as predicted mismatch)
  // 8a. Mixed versions v1 vs v2
  assert.throws(() => compareObservation(v1A, v2A, emptyRules), /Incompatible.*version/i);
  // 8b. Mismatched step lists
  const v2DiffSteps = writeJson('v2-diff-steps.json', makeV2({ frames: 6, steps: [1, 4, 6], balances: [10, 10, 10] }));
  assert.throws(() => compareObservation(v2A, v2DiffSteps, emptyRules), /Incompatible.*steps/i);
  // 8c. Non-increasing / duplicate steps
  const v2DupSteps = writeJson('v2-dup-steps.json', makeV2({ frames: 6, steps: [2, 2, 6], balances: [10, 10, 10] }));
  assert.throws(() => compareObservation(v2DupSteps, v2DupSteps, emptyRules), /strictly increasing|duplicate|Invalid/i);
  // 8d. Last step != frames
  const v2BadEnd = writeJson('v2-bad-end.json', makeV2({ frames: 8, steps: [2, 4, 6], balances: [10, 10, 10] }));
  assert.throws(() => compareObservation(v2BadEnd, v2BadEnd, emptyRules), /last step|frames|Invalid/i);
  // 8e. Sample revision mismatch with outer revision
  const badSampleRev = makeV2({ revision: 'rev-a', balances: [10, 10, 10] });
  badSampleRev.samples[1].record.revision = 'rev-other';
  const v2BadSampleRev = writeJson('v2-bad-sample-rev.json', badSampleRev);
  assert.throws(() => compareObservation(v2BadSampleRev, v2A, emptyRules), /revision/i);
  // 8f. Fixed environment/input mismatch (e.g. different press or quality)
  const v2DiffEnv = writeJson('v2-diff-env.json', makeV2({
    revision: 'rev-b',
    balances: [10, 10, 10],
    condOverrides: { 0: { press: 'KeyX:1' }, 1: { press: 'KeyX:1' }, 2: { press: 'KeyX:1' } },
  }));
  assert.throws(() => compareObservation(v2A, v2DiffEnv, emptyRules), /Incompatible.*conditions/i);

  console.log('PASS observation-steps-check: v1 blind spot confirmed, v2 multi-step diff/prediction/tick-drift/incompatibility guards all passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
