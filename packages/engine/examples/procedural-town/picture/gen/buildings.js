// The buildings of the example town, per 64 m cell: the lots of district whose centre is in this cell become a shell (walls and a roof in one mesh, vertex colours),
// parts placed on it (windows, doors, chimneys: named models drawn through engine.assets, the generator only says where) and circle colliders.
// ctx.lod picks the detail: 0 everything, 1 no windows or chimneys, 2 the shell alone with its wall and roof colours, no colliders or doors (what cellProxy.js merges into the far stand-in).
// A lot is named by its centre rounded to whole metres (`lot_40_-8`, from district's output, no trigonometry), the id the saved changes and the designer's content/gen.js overrides hang on:
// ctx.apply('lot_40_-8', ...) takes { use, floors } overrides or leaves the lot out; each house's door is also a world record (`buildings:<cell>:door_40_-8`, kind townDoor) a game can open or lock.
// A roof overhangs the wall by half a metre and a lot is cut by the street grid, not by this cell, so a house on the edge of the cell sticks out of it: the engine culls by the
// output's own bounding sphere, not the cell's.
import { LOT, FACES, put, WALLS, ROOFS, Soup } from './townShapes.js';

const FLOOR = 3, OVERHANG = 0.5, WINDOW_STEP = 3.5;
export default {
  name: 'buildings',
  cell: 64,
  ship: 'generate',   // 50-500 KB a cell and cheap per byte: made on the player's machine and kept in their cache
  // a lot belongs to the cell its centre is in, but its block belongs to the district its block centre is in, up to 32 m away
  inputs: { district: { from: 'district', reach: 32 }, ground: { from: 'terrain', reach: 16 } },
  show: {},   // drawn around every stream source out to the terrain's view distance
  *run(ctx) {   // a generator: one yield per lot, so on the main thread (no worker) engine.jobs gets a step of well under a frame instead of the whole cell in one go
    const c = ctx.cell, H = ctx.in.ground.height, shell = new Soup(), win = [], doors = [], chim = [], cols = [], ents = [];
    for (const { out } of ctx.in.district) for (let o = 0; o < out.lots.length; o += LOT) {
      const L = out.lots, x = L[o], z = L[o + 1];
      if (x < c.x0 || x >= c.x1 || z < c.z0 || z >= c.z1) continue;
      yield;
      const at = `${Math.round(x)}_${Math.round(z)}`, lot = ctx.apply('lot_' + at, { use: L[o + 5], floors: L[o + 6] });
      if (!lot) continue;
      const w = L[o + 2] - 3, d = L[o + 3] - 3, use = lot.use, floors = lot.floors, top = L[o + 4] + floors * FLOOR, seed = L[o + 7];
      const wall = WALLS[Math.floor(seed * WALLS.length) % WALLS.length], roof = ROOFS[Math.floor(seed * 97) % ROOFS.length];
      const x0 = x - w / 2, x1 = x + w / 2, z0 = z - d / 2, z1 = z + d / 2;
      // walls reach down to the ground under each corner (the lot's level is the lowest of the five samples)
      const lo = (px, pz) => Math.min(H(px, pz), L[o + 4]) - 0.3;
      const A = [x0, lo(x0, z0), z0], B = [x1, lo(x1, z0), z0], C = [x1, lo(x1, z1), z1], D = [x0, lo(x0, z1), z1];
      const up = p => [p[0], top, p[2]];
      shell.quad(D, C, up(C), up(D), wall); shell.quad(B, A, up(A), up(B), wall);   // +z, -z
      shell.quad(C, B, up(B), up(C), wall); shell.quad(A, D, up(D), up(A), wall);   // +x, -x
      const r0 = [x0 - OVERHANG, top, z0 - OVERHANG], r1 = [x1 + OVERHANG, top, z0 - OVERHANG], r2 = [x1 + OVERHANG, top, z1 + OVERHANG], r3 = [x0 - OVERHANG, top, z1 + OVERHANG];
      if (use === 2) shell.quad(r3, r2, r1, r0, roof);   // a tower: flat roof
      else {                                              // a hip roof over the overhang rectangle
        const ap = [x, top + Math.min(w, d) * 0.35, z];
        shell.tri(r3, r2, ap, roof); shell.tri(r1, r0, ap, roof); shell.tri(r2, r1, ap, roof); shell.tri(r0, r3, ap, roof);
        if (use === 0 && ctx.lod === 0) chim.push([x + w * 0.2, top + 0.6, z, 0, 1]);
      }
      if (ctx.lod >= 2) continue;   // the far stand-in: nobody walks into it, and it has no door to open
      // colliders: circles along the long side, as wide as the short side
      const r = Math.min(w, d) / 2, n = Math.max(1, Math.round(Math.max(w, d) / Math.min(w, d)));
      for (let k = 0; k < n; k++) { const t = n === 1 ? 0.5 : k / (n - 1); cols.push(w >= d ? x0 + r + t * (w - 2 * r) : x, w >= d ? z : z0 + r + t * (d - 2 * r), r); }
      const y0 = L[o + 4];
      doors.push([x, y0 + 1.1, z1 + 0.05, 0, 1]);
      const door = ctx.apply('door_' + at, { anchor: 'door_' + at, kind: 'townDoor', position: [x, y0 + 1.1, z1 + 0.05], type: 'wood' });
      if (door) ents.push(door);
      if (ctx.lod >= 1) continue;
      for (let f = 0; f < floors; f++) for (const [nx, nz] of FACES) {
        const len = nx === 0 ? w : d, count = Math.max(1, Math.floor(len / WINDOW_STEP));
        for (let k = 0; k < count; k++) {
          const t = (k + 0.5) / count - 0.5, px = nx === 0 ? x + t * len : x + nx * w / 2, pz = nx === 0 ? z + nz * d / 2 : z + t * len;
          if (f === 0 && nz === 1 && Math.abs(px - x) < 1.6) continue;   // the door is here
          win.push([px + nx * 0.05, y0 + f * FLOOR + 1.8, pz + nz * 0.05, nx, nz]);
        }
      }
    }
    const list = (model, items) => {
      const m = new Float32Array(items.length * 16);
      items.forEach((p, k) => put(m, k, p[0], p[1], p[2], p[3], p[4]));
      return { model, m };
    };
    const parts = [];
    if (win.length) parts.push(list('townWindow', win));
    if (doors.length) parts.push(list('townDoor', doors));
    if (chim.length) parts.push(list('townChimney', chim));
    return { shell: shell.i.length ? { ...shell.take(), material: 'plaster' } : null, parts, colliders: Float32Array.from(cols), entities: ents };
  },
};
