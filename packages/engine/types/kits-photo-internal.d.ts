// Type declarations for internal subpath 'threedog/internal/kits-photo' (re-exported by '@threedog/kits/photo').
import type { ModuleDef } from './core.js';
import type { Photo, PhotoOptions } from './gameplay.js';

export type { Photo, PhotoOptions } from './gameplay.js';

/** Photo mode -> engine.photo */
export function photo(opts?: PhotoOptions): ModuleDef<Photo>;
