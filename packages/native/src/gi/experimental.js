// Offline and experimental passes have no runtime dependency from the managed renderer.
import { registerSpecs } from './registry.js';
import { createPathTracer } from '../pathtrace.js';
import { createRadianceCache } from '../radianceCache.js';
import { writeSpikeRoom } from '../lightmapSpike.js';

const EXPERIMENTAL_SPECS = [
  [
    'pathtrace',
    {
      stage: 'offline',
      experimental: true,
      requiresRayHardware: true,
      description: 'Progressive reference RayQuery path tracer',
      create: (opts = {}) => createPathTracer(opts.renderer, opts.scene, opts.camera, opts),
    },
  ],
  [
    'radianceCache',
    {
      stage: 'cache',
      experimental: true,
      requiresRayHardware: true,
      description: 'Standalone surface-hashed radiance cache',
      create: (opts = {}) => createRadianceCache(opts),
    },
  ],
  [
    'lightmapSpike',
    {
      stage: 'bake',
      experimental: true,
      requiresRayHardware: false,
      description: 'Lightmap Cycles comparison spike exporter',
      create: (opts = {}) => ({
        writeSpikeRoom: (dir, page) => writeSpikeRoom(dir, page),
        ...(opts?.dir && opts?.page ? { dir: (writeSpikeRoom(opts.dir, opts.page), opts.dir) } : {}),
      }),
    },
  ],
];

/**
 * Explicitly opt in and register experimental GI passes ('pathtrace', 'radianceCache', 'lightmapSpike').
 * Idempotent unless `{ replace: true }` is passed.
 * @param {{ replace?: boolean }} [opts]
 */
export const registerExperimentalGiPasses = (opts = {}) => registerSpecs(EXPERIMENTAL_SPECS, opts);

