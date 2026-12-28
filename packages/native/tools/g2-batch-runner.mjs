// M0/M1 G2 batch runner & strict verdict evaluator.
// Never treats exit code 0 alone as PASS: verifies required flags, adapter identity,
// log error cleanliness, non-zero executed cases/assertions, explicit numeric counts
// (no silent `?? 0` masking), and (when enabled) native D3D12 Debug/GBV/InfoQueue receipts.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const nativeRoot = resolve(import.meta.dirname, '..');
const defaultAddonPath = resolve(nativeRoot, 'build/threedog_native.node');

const LOG_ERROR_PATTERNS = [
  /\[d3d12\]\s.*(?:ERROR|CORRUPTION|DEVICE_REMOVED|DEVICE_HUNG)/i,
  /\[nvrhi\]\s.*(?:ERROR|FAILED|INVALID)/i,
  /\bUnhandledPromiseRejection\b/i,
  /\bERR_UNHANDLED_REJECTION\b/i,
  /\bAssertionError\b/,
  /^\[FAIL\]\s/m,
  /^FAIL\s/m,
  /\bdevice-removed\b/i,
];

function computeBuildId(addonPath) {
  if (!addonPath || !existsSync(addonPath)) return null;
  const st = statSync(addonPath);
  const h = createHash('sha256').update(readFileSync(addonPath)).digest('hex').slice(0, 12);
  return `${h}@${Math.round(st.mtimeMs)}`;
}

/**
 * Parse the last JSON line prefixed by `marker` (e.g. `G2_RECEIPT ` or `DX_CONTRACT_REPORT `).
 * Returns null if absent or malformed.
 */
export function parseMarkedJson(text, marker) {
  let found = null;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith(marker)) continue;
    try {
      found = JSON.parse(line.slice(marker.length).trim());
    } catch {
      return { __parseError: true, raw: line };
    }
  }
  return found;
}

/**
 * Build isolated child env for a G2 run mode.
 * Perf mode explicitly deletes debug env vars instead of setting "0".
 */
export function buildGateEnv(baseEnv, mode = {}) {
  const env = { ...baseEnv };
  if (mode.perf) {
    delete env.THREEDOG_NATIVE_DEBUG;
    delete env.THREEDOG_NATIVE_GBV;
    delete env.THREEDOG_NATIVE_DRED;
    delete env.THREEDOG_NATIVE_ALIAS;
    return env;
  }
  if (mode.debug === 'clobber') env.THREEDOG_NATIVE_DEBUG = '1,clobber';
  else if (mode.debug === true) env.THREEDOG_NATIVE_DEBUG = '1';
  else if (mode.debug === false) delete env.THREEDOG_NATIVE_DEBUG;

  if (mode.gbv === true) env.THREEDOG_NATIVE_GBV = '1';
  else if (mode.gbv === false) delete env.THREEDOG_NATIVE_GBV;

  if (mode.aliasOff === true) env.THREEDOG_NATIVE_ALIAS = 'off';
  else if (mode.aliasOff === false) delete env.THREEDOG_NATIVE_ALIAS;

  if (mode.extraEnv) Object.assign(env, mode.extraEnv);
  return env;
}

/**
 * Execute one isolated gate case and return a structured verifiable record:
 * { buildId, addonPath, adapter, requested, observed, caseId, reached, assertions, skips, errors, outstanding, exitCode, status, reasons }
 */
export function runGateCase(spec) {
  const {
    caseId,
    script,
    args = [],
    cwd = resolve(nativeRoot, '../..'),
    addonPath = defaultAddonPath,
    mode = {},
    timeoutMs = 120000,
    requireFlags = [],
    expectedAdapter = null,
    forbidSoftwareAdapter = false,
    requiredNumericCounts = ['assertions'],
    requireGpuReceipt = false,
    receiptMarker = 'G2_RECEIPT ',
    minReached = 1,
    minAssertions = 1,
    extraErrorPatterns = [],
  } = spec;

  const requested = {
    flags: [...args],
    requireFlags: [...requireFlags],
    debug: !!mode.debug,
    clobber: mode.debug === 'clobber',
    gbv: !!mode.gbv,
    aliasOff: !!mode.aliasOff,
    perf: !!mode.perf,
    requireGpuReceipt: !!requireGpuReceipt,
  };

  const env = buildGateEnv(process.env, mode);
  const child = spawnSync(process.execPath, [script, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
  });

  const combined = `${child.stdout || ''}\n${child.stderr || ''}`;
  const exitCode = child.status;
  const signal = child.signal ?? null;
  const parsed = parseMarkedJson(combined, receiptMarker);

  const reasons = [];
  let unverified = false;

  // 1. Required invocation flags (e.g. --live)
  for (const flag of requireFlags) {
    if (!args.includes(flag)) {
      reasons.push(`missing required flag: ${flag}`);
    }
  }

  // 2. Child crash / signal / non-zero exit / spawn error
  if (child.error) reasons.push(`spawn error: ${child.error.message}`);
  if (signal) reasons.push(`terminated by signal: ${signal}`);
  if (exitCode !== 0) reasons.push(`non-zero exit code: ${exitCode}`);

  // 3. Log error check even when exit code is 0
  const allPatterns = [...LOG_ERROR_PATTERNS, ...extraErrorPatterns];
  const logErrors = [];
  for (const pat of allPatterns) {
    const m = combined.match(pat);
    if (m) logErrors.push(m[0].slice(0, 180));
  }
  if (logErrors.length) reasons.push(`log errors detected despite exitCode=${exitCode}: ${logErrors.join(' | ')}`);

  // 4. Structured payload / receipt inspection
  if (parsed?.__parseError) {
    reasons.push(`malformed ${receiptMarker.trim()} JSON line`);
  }

  const adapter = parsed && !parsed.__parseError ? (parsed.adapter ?? null) : null;
  const observed = parsed && !parsed.__parseError ? (parsed.observed ?? null) : null;
  const reached = parsed && !parsed.__parseError && typeof parsed.reached === 'number' ? parsed.reached : null;
  const assertions = parsed && !parsed.__parseError && typeof parsed.assertions === 'number' ? parsed.assertions : null;
  const skips = parsed && !parsed.__parseError && typeof parsed.skips === 'number' ? parsed.skips : null;
  const outstanding = parsed && !parsed.__parseError && typeof parsed.outstanding === 'number' ? parsed.outstanding : null;
  const reportedErrors = parsed && !parsed.__parseError && Array.isArray(parsed.errors) ? parsed.errors : null;

  // 5. Missing explicit numeric counts (forbid silent `?? 0` fallback)
  if (!parsed || parsed.__parseError) {
    if (requiredNumericCounts.length > 0 || expectedAdapter || forbidSoftwareAdapter || minReached > 0) {
      reasons.push(`missing structured report (${receiptMarker.trim()})`);
    }
  } else {
    for (const key of requiredNumericCounts) {
      const val = parsed[key];
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        reasons.push(`missing numeric count: ${key}`);
      }
    }
    if (typeof parsed.aliasViolations === 'number' && parsed.aliasViolations > 0) {
      reasons.push(`aliasViolations=${parsed.aliasViolations}`);
    }
    if (reportedErrors && reportedErrors.length > 0) {
      reasons.push(`reported errors (${reportedErrors.length}): ${reportedErrors.slice(0, 3).join('; ')}`);
    }
    if (typeof outstanding === 'number' && outstanding > 0) {
      reasons.push(`outstanding handles/requests=${outstanding}`);
    }
  }

  // 6. Zero cases / zero assertions check
  if (minReached > 0 && (reached === null || reached < minReached)) {
    reasons.push(`reached=${reached} < minReached=${minReached}`);
  }
  if (minAssertions > 0 && (assertions === null || assertions < minAssertions)) {
    reasons.push(`assertions=${assertions} < minAssertions=${minAssertions}`);
  }

  // 7. Adapter match check
  if (expectedAdapter) {
    const match = typeof expectedAdapter === 'string'
      ? adapter === expectedAdapter
      : expectedAdapter instanceof RegExp && typeof adapter === 'string' && expectedAdapter.test(adapter);
    if (!match) reasons.push(`adapter mismatch: expected ${expectedAdapter}, got ${JSON.stringify(adapter)}`);
  }
  if (forbidSoftwareAdapter) {
    if (!adapter || /microsoft basic render|warp|software/i.test(String(adapter))) {
      reasons.push(`software/missing adapter rejected: ${JSON.stringify(adapter)}`);
    }
  }

  // 8. Native GPU validation receipt verification (M0 marks UNVERIFIED when absent; M1 populates)
  if (requireGpuReceipt) {
    const missing = [], conflicts = [];
    function expect(field, value, expected) {
      if (value == null) missing.push(field);
      else if (value !== expected) conflicts.push(`${field}=${JSON.stringify(value)} (expected ${JSON.stringify(expected)})`);
    }
    if (requested.debug) for (const key of ['debugInterfaceAcquired', 'debugLayer', 'infoQueue']) expect(key, observed?.[key], true);
    if (requested.gbv) expect('gbv', observed?.gbv, true);
    if (requested.debug || requested.gbv) expect('enabledBeforeDeviceCreate', observed?.enabledBeforeDeviceCreate, true);
    if (requested.clobber) expect('requested.clobber', parsed?.requested?.clobber, true);
    if (mode.aliasOff !== undefined) expect('requested.aliasOff', parsed?.requested?.aliasOff, requested.aliasOff);
    expect('deviceLost', observed?.deviceLost, false);
    expect('counts.corruption', parsed?.counts?.corruption, 0);
    expect('counts.error', parsed?.counts?.error, 0);
    expect('liveHandles', parsed?.liveHandles, 0);
    expect('unreleasedAtShutdown.captured', parsed?.unreleasedAtShutdown?.captured, true);
    expect('unreleasedAtShutdown.total', parsed?.unreleasedAtShutdown?.total, 0);
    const normPath = p => p && (process.platform === 'win32' ? p.replace(/^\\\\\?\\/, '').replace(/\//g, '\\').toLowerCase() : p);
    expect('addonPath', typeof parsed?.addonPath === 'string' && parsed.addonPath ? normPath(parsed.addonPath) : null, normPath(addonPath));
    if (conflicts.length) reasons.push('GPU validation receipt mismatch: ' + conflicts.join(', '));
    if (missing.length) {
      unverified = true;
      reasons.push('missing native GPU validation receipt fields (unverified): ' + missing.join(', '));
    }
  }

  const status = reasons.length === 0 ? 'PASS' : (unverified && reasons.length === 1 ? 'UNVERIFIED' : 'FAIL');
  return {
    buildId: computeBuildId(addonPath),
    addonPath,
    adapter,
    requested,
    observed,
    caseId,
    reached: reached ?? 0,
    assertions: assertions ?? 0,
    skips: skips ?? 0,
    errors: [...logErrors, ...(reportedErrors ?? []), ...reasons],
    outstanding: outstanding ?? null,
    exitCode: exitCode ?? -1,
    signal,
    status,
    reasons,
  };
}

/** Run a sequence of gate specs serially and aggregate verdict. */
export function runGateBatch(specs) {
  const results = [];
  for (const spec of specs) results.push(runGateCase(spec));
  const passed = results.filter(r => r.status === 'PASS').length;
  const failed = results.filter(r => r.status === 'FAIL').length;
  const unverified = results.filter(r => r.status === 'UNVERIFIED').length;
  const status = failed > 0 ? 'FAIL' : (unverified > 0 ? 'UNVERIFIED' : (passed > 0 ? 'PASS' : 'FAIL'));
  return { status, total: results.length, passed, failed, unverified, results };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log('g2-batch-runner is a library module. Run packages/native/examples/g2-runner-negative-check.mjs to verify negative guards.');
}
