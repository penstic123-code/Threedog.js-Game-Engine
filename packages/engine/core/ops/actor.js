// Who acts for the local user. (Part of Engine, mixed into Engine.prototype). An actor is a player id (a person: engine.players) or a world record id (an AI character).
// Modules that ask "who is interacting / standing in a trigger zone / being guided by a marker" read engine.control.position() instead of a character,
// so a game hands the person to a boat or another squad member with player.possess(body), and ops default ctx.actor to the local player's id.

import { DEFAULT_PLAYER_ID } from '../scene/viewDefaults.js';

export const actorMethods = {
  /** @internal Local actors controlled on this machine: every player's id (seats included), the default player id when none was added @returns {string[]} */
  localActors() {
    const ids = this.players.list().map(p => p.id);
    return ids.length ? ids : [DEFAULT_PLAYER_ID];
  },
  /** @internal Live actor position without falling back to camera focus when there is no body to stand at @param {string} [id] @returns {{ x: number, y: number, z: number } | null} */
  liveActorPosition(id = this.players.localId) {
    const who = this.players.get(id), at = who ? who.body : id === DEFAULT_PLAYER_ID ? null : id;
    return at == null ? null : this.control.position(at);
  },
  /** @internal The actor's three.js object right now (a character's root, or the world model when built); null when it has none */
  _actorObject(id = this.players.localId) {
    return this.control.characterOf(id)?.root ?? this._things.source(id)?.view?.(id) ?? null;
  },
};
