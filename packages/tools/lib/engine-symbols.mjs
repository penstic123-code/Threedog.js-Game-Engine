// Shared by the migration tool, library and capability cards. Lookup needs only the export map.
const KIT_SYMBOLS = new Map([
  // @threedog/kits/rpg (runtime + types)
  ...[
    'characters', 'Character', 'NPC', 'interactions', 'dialogue', 'inventory', 'pickups', 'quests',
    'triggers', 'hud', 'content', 'contentParts',
    'CharactersApi', 'CharactersOptions', 'Interactions', 'InteractionsOptions', 'Dialogue', 'DialogueOptions',
    'Inventory', 'InventoryOptions', 'Pickups', 'PickupsOptions', 'Quests', 'QuestsOptions',
    'Triggers', 'TriggersOptions', 'Hud', 'HudOptions', 'Content',
  ].map(s => [s, '@threedog/kits/rpg']),
  // @threedog/kits/open-world (runtime + types)
  ...[
    'openWorld', 'calendar', 'terrain', 'createTerrain', 'vegetation', 'sky', 'weather', 'water',
    'fog', 'ambience', 'settings', 'debug',
    'OpenWorldOptions', 'Calendar', 'CalendarOptions', 'Terrain', 'TerrainOptions', 'TerrainConfig',
    'TerrainGen', 'TerrainDraw', 'Vegetation', 'VegetationModuleOptions', 'VegetationDraw',
    'Sky', 'SkyOptions', 'Weather', 'WeatherOptions', 'WeatherPreset', 'WeatherName',
    'Water', 'WaterOptions', 'Ambience', 'AmbienceOptions', 'Settings', 'SettingsOptions',
    'SettingsTools', 'DebugPanel',
  ].map(s => [s, '@threedog/kits/open-world']),
  // @threedog/kits/photo (runtime + types)
  ...['photo', 'Photo', 'PhotoOptions'].map(s => [s, '@threedog/kits/photo']),
  // @threedog/kits/presets
  ['presets', '@threedog/kits/presets'],
]);

/** Map an exported symbol name from 'threedog' to its 4.0 layered entry point. */
export function classifyEngineSymbol(name) {
  return KIT_SYMBOLS.get(name) ?? 'threedog/core';
}
