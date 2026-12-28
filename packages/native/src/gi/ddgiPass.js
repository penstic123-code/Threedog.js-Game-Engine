// Default lightweight Native probe GI pass ('ddgi'): zero heavy per-pixel RT dependencies.
import { registerSpecs } from './registry.js';
import { createDDGI } from '../wheels/ddgi.js';

const DDGI_SPECS = [
  [
    'ddgi',
    {
      stage: 'probe',
      experimental: false,
      requiresRayHardware: true,
      description: '3-cascade RayQuery clipmap DDGI probes',
      create: (opts = {}) => createDDGI(opts),
    },
  ],
];

/**
 * Register the default Native DDGI probe pass without pulling heavy per-pixel RT modules.
 * @param {{ replace?: boolean }} [opts]
 */
export const registerDdgiPass = (opts = {}) => registerSpecs(DDGI_SPECS, opts);

registerDdgiPass();
