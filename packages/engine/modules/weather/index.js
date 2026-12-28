import { readParams } from '../../core/base/params.js';
import { WEATHER_PARAMS, weatherState } from './Weather.js';
import { DRAW_PARAMS, weatherDrawModule } from './weatherDraw.js';

const OPTIONS = { ...WEATHER_PARAMS, ...DRAW_PARAMS };
/** @import { ModuleDef } from '../../types/core' */
/** @import { WeatherOptions } from '../../types/world' */
/** @import { Weather } from './Weather.js' */

/**
 * Weather: two modules for one engine.use: the state (engine.weather, type 'world') and its picture (engine.gfx.weather, type 'picture'; sky optional).
 * Note: shared point `weather.enabled` toggles rain/snow particle rendering only (weather state, sky tint, and audio conditions stay active); unload `weatherDraw` then `weather` with `engine.unuse` to stop all weather effects.
 * @moduleFactory
 * @param {WeatherOptions} [opts]
 * @returns {[ModuleDef<Weather>, ModuleDef<import('./weatherDraw.js').WeatherDraw>]}
 * @example engine.use(sky(), weather({ types: presets.weather.temperate.types, start: 'clear' }))
 */
export function weather(opts = {}) {
  const state = {}, draw = {};
  for (const [key, value] of Object.entries(readParams('weather', OPTIONS, opts))) {
    if (Object.hasOwn(DRAW_PARAMS, key)) draw[key] = value;
    else if (Object.hasOwn(WEATHER_PARAMS, key)) state[key] = value;
  }
  return [weatherState(state), weatherDrawModule(draw)];
}

export const handRolled = 'none: a rain variable or particles alone do not imply weather transitions and saved simulation';
