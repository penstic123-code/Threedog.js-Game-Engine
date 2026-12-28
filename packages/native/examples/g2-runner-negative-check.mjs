// M0 G2 batch runner negative & contract checks (zero GPU).
// Verifies the runner rejects all 6 false-green failure modes required by ADR-004 / review §2.2:
// 1. missing --live flag
// 2. adapter mismatch / unexpected software adapter
// 3. child process crash (non-zero exit / uncaught error)
// 4. error logged while exiting 0
// 5. missing numeric counts (no silent `?? 0` fallback)
// 6. zero cases / zero assertions executed
// Plus: missing native GPU receipt marked UNVERIFIED (not PASS), and clean valid run marked PASS.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildGateEnv, runGateCase } from '../tools/g2-batch-runner.mjs';

const dir = mkdtempSync(join(tmpdir(), 'td-g2-runner-neg-'));
const writeFixture = (name, code) => {
  const file = join(dir, name);
  writeFileSync(file, code, 'utf8');
  return file;
};

try {
  // Verify buildGateEnv removes debug vars in perf mode rather than setting "0"
  const perfEnv = buildGateEnv({ THREEDOG_NATIVE_DEBUG: '1', THREEDOG_NATIVE_GBV: '1', THREEDOG_NATIVE_ALIAS: 'off', KEEP: 'yes' }, { perf: true });
  assert.equal('THREEDOG_NATIVE_DEBUG' in perfEnv, false);
  assert.equal('THREEDOG_NATIVE_GBV' in perfEnv, false);
  assert.equal('THREEDOG_NATIVE_ALIAS' in perfEnv, false);
  assert.equal(perfEnv.KEEP, 'yes');

  const addonPath = writeFixture('test.node', 'fixture');
  const okScript = writeFixture('ok.mjs', `
    console.log('G2_RECEIPT ' + JSON.stringify({
      adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
      observed: { debugInterfaceAcquired: true, debugLayer: true, gbv: true, enabledBeforeDeviceCreate: true, infoQueue: true, deviceLost: false },
      counts: { corruption: 0, error: 0 },
      addonPath: ${JSON.stringify(addonPath)}, requested: { aliasOff: false },
      liveHandles: 0,
      unreleasedAtShutdown: { captured: true, total: 0 },
      reached: 3, assertions: 9, skips: 0, errors: [], outstanding: 0, aliasViolations: 0
    }));
  `);

  // 1. Missing --live flag
  {
    const r = runGateCase({
      caseId: 'neg-missing-live',
      script: okScript,
      args: ['--raster-only'],
      requireFlags: ['--live'],
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.ok(r.reasons.some(x => x.includes('missing required flag: --live')), JSON.stringify(r.reasons));
  }

  // 2. Adapter mismatch & forbidden software adapter
  {
    const warpScript = writeFixture('warp.mjs', `
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'Microsoft Basic Render Driver',
        observed: { debugLayer: true, gbv: true, infoQueue: true },
        reached: 2, assertions: 4, skips: 0, errors: [], outstanding: 0, aliasViolations: 0
      }));
    `);
    const r1 = runGateCase({
      caseId: 'neg-adapter-mismatch',
      script: warpScript,
      args: ['--live'],
      requireFlags: ['--live'],
      expectedAdapter: /RTX/i,
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r1.status, 'FAIL', JSON.stringify(r1));
    assert.ok(r1.reasons.some(x => x.includes('adapter mismatch')), JSON.stringify(r1.reasons));

    const r2 = runGateCase({
      caseId: 'neg-software-adapter',
      script: warpScript,
      args: ['--live'],
      requireFlags: ['--live'],
      forbidSoftwareAdapter: true,
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r2.status, 'FAIL', JSON.stringify(r2));
    assert.ok(r2.reasons.some(x => x.includes('software/missing adapter')), JSON.stringify(r2.reasons));
  }

  // 3. Child process crash
  {
    const crashScript = writeFixture('crash.mjs', `
      console.error('fatal native abort');
      process.exit(139);
    `);
    const r = runGateCase({
      caseId: 'neg-crash',
      script: crashScript,
      args: ['--live'],
      requireFlags: ['--live'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.equal(r.exitCode, 139);
    assert.ok(r.reasons.some(x => x.includes('non-zero exit code: 139')), JSON.stringify(r.reasons));
  }

  // 4. Error logged while exiting with code 0
  {
    const silentErrScript = writeFixture('log-err-exit0.mjs', `
      console.error('[d3d12] D3D12 ERROR: ID3D12CommandList::DrawIndexedInstanced: resource state mismatch');
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
        observed: { debugLayer: true, gbv: true, infoQueue: true },
        reached: 1, assertions: 2, skips: 0, errors: [], outstanding: 0, aliasViolations: 0
      }));
      process.exit(0);
    `);
    const r = runGateCase({
      caseId: 'neg-log-error-exit0',
      script: silentErrScript,
      args: ['--live'],
      requireFlags: ['--live'],
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.equal(r.exitCode, 0);
    assert.ok(r.reasons.some(x => x.includes('log errors detected despite exitCode=0')), JSON.stringify(r.reasons));
  }

  // 5. Missing numeric counts (must NOT silently default aliasViolations to 0)
  {
    const missingCountScript = writeFixture('missing-count.mjs', `
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
        observed: { debugLayer: true, gbv: true, infoQueue: true },
        reached: 2, assertions: 5, skips: 0, errors: [], outstanding: 0
      }));
    `);
    const r = runGateCase({
      caseId: 'neg-missing-count',
      script: missingCountScript,
      args: ['--live'],
      requireFlags: ['--live'],
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.ok(r.reasons.some(x => x.includes('missing numeric count: aliasViolations')), JSON.stringify(r.reasons));
  }

  // 6. Zero cases / zero assertions executed while exiting 0
  {
    const zeroCasesScript = writeFixture('zero-cases.mjs', `
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
        observed: { debugLayer: true, gbv: true, infoQueue: true },
        reached: 0, assertions: 0, skips: 4, errors: [], outstanding: 0, aliasViolations: 0
      }));
    `);
    const r = runGateCase({
      caseId: 'neg-zero-cases',
      script: zeroCasesScript,
      args: ['--live'],
      requireFlags: ['--live'],
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.ok(r.reasons.some(x => x.includes('reached=0')), JSON.stringify(r.reasons));
    assert.ok(r.reasons.some(x => x.includes('assertions=0')), JSON.stringify(r.reasons));
  }

  // 7. Missing native GPU validation receipt marks UNVERIFIED (not PASS)
  {
    const noReceiptScript = writeFixture('no-gpu-receipt.mjs', `
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
        reached: 2, assertions: 4, skips: 0, errors: [], outstanding: 0, aliasViolations: 0
      }));
    `);
    const r = runGateCase({
      caseId: 'unverified-missing-gpu-receipt',
      script: noReceiptScript,
      args: ['--live'],
      requireFlags: ['--live'],
      mode: { debug: true, gbv: true },
      requireGpuReceipt: true,
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'UNVERIFIED', JSON.stringify(r));
  }

  // 8. Positive control with explicit counts, matching adapter, clean logs, and GPU receipt -> PASS
  {
    const r = runGateCase({
      caseId: 'pos-valid-receipt', addonPath,
      script: okScript,
      args: ['--live'],
      requireFlags: ['--live'],
      mode: { debug: true, gbv: true },
      forbidSoftwareAdapter: true,
      requireGpuReceipt: true,
      requiredNumericCounts: ['assertions', 'aliasViolations'],
    });
    assert.equal(r.status, 'PASS', JSON.stringify(r));
    assert.equal(r.reached, 3);
    assert.equal(r.assertions, 9);
    const strict = { caseId: 'alias-proof', script: okScript, addonPath, requireGpuReceipt: true };
    assert.equal(runGateCase({ ...strict, mode: { aliasOff: true } }).status, 'FAIL');
    assert.equal(runGateCase({ ...strict, mode: { debug: 'clobber' } }).status, 'UNVERIFIED');
    assert.equal(r.outstanding, 0);
    assert.ok(r.buildId);
  }

  // 9. Negative check: leaked handles in unreleasedAtShutdown or non-zero counts.error must be rejected
  {
    const leakReceiptScript = writeFixture('leaked-shutdown.mjs', `
      console.log('G2_RECEIPT ' + JSON.stringify({
        adapter: 'NVIDIA GeForce RTX 5060 Laptop GPU',
        observed: { debugInterfaceAcquired: true, debugLayer: true, gbv: true, enabledBeforeDeviceCreate: true, infoQueue: true, deviceLost: false },
        counts: { corruption: 0, error: 0 },
        liveHandles: 0,
        unreleasedAtShutdown: { captured: true, total: 2 },
        reached: 1, assertions: 2, skips: 0, errors: [], outstanding: 0, aliasViolations: 0
      }));
    `);
    const r = runGateCase({
      caseId: 'neg-unreleased-at-shutdown',
      script: leakReceiptScript,
      args: ['--live'],
      requireFlags: ['--live'],
      mode: { debug: true, gbv: true },
      forbidSoftwareAdapter: true,
      requireGpuReceipt: true,
      requiredNumericCounts: ['assertions'],
    });
    assert.equal(r.status, 'FAIL', JSON.stringify(r));
    assert.ok(r.reasons.some(x => x.includes('unreleasedAtShutdown')), JSON.stringify(r.reasons));
  }

  console.log('PASS g2-runner-negative-check: all 7 false-green negative cases rejected, missing GPU receipt marked UNVERIFIED, valid control passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
