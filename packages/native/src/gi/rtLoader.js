// On-demand loader for optional heavy per-pixel RT passes (@threedog/native-rt).
// Kept out of default raster/DDGI static imports so starter packs ship zero heavy RT JS.
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasGiPass, hasRtFeature } from './registry.js';
import { codedError } from '../../../engine/core/base/errorHints.js';

const requireFromHere = createRequire(import.meta.url);
const here = dirname(fileURLToPath(import.meta.url));

/**
 * Ensure optional heavy per-pixel RT passes ('rtgi', 'restir', 'regir', 'rrGuides') are registered.
 * Loads @threedog/native-rt on demand; throws codedError('native-rt-unavailable') if disabled or absent.
 * @param {string} [reason]
 * @param {{ replace?: boolean }} [opts]
 */
export function ensureNativeRt(reason = 'rt', opts = {}) {
  if (process.env.THREEDOG_NATIVE_RT_DISABLE === '1') {
    throw codedError(
      'native-rt-unavailable',
      `Optional heavy RT package '@threedog/native-rt' is disabled (THREEDOG_NATIVE_RT_DISABLE=1) while enabling '${reason}'`,
    );
  }
  if (!opts.replace && hasGiPass('rtgi') && hasGiPass('restir') && hasRtFeature('regir') && hasRtFeature('rrGuides')) {
    return true;
  }
  let mod = null;
  let lastErr = null;
  // Prefer workspace sibling packages/native-rt when present so Node loads a single package instance.
  const sibling = join(here, '..', '..', '..', 'native-rt', 'index.js');
  const candidates = existsSync(sibling) ? [sibling, '@threedog/native-rt'] : ['@threedog/native-rt'];
  for (const spec of candidates) {
    try {
      mod = requireFromHere(spec);
      break;
    } catch (err) {
      lastErr = err;
    }
  }
  if (!mod || typeof mod.registerNativeRtPasses !== 'function') {
    const detail = lastErr ? `: ${lastErr.message}` : '';
    throw codedError(
      'native-rt-unavailable',
      `Optional heavy RT package '@threedog/native-rt' is not installed or unavailable for '${reason}'${detail}`,
    );
  }
  mod.registerNativeRtPasses(opts);
  return true;
}
