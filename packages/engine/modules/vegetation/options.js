// Single-source conditional option contract for vegetation(): with terrain() mounted first,
// vegetation grows on terrain chunks and accepts density as a vegetation-only multiplier while
// rejecting standalone ground-chunk keys (chunkSize / viewDistance / area / seed).
import { codedError } from '../../core/base/errorHints.js';

export const vegetationGuard = {
  whenMounted: 'terrain',
  reject: ['chunkSize', 'viewDistance', 'area', 'seed'],
  redirect: {
    viewDistance: { module: 'terrain', key: 'viewDistance' },
  },
  code: 'vegetation-option',
};

/**
 * Throw the vegetation-option error when terrain() is mounted and standalone ground-chunk options were passed.
 * @param {Record<string, any> | null | undefined} opts
 * @param {boolean} hasTerrain
 */
export function assertVegetationOptions(opts, hasTerrain) {
  if (!hasTerrain || !opts || typeof opts !== 'object') return;
  const keys = Object.keys(opts);
  const rejected = keys.filter(k => vegetationGuard.reject.includes(k));
  if (!rejected.length) return;
  throw codedError(
    vegetationGuard.code,
    `vegetation({ ${rejected.join(', ')} }): with terrain() installed vegetation grows on the terrain chunks, so chunkSize / viewDistance / area / seed belong on terrain() (vegetation({ density }) is allowed as a vegetation density multiplier).`,
  );
}
