// @ts-check
// The inn: two storeys of rubble stone below and timber-and-plaster above, a slate gable roof, a stone chimney. Shapes only (surfaces: materials.js).
// Every wall, floor and the roof is a solid with real thickness (T in plan.js) and every window and door is a hole through it, so no light slips between pieces.
import { T, Y, ROOF, BODY, LOBBY, ENTRY, HALL, CORRIDOR, DECK, STAIR, ROOM_X, DOOR_X, AJAR, RUG } from './plan.js';
import { hole, onWall } from './build.js';
import { window, doorLeaf, railing } from './parts.js';

const { x0: X0, x1: X1, z0: Z0, z1: Z1 } = BODY;
const E = 0.02;   // threshold lip: a door hole starts 2 cm above the floor so the hole never touches the wall's bottom edge
/** Roof underside height over the horizontal distance |z| from the ridge line (the eave is at |z| = 8) */
const under = (/** @type {number} */ z) => Y.eave + ROOF.pitch * (8 - Math.abs(z));
/** A gable top polyline across z from -h to +h (the roof's underside) */
const gable = (/** @type {number} */ h) => /** @type {[number, number][]} */ ([[-h, under(h)], [0, Y.ridge], [h, under(h)]]);

/** @param {import('./build.js').Builder} b */
export function buildInn(b) {
  const doors = { front: 4.0, courtyard: 4.0 };
  // ---- ground floor: floors, then the stone walls (foot -> 3.9 m, the top of the upper floor) ----
  b.box([LOBBY.x0, Y.foot, LOBBY.z0], [LOBBY.x1, Y.floor, LOBBY.z1], 'oak', 'floor');
  b.box([ENTRY.x0, Y.foot, ENTRY.z0], [ENTRY.x1, Y.floor, ENTRY.z1], 'oak', 'floor_entry');
  b.box([HALL.x0, Y.foot, HALL.z0], [HALL.x1, Y.floor, HALL.z1], 'flag', 'floor_hall');
  const lobbyWin = [-5.9, -3.4, -0.9];
  // west wall: lobby windows (1.3 x 1.8 m, sill 0.8 m: the evening sun at 8 deg reaches 6 m into the room through them), front door, entry window
  b.wall('x', X0, X0 + T.stone, Z0, Z1, Y.foot, Y.floor2,
    [...lobbyWin.map(z => hole(z, 1.3, 0.8, 2.6)), hole(doors.front, 1.0, E, 2.2), hole(6.2, 1.0, 1.1, 2.4)], 'stone', 'stone_wall');
  b.wall('x', X1 - T.stone, X1, Z0, Z1, Y.foot, Y.floor2, [hole(doors.courtyard, 1.1, E, 2.3), hole(-4, 1.0, 1.1, 2.4)], 'stone', 'stone_wall');
  b.wall('z', Z0, Z0 + T.stone, X0 + T.stone, X1 - T.stone, Y.foot, Y.floor2, [hole(16.5, 1.0, 1.2, 2.6)], 'stone', 'stone_wall');
  b.wall('z', Z1 - T.stone, Z1, X0 + T.stone, X1 - T.stone, Y.foot, Y.floor2, [hole(3.0, 1.1, 1.1, 2.4), hole(9.5, 1.1, 1.1, 2.4), hole(16.5, 1.0, 1.2, 2.6)], 'stone', 'stone_wall');
  // the wall between the rooms and the stair hall (two doorways) and the one between lobby and entry room (one)
  b.wall('x', LOBBY.x1, HALL.x0, LOBBY.z0, ENTRY.z1, Y.foot, Y.floor2, [hole(-3.0, 1.2, E, 2.3), hole(4.0, 1.2, E, 2.3)], 'stone', 'stone_wall');
  b.wall('z', LOBBY.z1, ENTRY.z0, LOBBY.x0, LOBBY.x1, Y.foot, Y.floor2, [hole(6.6, 1.2, E, 2.3)], 'stone', 'stone_wall');
  b.with(onWall([6.6, E, 0.9], [0, 0, 1]), () => doorLeaf(b, 1.2, 2.3, 0, 100));   // lobby / entry door, standing open

  // windows on the ground floor: the lobby's three casements stand open (the light comes through the opening; the leaves carry glass)
  for (const z of lobbyWin) b.with(onWall([X0 + T.stone / 2, 0.8, z], [-1, 0, 0]), () => window(b, 1.3, 1.8, T.stone, { open: 80, rows: 4 }));
  b.with(onWall([X0 + T.stone / 2, 1.1, 6.2], [-1, 0, 0]), () => window(b, 1.0, 1.3, T.stone));
  b.with(onWall([X1 - T.stone / 2, 1.1, -4], [1, 0, 0]), () => window(b, 1.0, 1.3, T.stone));
  b.with(onWall([16.5, 1.2, Z0 + T.stone / 2], [0, 0, -1]), () => window(b, 1.0, 1.4, T.stone));
  b.with(onWall([16.5, 1.2, Z1 - T.stone / 2], [0, 0, 1]), () => window(b, 1.0, 1.4, T.stone));
  for (const x of [3.0, 9.5]) b.with(onWall([x, 1.1, Z1 - T.stone / 2], [0, 0, 1]), () => window(b, 1.1, 1.3, T.stone));
  // front door (closed) and its stone step; the courtyard door
  b.with(onWall([X0 + T.stone / 2, E, doors.front], [-1, 0, 0]), () => doorLeaf(b, 1.0, 2.2, 0.2));
  b.box([X0 - 0.5, Y.foot, doors.front - 0.8], [X0, -0.07, doors.front + 0.8], 'stone', 'step');
  b.with(onWall([X1 - T.stone / 2, E, doors.courtyard], [1, 0, 0]), () => doorLeaf(b, 1.1, 2.3, 0.2));

  // ---- the upper floor slab (joists + boards, 0.3 m): in pieces so the ceiling over the rug is its own surface ----
  const S0 = Y.ceil1, S1 = Y.floor2, sx0 = LOBBY.x0, sx1 = LOBBY.x1;
  b.box([sx0, S0, LOBBY.z0], [RUG.x0, S1, ENTRY.z1], 'oak', 'ceiling');
  b.box([RUG.x0, S0, RUG.z0], [RUG.x1, S1, RUG.z1], 'oak', 'ceiling_over_rug');
  b.box([RUG.x0, S0, LOBBY.z0], [sx1, S1, RUG.z0], 'oak', 'ceiling');
  b.box([RUG.x1, S0, RUG.z0], [sx1, S1, RUG.z1], 'oak', 'ceiling');
  b.box([RUG.x0, S0, RUG.z1], [sx1, S1, ENTRY.z1], 'oak', 'ceiling');
  // exposed ceiling beams: across the lobby every 2 m, one summer beam along it
  for (let x = 1.6; x < sx1; x += 2) b.box([x - 0.11, 3.3, LOBBY.z0], [x + 0.11, S0, LOBBY.z1], 'beam', 'beam');
  b.box([sx0, 3.15, -3.55], [sx1, S0, -3.25], 'beam', 'beam');
  // the gallery deck over the stair hall (the corridor's east end)
  b.box([DECK.x0, S0, DECK.z0], [DECK.x1, S1, DECK.z1], 'oak', 'deck');
  for (const z of [0.5, 2.1]) b.box([DECK.x0, 3.2, z - 0.1], [DECK.x1, S0, z + 0.1], 'beam', 'beam');   // joists under the deck, visible from the hall

  // ---- upper floor: plaster walls to the eave, gables west and east, the corridor and six rooms ----
  const up0 = Y.floor2, u = T.plaster;
  b.wall('x', X0, X0 + u, Z0, Z1, up0, Y.eave, [hole(0.8, 1.0, 4.9, 6.5), hole(-3.5, 1.6, 4.4, 6.4), hole(5.0, 1.0, 4.8, 6.4)], 'plaster', 'plaster_sun', gable(8));
  b.wall('x', X1 - u, X1, Z0, Z1, up0, Y.eave, [hole(0, 1.2, 5.0, 6.6)], 'plaster', 'plaster_east', gable(8));
  b.wall('z', Z0, Z0 + u, X0 + u, X1 - u, up0, Y.eave, [hole(2.5, 0.9, 4.9, 6.4), hole(10.5, 0.9, 4.9, 6.4)], 'plaster', 'plaster_shade');
  b.wall('z', Z1 - u, Z1, X0 + u, X1 - u, up0, Y.eave, [hole(2.5, 0.7, 5.1, 6.3), hole(6.5, 0.9, 4.9, 6.4), hole(10.5, 0.9, 4.9, 6.4)], 'plaster', 'plaster_south');
  b.wall('x', LOBBY.x1, LOBBY.x1 + 0.4, Z0 + u, Z1 - u, up0, Y.eave, [hole((CORRIDOR.z0 + CORRIDOR.z1) / 2, 1.4, up0 + E, 6.3)], 'plaster', 'plaster_interior', gable(7.6));
  // corridor walls with six doors, three each side; room partitions
  const cz0 = CORRIDOR.z0, cz1 = CORRIDOR.z1, rx0 = X0 + u, rx1 = LOBBY.x1;
  const doorHoles = DOOR_X.map(x => hole(x, 0.95, up0 + E, 6.0));
  b.wall('z', cz0 - T.part, cz0, rx0, rx1, up0, Y.ceil2, doorHoles, 'plaster', 'plaster_interior');
  b.wall('z', cz1, cz1 + T.part, rx0, rx1, up0, Y.ceil2, doorHoles, 'plaster', 'plaster_interior');
  for (const x of [ROOM_X[1], ROOM_X[2]]) {
    b.wall('x', x - T.part / 2, x + T.part / 2, Z0 + u, cz0 - T.part, up0, Y.ceil2, [], 'plaster', 'plaster_interior');
    b.wall('x', x - T.part / 2, x + T.part / 2, cz1 + T.part, Z1 - u, up0, Y.ceil2, [], 'plaster', 'plaster_interior');
  }
  b.box([rx0, Y.ceil2, Z0 + u], [rx1, Y.eave, Z1 - u], 'plaster', 'ceiling_upper');   // ceiling slab over the rooms and corridor (attic above)
  // doors: five closed, the south room next to the west window ajar
  DOOR_X.forEach((x, i) => {
    for (const side of /** @type {const} */ (['north', 'south'])) {
      const south = side === 'south', zc = south ? cz1 + T.part / 2 : cz0 - T.part / 2, ajar = south === (AJAR.side === 'south') && i === AJAR.index;
      b.with(onWall([x, up0 + E, zc], [0, 0, south ? -1 : 1]), () => doorLeaf(b, 0.95, 2.1, 0, ajar ? AJAR.angle : 0));
    }
  });
  // windows of the upper floor
  const upWin = (/** @type {number[]} */ at, /** @type {number[]} */ n, w, h, thick) => b.with(onWall(/** @type {any} */ (at), /** @type {any} */ (n)), () => window(b, w, h, thick));
  upWin([X0 + u / 2, 4.9, 0.8], [-1, 0, 0], 1.0, 1.6, u);   // corridor end: the view out to the far layers
  upWin([X0 + u / 2, 4.8, 5.0], [-1, 0, 0], 1.0, 1.6, u);
  upWin([X1 - u / 2, 5.0, 0], [1, 0, 0], 1.2, 1.6, u);
  for (const x of [2.5, 10.5]) upWin([x, 4.9, Z0 + u / 2], [0, 0, -1], 0.9, 1.5, u);
  upWin([2.5, 5.1, Z1 - u / 2], [0, 0, 1], 0.7, 1.2, u);   // the guest room's small window
  for (const x of [6.5, 10.5]) upWin([x, 4.9, Z1 - u / 2], [0, 0, 1], 0.9, 1.5, u);

  // ---- a jettied bay on the west front (room N1's window), so the facade has a lit side and a shaded side of the same plaster ----
  const bz0 = -4.4, bz1 = -2.6, by0 = 4.3, by1 = 6.6;
  b.box([-0.9, by0 - 0.15, bz0], [0, by0, bz1], 'timber', 'bay');
  b.box([-0.95, by1, bz0 - 0.05], [0.05, by1 + 0.15, bz1 + 0.05], 'slate', 'bay');
  b.wall('x', -0.9, -0.75, bz0 + 0.15, bz1 - 0.15, by0, by1, [hole(-3.5, 0.9, 4.6, 6.2)], 'plaster', 'plaster_sun');
  b.wall('x', -0.9, 0, bz0, bz0 + 0.15, by0, by1, [], 'plaster', 'plaster_shade');   // the cheek facing north: in shade while the sun is in the south-west
  b.wall('x', -0.9, 0, bz1 - 0.15, bz1, by0, by1, [], 'plaster', 'plaster_sun');
  b.with(onWall([-0.825, 4.6, -3.5], [-1, 0, 0]), () => window(b, 0.9, 1.6, 0.15));
  // timber framing proud of the plaster (4 cm): a plate at the jetty, one at the top, posts every 2 m clear of the openings
  const frame = (/** @type {number} */ s0, /** @type {number} */ s1, /** @type {boolean} */ alongX, /** @type {number} */ c, /** @type {number} */ side, /** @type {number[][]} */ skip) => {
    const bx = (/** @type {number} */ a, /** @type {number} */ bb, /** @type {number} */ y0, /** @type {number} */ y1) => alongX
      ? b.box([a, y0, Math.min(c, c + side * 0.04)], [bb, y1, Math.max(c, c + side * 0.04)], 'timber', 'framing')
      : b.box([Math.min(c, c + side * 0.04), y0, a], [Math.max(c, c + side * 0.04), y1, bb], 'timber', 'framing');
    const lo = (/** @type {number} */ a, /** @type {number} */ bb, /** @type {number} */ y0, /** @type {number} */ y1) => bx(Math.min(a, bb), Math.max(a, bb), y0, y1);
    lo(s0, s1, up0, up0 + 0.18); lo(s0, s1, Y.eave - 0.2, Y.eave);
    for (let s = s0 + 1.0; s < s1 - 0.3; s += 2) if (!skip.some(([a, bb]) => s + 0.1 > a && s - 0.1 < bb)) lo(s - 0.08, s + 0.08, up0 + 0.18, Y.eave - 0.2);
  };
  frame(Z0 + 0.3, Z1 - 0.3, false, X0, -1, [[0.3, 1.3], [-4.4, -2.6], [4.5, 5.5]]);
  frame(X0 + 0.5, X1 - 0.5, true, Z0, -1, [[1.9, 3.1], [10.0, 11.0]]);
  frame(X0 + 0.5, X1 - 0.5, true, Z1, 1, [[2.1, 2.9], [6.0, 7.0], [10.0, 11.0]]);

  // ---- roof: one extruded solid, two slopes and the ridge, 0.25 m thick, overhanging 0.6 m at the eaves and 0.4 m at the gables ----
  const R = ROOF.overhang + 8, d = ROOF.thick * Math.hypot(1, ROOF.pitch), uy = under(R);
  b.prism({ axis: 'x', a0: X0 - ROOF.verge, a1: X1 + ROOF.verge, mat: 'slate', region: 'roof', poly: [[-R, uy], [0, Y.ridge], [R, uy], [R, uy + d], [0, Y.ridge + d], [-R, uy + d]] });
  // chimney: the breast against the north wall, its stack through the roof (stone), and the fireplace in the lobby
  b.box([5.0, Y.foot, Z0 - 0.6], [7.4, 9.4, Z0 + 0.4], 'stone', 'chimney');
  b.box([5.0, 9.4, Z0 - 0.7], [7.4, 9.55, Z0 + 0.5], 'stone', 'chimney');
  b.prism({ axis: 'z', a0: LOBBY.z0, a1: LOBBY.z0 + 0.9, poly: [[4.6, Y.floor], [7.8, Y.floor], [7.8, Y.ceil1], [4.6, Y.ceil1]], holes: [{ u0: 5.4, u1: 7.0, v0: 0.15, v1: 1.25 }], mat: 'stone', region: 'fireplace' });
  b.box([4.4, Y.floor, LOBBY.z0], [8.0, 0.15, LOBBY.z0 + 1.2], 'stone', 'fireplace');   // the raised hearth
  b.box([5.4, 0.15, LOBBY.z0], [7.0, 0.19, LOBBY.z0 + 0.9], 'ember', 'fireplace');
  b.box([4.6, Y.floor2, Z0 + u], [7.8, Y.ceil2, Z0 + u + 0.9], 'stone', 'fireplace');   // the breast continues through the room above
  // the stair hall's roof frame: rafters under the slope, collar ties, ridge beam (seen from the gallery and the stair foot)
  for (let x = 13.6; x < HALL.x1; x += 1.2) {
    for (const s of [-1, 1]) b.prism({ axis: 'x', a0: x - 0.07, a1: x + 0.07, mat: 'beam', region: 'roof_frame', poly: [[s * 8, Y.eave], [0, Y.ridge], [0, Y.ridge - 0.2], [s * 8, Y.eave - 0.2]] });
    b.box([x - 0.08, 9.3, -3.67], [x + 0.08, 9.45, 3.67], 'beam', 'roof_frame');
  }
  b.box([HALL.x0, Y.ridge - 0.2, -0.12], [X1 - u, Y.ridge, 0.12], 'beam', 'roof_frame');

  // ---- stair (north from the hall's south end to the deck), railings ----
  const rh = Y.floor2 / STAIR.risers, tread = (STAIR.zBottom - STAIR.zTop) / (STAIR.risers - 1);
  for (let k = 1; k < STAIR.risers; k++) {
    const zf = STAIR.zBottom - tread * (k - 1), y = k * rh;
    b.box([STAIR.x0, y - 0.05, zf - tread - 0.03], [STAIR.x1, y, zf + 0.03], 'oak', 'stair');   // tread with a 3 cm nosing
    b.box([STAIR.x0, y - rh, zf - 0.0], [STAIR.x1, y - 0.05, zf + 0.02], 'oak', 'stair');   // riser
  }
  for (const x of [STAIR.x0 - 0.05, STAIR.x1]) b.prism({ axis: 'x', a0: x, a1: x + 0.05, mat: 'oak', region: 'stair', poly: [[7.0, 0], [STAIR.zTop, Y.floor2], [STAIR.zTop, Y.floor2 - 0.35], [7.0 - 0.35 / (rh / tread), 0]] });
  railing(b, [DECK.x0, Y.floor2, DECK.z0], [DECK.x1, Y.floor2, DECK.z0]);   // open to the hall
  railing(b, [DECK.x1, Y.floor2, DECK.z0], [DECK.x1, Y.floor2, DECK.z1]);
  railing(b, [DECK.x0, Y.floor2, DECK.z1], [STAIR.x0 - 0.05, Y.floor2, DECK.z1]);
  railing(b, [STAIR.x1 + 0.05, Y.floor2, DECK.z1], [DECK.x1, Y.floor2, DECK.z1]);
  for (const x of [STAIR.x0 - 0.05, STAIR.x1 + 0.05]) railing(b, [x, Y.floor2, STAIR.zTop], [x, 0, 7.0]);
}
