// Interactions approach: who walks. A player's body, an NPC actor's model, nobody for a player without a character (on a boat) or an NPC with no model built.
// Why a test: 'cannotWalk' for an NPC actor was a known gap; a player id looked up as a character would walk the hidden on-foot body of a player on a boat.
// 不许绕开: the real walkerOf of modules/gameplay/Interactions.js.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

export const name = 'interactions walkerOf: player body, NPC actor model, none for a boat or an unbuilt NPC';

export async function run({ check }) {
  await import('threedog');
  const { walkerOf } = await import(pathToFileURL(join(ENGINE, 'modules', 'gameplay', 'Interactions.js')).href);
  const walker = { walkTo() {} }, boat = new Map([['p1', { character: walker }], ['p2', { character: null }]]);
  const models = { npc1: walker, p2: walker };   // 'p2' has a model by that id: a player id must never reach this table
  const e = { players: { get: id => boat.get(id) }, control: { characterOf: id => models[id] ?? null } };
  check('a player walks its own character', walkerOf(e, 'p1') === walker);
  check('a player with no character (on a boat) walks nobody, even if its id names a model', walkerOf(e, 'p2') === null);
  check('an NPC actor walks its built model', walkerOf(e, 'npc1') === walker);
  check('an NPC with no model built walks nobody', walkerOf(e, 'npc9') === null);
  check('a character that cannot walk is nobody', walkerOf({ ...e, control: { characterOf: () => ({}) } }, 'npc1') === null);
}
