// Internal subpath ('threedog/internal/kits-rpg') consumed by '@threedog/kits/rpg'.
// Registers the RPG L3 capability contracts and re-exports the 12 RPG kit symbols so the
// main 'threedog' entry stays free of L3 modules while preserving per-domain tree-shaking.
import { CAP_CONTRACTS } from './core/engine/moduleSlots.js';
import charactersContract from './modules/characters/contract.js';
import dialogueContract from './modules/gameplay/dialogue.contract.js';
import interactionsContract from './modules/gameplay/interactions.contract.js';
import inventoryContract from './modules/gameplay/inventory.contract.js';
import questsContract from './modules/gameplay/quests.contract.js';

for (const c of [charactersContract, dialogueContract, interactionsContract, inventoryContract, questsContract]) {
  CAP_CONTRACTS.set(c.name, c);
}

export { characters, Character, NPC } from './modules/characters/index.js';
export { interactions } from './modules/gameplay/Interactions.js';
export { dialogue } from './modules/gameplay/Dialogue.js';
export { inventory } from './modules/gameplay/Inventory.js';
export { pickups } from './modules/gameplay/pickups.js';
export { quests } from './modules/gameplay/Quests.js';
export { triggers } from './modules/triggers/index.js';
export { hud } from './modules/hud/index.js';
export { content } from './modules/content/index.js';
export { contentParts } from './modules/content/parts.js';
