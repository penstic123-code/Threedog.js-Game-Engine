# engine.players (Players)

- `players.add(opts?: { id?, input?, body, drive? }) → Player` — Add a player. body: an object makes a character (the characters module: presets.player.thirdPerson and the other Character options, spawn); a string is a world record that exists; null is no body. input: engine.input (default) or a seat. drive: (body, input, dt) => intent, how the input moves the body; default walking (movement keys, jump, leaving a vehicle), so a game with other controls passes its own and owns jump too. An id that is already a player is replaced. Example: `const me = engine.players.add({ id: 'player', body: { ...presets.player.thirdPerson, spawn: engine.characters.findSpawn() } })`
- `players.get(id: string) → Player | undefined` — A player by id, or undefined
- `players.list() → Player[]` — Every player, in the order they were added
- Properties:
  - `local: Player | null` The first player: the one whose input is the local user's; null when there is none

## Data structures
- **Player** One player. The fields are the only public state; the rest is the Players class's bookkeeping
  - `id: string` The player's id: also the id of its bag (inventory.of(player)) and what ops see as ctx.actor
  - `input: any` The input source: engine.input, or a seat from engine.input.addSeat()
  - `home: string | null` The body this player started in (what a new game returns to; to leave a boat: possess(me.home))
  - `body: string | null` The body: a world record id, or null (no body)
  - `character: import("../../../gameplay").Character | null` The Character that is the body now, or null when the body is no character (a boat) or there is none
  - `possess(body: string | null, o?: { drive? }) → { remove(): void }` — Take another body. The keys and the camera move to it; the bag stays. Returns { remove() }: it goes back to the body before, unless something else took this player since. drive: (body, input, dt) => intent for that body (a character: { x, z, run? } / null; a vehicle: { throttle, steer, brake? }); left out, the drive the player had, else walking. Example: `const h = me.possess('boat_1', { drive: (boat, i) => ({ throttle: i.axis.y, steer: i.axis.x }) });   // later: h.remove()`
  - `remove()` — Take the player out: its keys and body hold go, a body it made is removed with its world record; a body that was already there stays
- **PlayerBodyOptions** (extends CharacterOptions) The body of players.add: a new character (the Character options, where it appears and whether the camera follows)
  - `spawn?: PositionLike` Spawn point (meters, { x, z } / Vector3 / object); flat ground is found automatically if omitted
- **PlayerDrive** = `(body: any, input: Input | Seat, dt: number) => MoveRequest | { throttle?: number; steer?: number; brake?: number } | void` — How a player's input steers its body (players.add({ drive }), player.possess(body, { drive })): (body, input, dt) => the intent. For a character { x, z, run? } (null stands still; the drive owns jump: player.jump()), for a vehicle { throttle, steer, brake? }. Left out: walking relative to the camera, jumping on the jump key and leaving a vehicle. The game moving the player itself takes control: engine.control.take(player.character, { owner, layer: 'script', step })
