// @ts-check
// The platformer's feel: gravity, jump height, coyote time, jump buffer, variable jump height, bonking your head, dropping through a one-way platform (Down + Jump).
// Why this is the game's code and not the engine's: how long coyote time lasts, whether there is a double jump, whether you may drop through, differ in every platformer.
// The engine only answers what it can answer for everybody: which cells are solid or one-way, and a box moved through them without passing a wall (`map.sweep`).
// All numbers are here, in meters and seconds (one tile is one meter).
export const RUN = 6;              // top speed, m/s: instant, no slide
export const GRAVITY = -42;        // m/s²
export const JUMP_SPEED = 17;      // m/s up: with the key held to the top that is 3.4 m, a bit over 3 tiles
export const JUMP_CUT = 0.45;      // letting go of the key while rising keeps this share of the speed: a short press is a short hop
export const MAX_FALL = -22;       // m/s down
export const COYOTE = 0.1;         // s after walking off a ledge in which a jump still works
export const BUFFER = 0.1;         // s before landing in which a jump press is remembered
export const BOX = { w: 0.6, h: 1.1 };   // what collides: about the size of the 24 x 36 art pixel hero
export const Z = 0.5;              // the hero stands this far toward the camera: in front of every layer of the map (layers lie one hundredth of a cell apart, nearest last), so hills never hide it
const DROP = 0.1;                  // m the feet are sunk into a one-way platform to fall through it

/**
 * @param {import('threedog').Grid} map  the level, an xy grid
 * @param {{ x: number, y: number }} spawn  where the hero starts and comes back after a fall
 */
export function createPlatformer(map, spawn) {
  // shortcut: one checkpoint (the spawn), no saved checkpoints, when the game has levels with several: keep the last one touched in a saved value
  const state = { vy: 0, grounded: false, facing: /** @type {1 | -1} */ (1), coyote: 0, buffer: 0, vx: 0, cut: false };
  const half = BOX.h / 2;

  /** @param {any} p the player character @param {any} input engine.input (or the seat) @param {number} dt fixed step in seconds @returns {null} the engine does not move it: the position is written here */
  function control(p, input, dt) {
    const pos = p.position;
    state.vx = input.axis.x * RUN;
    if (state.vx) state.facing = state.vx > 0 ? 1 : -1;
    if (input.pressed('jump')) state.buffer = BUFFER;
    state.coyote = state.grounded ? COYOTE : Math.max(0, state.coyote - dt);
    state.buffer = Math.max(0, state.buffer - dt);

    if (state.buffer > 0 && input.axis.y < -0.5 && state.grounded) {
      // Down + Jump on a one-way platform: sink the feet into it, so the platform no longer counts as "below" and gravity takes it from there
      const [i, j] = map.toCell([pos.x, pos.y - 0.05]);
      if (map.oneWay([i, j])) { pos.y -= DROP; state.grounded = false; state.coyote = 0; state.buffer = 0; }
    } else if (state.buffer > 0 && state.coyote > 0) {
      state.vy = JUMP_SPEED; state.cut = false; state.buffer = 0; state.coyote = 0; state.grounded = false;
    }
    if (state.vy > 0 && !state.cut && !input.down('jump')) { state.vy *= JUMP_CUT; state.cut = true; }   // once per jump

    state.vy = Math.max(MAX_FALL, state.vy + GRAVITY * dt);
    const r = map.sweep({ x: pos.x, y: pos.y + half, w: BOX.w, h: BOX.h }, state.vx * dt, state.vy * dt);
    pos.x = r.x; pos.y = r.y - half;
    state.grounded = r.hitY === -1;
    if (r.hitY !== 0) state.vy = 0;   // landed, or bonked a ceiling

    // shortcut: falling out of the map puts the hero back at the spawn; no death, no lives, when the game has them: handle it here
    if (pos.y < (map.bounds?.minY ?? -Infinity) - 2) { pos.set(spawn.x, spawn.y, Z); state.vy = 0; }
    return null;
  }
  return { control, state };
}
