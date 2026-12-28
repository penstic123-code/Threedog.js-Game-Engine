// Type declarations for internal subpath 'threedog/internal/kits-rpg' (re-exported by '@threedog/kits/rpg').
import type { ModuleDef } from './core.js';
import type {
  CharactersApi,
  CharactersOptions,
  Interactions,
  InteractionsOptions,
  Dialogue,
  DialogueOptions,
  Inventory,
  InventoryOptions,
  Pickups,
  PickupsOptions,
  Quests,
  QuestsOptions,
  Triggers,
  TriggersOptions,
  Hud,
  HudOptions,
  Content,
} from './gameplay.js';

export { Character, NPC } from './gameplay.js';
export type {
  CharactersApi,
  CharactersOptions,
  Interactions,
  InteractionsOptions,
  Dialogue,
  DialogueOptions,
  Inventory,
  InventoryOptions,
  Pickups,
  PickupsOptions,
  Quests,
  QuestsOptions,
  Triggers,
  TriggersOptions,
  Hud,
  HudOptions,
  Content,
} from './gameplay.js';

/** Characters: player engine.characters, NPCs engine.characters.npcs */
export function characters(opts?: CharactersOptions): ModuleDef<CharactersApi>;
/** Interaction prompts -> engine.interactions */
export function interactions(opts: InteractionsOptions): ModuleDef<Interactions>;
/** Dialogue -> engine.dialogue */
export function dialogue(opts?: DialogueOptions): ModuleDef<Dialogue>;
/** Inventory -> engine.inventory */
export function inventory(opts?: InventoryOptions): ModuleDef<Inventory>;
/** Things on the ground that give whoever takes them an item (into that actor's bag) or an instant effect; needs world() */
export function pickups(opts?: PickupsOptions): ModuleDef<Pickups>;
/** Quests -> engine.quests */
export function quests(opts?: QuestsOptions): ModuleDef<Quests>;
/** Trigger zones -> engine.triggers */
export function triggers(opts?: TriggersOptions): ModuleDef<Triggers>;
// Migrated: hud() is generated from the JSDoc in modules/hud/index.js
export { hud } from './generated/modules/hud/index.js';
/** Content loading (the game's pure-data content/*.js) -> engine.content */
export function content(): ModuleDef<Content>;
/**
 * One content kind split over several files (content/props/forest.js, town.js…): joined in file-name order (arrays concatenated, objects merged,
 * a key in two files an error), the same order content check and write-back use, with each entry's dev source line kept.
 * @example const props = contentParts(import.meta.glob('./props/*.js', { eager: true }));
 */
export function contentParts(modules: Record<string, { default: any } | any>): any;
