// Type declarations for internal subpath 'threedog/internal/kits-open-world' (re-exported by '@threedog/kits/open-world').
import type { ModuleDef } from './core.js';
import type {
  TerrainOptions,
  TerrainConfig,
  TerrainGen,
  Terrain,
  TerrainDraw,
  Vegetation,
  VegetationModuleOptions,
  VegetationDraw,
  Sky,
  SkyOptions,
  Calendar,
  CalendarOptions,
  Weather,
  WeatherOptions,
  WeatherPreset,
  WeatherName,
  Water,
  WaterOptions,
  FlattenZone,
} from './world.js';
import type { CameraRigFactory } from './physics.js';
import type { Ambience, AmbienceOptions, Settings, SettingsGraphicsOmitRow, SettingsOptions, SettingsTools, DebugPanel } from './gameplay.js';
import type { colliders, rigid } from '../index.js';
import type { characters } from './kits-rpg-internal.js';
import type { sky } from './generated/modules/sky/skyModule.js';
import type { calendar } from './generated/modules/calendar/index.js';
import type { weather } from './generated/modules/weather/index.js';
import type { water } from './generated/modules/water/Water.js';
import type { world } from './generated/modules/world/index.js';
import type { ambience } from './generated/modules/ambience/Ambience.js';
import type { debug } from './generated/modules/debug/DebugPanel.js';

export type {
  Calendar,
  CalendarOptions,
  Terrain,
  TerrainOptions,
  TerrainConfig,
  TerrainGen,
  TerrainDraw,
  Vegetation,
  VegetationModuleOptions,
  VegetationDraw,
  Sky,
  SkyOptions,
  Weather,
  WeatherOptions,
  WeatherPreset,
  WeatherName,
  Water,
  WaterOptions,
} from './world.js';
export type { Ambience, AmbienceOptions, Settings, SettingsGraphicsOmitRow, SettingsOptions, SettingsTools, DebugPanel } from './gameplay.js';

/** One openWorld part: false leaves the module out, true / omitted uses defaults, an object is that module's own options */
type Part<F extends (...a: any) => any> = boolean | NonNullable<Parameters<F>[0]>;
/**
 * openWorld() options: shorthands (seed... go to terrain, time / dayLength to calendar, weather / autoWeather to weather) and one entry per part.
 * Gameplay modules (dialogue, inventory, quests, photo mode...) are not in the preset; engine.use them yourself
 */
export interface OpenWorldOptions {
  /** Terrain random seed */
  seed?: number;
  /** View distance (meters) */
  viewDistance?: number;
  /** Vegetation density multiplier */
  density?: number;
  /** Flatten a plot (for a house) */
  flatten?: FlattenZone[];
  /** Start time 0-1 */
  time?: number;
  /** Calendar seconds per day (default 360) */
  dayLength?: number;
  /** Starting weather name, false (no weather module) or weather() options */
  weather?: WeatherName | (string & {}) | Part<typeof weather>;
  /** Automatic weather changes */
  autoWeather?: boolean;
  /** Required, no default: 'follow' / 'firstPerson' / 'topDown' / 'fixed', a rig factory with options (e.g. followRig(presets.camera.overShoulder)), or false */
  camera: 'follow' | 'firstPerson' | 'topDown' | 'fixed' | CameraRigFactory | false;
  world?: Part<typeof world>;
  terrain?: Part<typeof terrain>;
  vegetation?: Part<typeof vegetation>;
  calendar?: Part<typeof calendar>;
  sky?: Part<typeof sky>;
  water?: Part<typeof water>;
  colliders?: Part<typeof colliders>;
  rigid?: Part<typeof rigid>;
  characters?: Part<typeof characters>;
  ambience?: Part<typeof ambience>;
  settings?: Part<typeof settings>;
  /** Default: installed in dev builds only; true also in release builds */
  debug?: Part<typeof debug>;
}
/**
 * Optional open-world preset bundle (not required — non-open-world or custom games can skip it and call `engine.use(...)` only for the modules they need): world, terrain, vegetation, calendar, sky, weather, water, colliders, physics, camera, characters, ambience, settings, debug (dev only).
 * camera is required (the bundle picks no camera feel). Every part takes false or its own options: openWorld({ seed: 7, camera: 'follow', rigid: false }). Add gameplay modules yourself
 */
export function openWorld(opts: OpenWorldOptions): ModuleDef[];

/** Procedural terrain -> engine.terrain, and engine.gfx.terrain for its drawing */
export function terrain(opts?: TerrainOptions): [ModuleDef<Terrain>, ModuleDef<TerrainDraw>];
/** Pure terrain computation (no engine needed), for previewing heights before start: createTerrain({ seed, ...terrainPreset() }).surface(x, z) */
export function createTerrain(cfg?: Partial<TerrainConfig>): TerrainGen;
/** Vegetation -> engine.vegetation: on terrain chunks when terrain() is installed first (no options), else on its own chunks over any ground (a level, setGround) */
export function vegetation(opts?: VegetationModuleOptions): [ModuleDef<Vegetation>, ModuleDef<VegetationDraw>];
// Migrated: sky() is generated from the JSDoc in modules/sky/skyModule.js
export { sky } from './generated/modules/sky/skyModule.js';
// calendar() is generated from the JSDoc in modules/calendar/index.js
export { calendar } from './generated/modules/calendar/index.js';
// Migrated: weather() is generated from the JSDoc in modules/weather/index.js
export { weather } from './generated/modules/weather/index.js';
// Migrated: water() is generated from the JSDoc in modules/water/Water.js
export { water } from './generated/modules/water/Water.js';
// fog() is generated from the JSDoc in modules/fog/index.js
export { fog } from './generated/modules/fog/index.js';
// Migrated: ambience() is generated from the JSDoc in modules/ambience/Ambience.js
export { ambience } from './generated/modules/ambience/Ambience.js';
/** Settings menu -> engine.settings */
export function settings(opts?: SettingsOptions): ModuleDef<Settings>;
// Migrated: debug() is generated from the JSDoc in modules/debug/DebugPanel.js
export { debug } from './generated/modules/debug/DebugPanel.js';
