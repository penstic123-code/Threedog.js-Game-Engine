// Barrel entry ('@threedog/kits'): re-exports all optional domain kits and the declarative KIT_CATALOG.
export { KIT_CATALOG } from './catalog.js';
export {
  characters,
  Character,
  NPC,
  interactions,
  dialogue,
  inventory,
  pickups,
  quests,
  triggers,
  hud,
  content,
  contentParts,
} from './rpg.js';
export {
  openWorld,
  calendar,
  terrain,
  createTerrain,
  vegetation,
  sky,
  weather,
  water,
  fog,
  ambience,
  settings,
  debug,
} from './open-world.js';
export { photo } from './photo.js';
export { presets } from './presets.js';
