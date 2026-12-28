// Interactions approach: who walks. A player's body, an NPC actor's model, nobody for a player without a character (on a boat) or an NPC with no model built.
// Why a test: 'cannotWalk' for an NPC actor was a known gap; a player id looked up as a character would walk the hidden on-foot body of a player on a boat.
// 不许绕开: the real walkerOf of modules/gameplay/Interactions.js.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

export const name = 'interactions walkerOf: player body, NPC actor model, none for a boat or an unbuilt NPC';

export async function run({ check }) {
  await import('threedog');
  const { walkerOf, interactions } = await import(pathToFileURL(join(ENGINE, 'modules', 'gameplay', 'Interactions.js')).href);
  const walker = { walkTo() {} }, boat = new Map([['p1', { character: walker }], ['p2', { character: null }]]);
  const models = { npc1: walker, p2: walker };   // 'p2' has a model by that id: a player id must never reach this table
  const e = { players: { get: id => boat.get(id) }, control: { characterOf: id => models[id] ?? null } };
  check('a player walks its own character', walkerOf(e, 'p1') === walker);
  check('a player with no character (on a boat) walks nobody, even if its id names a model', walkerOf(e, 'p2') === null);
  check('an NPC actor walks its built model', walkerOf(e, 'npc1') === walker);
  check('an NPC with no model built walks nobody', walkerOf(e, 'npc9') === null);
  check('a character that cannot walk is nobody', walkerOf({ ...e, control: { characterOf: () => ({}) } }, 'npc1') === null);

  const { Vector3 } = await import('three/webgpu');
  const rec = { id: 'lever', position: new Vector3(0, 0, -2), interact: { height: 2.4, radius: 3 } };
  let active = true, position = new Vector3(), use;
  const game = {
    ...e, players: { ...e.players, localId: 'p1' }, control: { ...e.control, position: () => position },
    camera: { getWorldPosition: v => v.set(0, 0, 0), getWorldDirection: v => v.set(0, 1, -1).normalize() },
    world: { definePart() {}, get: () => rec, partOf: () => null, inZone: () => active, partItems: () => [{ rec }], partNear: (_, p, r, visit) => visit(rec) },
    input: { enabled: true, define() {}, addTouchButton() {} }, i18n: { set() {} }, events: { on() {} },
  };
  const scan = interactions({ pick: 'aim' }).install(game, { track() {}, ui: { define() {} }, ops: { define(n, def) { use = def; } } });
  scan._dirty = true;
  const can = () => use.can(game, { id: rec.id }, { actor: 'p1' });
  check('a ray rising through the vertical segment picks the lever', scan.pick()?.id === rec.id && can() === true);
  rec.position.z = 2;
  check('a segment outside the aim width is ignored', scan.pick() === null);
  rec.position.z = -2;
  active = false;
  check('inactive records are inaccessible by pick and by id', !scan.pick() && can() === 'unknown');
  rec.interact.approach = true;
  rec.position.z = -12;
  check('approach cannot cross zones', can() === 'unknown');
  active = true;
  check('an active distant record can still be approached', can() === true);
  position = null;
  check('missing position cannot bypass reach', can() === 'nothingNear');
}
