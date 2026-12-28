// Native platform classification and prerequisite filtering for the 38 R40 bypass hint kinds (§2.7).
// Reuses R40-bypass-hints.mjs (activeKinds / scanText) and metadata.hints without copying any regexes.
import { metadata } from 'threedog/metadata';
import { activeKinds, scanText, KINDS } from '../rules/R40-bypass-hints.mjs';

import { NATIVE_HINT_PLATFORM, filterNativeHints } from './native-hint-platform.mjs';
export { NATIVE_HINT_PLATFORM, filterNativeHints };

/** Verify 1:1 coverage against live metadata.hints keys. */
export function auditNativeHintCoverage() {
  const metaKeys = Object.keys(metadata.hints).sort();
  const mappedKeys = Object.keys(NATIVE_HINT_PLATFORM).sort();
  const missing = metaKeys.filter(k => !Object.hasOwn(NATIVE_HINT_PLATFORM, k));
  const extra = mappedKeys.filter(k => !Object.hasOwn(metadata.hints, k));
  return { total: metaKeys.length, mapped: mappedKeys.length, missing, extra, ok: !missing.length && !extra.length };
}

/** Scan text via R40 and filter for Native platform and confirmed service/module prerequisites. */
export function scanNativeHints(text, { pkgHints, env, art = false, enabledServices = null, installedModules = null, mode = 'auto' } = {}) {
  const active = activeKinds(pkgHints, env);
  const raw = scanText(text, active, { art });
  return filterNativeHints(raw, { enabledServices, installedModules, mode });
}

export { KINDS, activeKinds, scanText };
