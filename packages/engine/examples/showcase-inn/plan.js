// @ts-check
// The inn's floor plan: every dimension in real metres, in one place (the shape code, the furniture, the camera views and the lamp slots all read it).
// World axes: x east, y up, z south. The street is on the west (x < 0), the courtyard on the east (x > 20), the fireplace wall is the north wall (z = -8).
// The sun (engine sky, modules/sky/frame.js) stands in the south-west in the evening, so the west windows light the lobby from a low angle.

/** Wall thicknesses, m: rubble-stone ground floor, plaster-and-timber upper floor, interior partition, floor slab (joists + boards) */
export const T = { stone: 0.6, plaster: 0.4, part: 0.15, slab: 0.3 };
/** Heights, m. `foot` is the bottom of the foundations (under the ground, so no daylight gets below a wall); the roof's underside is the line eave -> ridge */
export const Y = { foot: -0.5, floor: 0, ceil1: 3.6, floor2: 3.9, ceil2: 6.8, eave: 7.0, ridge: 11.43, ground: -0.25 };
/** The roof pitch: tan(29 deg) over a half span of 8 m (eave 7.0 -> ridge 11.43); slate laid 0.25 m thick */
export const ROOF = { overhang: 0.6, verge: 0.4, thick: 0.25, pitch: (Y.ridge - Y.eave) / 8 };

/** The main body (outside faces) */
export const BODY = { x0: 0, x1: 20, z0: -8, z1: 8 };
/** Rooms, inside faces: lobby 12 x 8 m; entry room south of it; stair hall (open to the roof) at the east end */
export const LOBBY = { x0: 0.6, x1: 12.6, z0: -7.4, z1: 0.6 };
export const ENTRY = { x0: 0.6, x1: 12.6, z0: 1.2, z1: 7.4 };
export const HALL = { x0: 13.2, x1: 19.4, z0: -7.4, z1: 7.4 };
/** Upper corridor: 16.2 m from the west window to the east end of the gallery deck; 1.4 m wide between the room walls */
export const CORRIDOR = { x0: 0.4, x1: 16.6, z0: 0.1, z1: 1.5 };
/** The gallery deck over the stair hall (the corridor's end, railed on the hall side) */
export const DECK = { x0: 13.2, x1: 16.6, z0: 0.1, z1: 2.5 };
/** Stair: straight run north from z = 6.75 to the deck edge z = 2.5, 18 risers of 0.2167 m, treads 0.25 m */
export const STAIR = { x0: 14.6, x1: 15.8, zBottom: 6.75, zTop: 2.5, risers: 18 };

/** Upper rooms: three along the north side, three along the south (4 m wide each), doors onto the corridor at these x */
export const ROOM_X = [0.4, 4.525, 8.525, 12.6];
export const DOOR_X = [2.46, 6.53, 10.56];
/** The south room next to the west window is the guest room (door ajar, a lamp inside) */
export const AJAR = { side: 'south', index: 0, angle: 62 };

/** The lobby's rug and the ceiling above it */
export const RUG = { x0: 3.0, x1: 9.0, z0: -6.2, z1: -1.8 };

/** Street and surroundings */
export const STREET = { x0: -14, x1: -3, z0: -80, z1: 80 };
export const COURT = { x0: 20, x1: 33, z0: -10, z1: 10 };
