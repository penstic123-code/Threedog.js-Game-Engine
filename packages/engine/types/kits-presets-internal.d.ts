// Type declarations for internal subpath 'threedog/internal/kits-presets' (re-exported by '@threedog/kits/presets').
import type { CalendarOptions, WeatherOptions } from './world.js';
import type { DecalKindOptions } from './gameplay.js';

/**
 * Opt-in gameplay presets: named option objects a game picks on purpose (the engine never applies one itself). Each only bundles options
 * the game could write; spread and override: weather({ ...presets.weather.temperate, autoPool: ['clear', 'rain'] })
 */
export const presets: {
  readonly weather: { readonly temperate: WeatherOptions & Required<Pick<WeatherOptions, 'types' | 'autoPool'>> };
  readonly calendar: { readonly fourSeasons: CalendarOptions; readonly cycle: CalendarOptions; readonly fixedTime: CalendarOptions };
  readonly player: { readonly [K in 'thirdPerson' | 'lockOn' | 'aim' | 'sideScroller']: Pick<import('./gameplay.js').PlayerBodyOptions, 'faceMode'> };
  readonly drive: { readonly sideScroller: import('./gameplay.js').PlayerDrive };
  readonly interactions: { readonly [K in 'nearest' | 'facing' | 'aim']: import('./gameplay.js').InteractionsOptions };
  /** Key maps for the actions modules declare (no module option takes keys): engine.input.bind(map) or createEngine({ bindings: { ...map } }) */
  readonly bindings: { readonly [K in 'walk' | 'interact' | 'inventory' | 'quests' | 'photo' | 'gridRotate' | 'brake' | 'dialogNumbers' | 'rtsRotate' | 'cutsceneSkip' | 'debug']: Readonly<Record<string, readonly string[]>> };
  readonly camera: { readonly follow: import('./physics.js').FollowRigOptions; readonly overShoulder: import('./physics.js').FollowRigOptions; readonly thirdPersonAction: import('./physics.js').FollowRigOptions };
  readonly decals: { readonly marks: DecalKindOptions; readonly footprints: DecalKindOptions; readonly indicator: DecalKindOptions };
  readonly animation: { readonly upperBody: import('./physics.js').MaskLayerOptions; readonly eightWay: import('./physics.js').AnimatorState };
};
