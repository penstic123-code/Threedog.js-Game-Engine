// Lots of the example town, per 128 m cell: every block (the rectangle between four neighbouring street lines) whose centre is in the cell is cut into
// rows of lots and each lot gets a use, a height and a ground level. Output: lots as a flat Float32Array, LOT floats per lot:
// (LOT in townShapes.js floats per lot)
// [centre x, centre z, width (x), depth (z), ground level, use (0 house, 1 shop, 2 tower), floors, colour seed in 0..1].
// The ground level is the lowest of five samples of the terrain, so a building sits on the low side of a slope and its walls reach down to the high side.
export default {
  name: 'district',
  cell: 128,
  pack: { cells: [-4, -4, 4, 4] },   // the town's 1024 m square; `ship` is left to the bake's cost-per-byte rule
  // a block whose centre is in this cell reaches up to half a block (32 m) outside it: the terrain read has to reach as far
  inputs: { layout: 'townLayout', ground: { from: 'terrain', reach: 40 } },
  params: { lotWidth: 14, density: 0.85, rows: 2 },
  run(ctx) {
    const { xs, zs, street } = ctx.in.layout, { lotWidth, density, rows } = ctx.params, c = ctx.cell, H = ctx.in.ground.height, out = [];
    for (let j = 0; j + 1 < zs.length; j++) for (let i = 0; i + 1 < xs.length; i++) {
      const cx = (xs[i] + xs[i + 1]) / 2, cz = (zs[j] + zs[j + 1]) / 2;
      if (cx < c.x0 || cx >= c.x1 || cz < c.z0 || cz >= c.z1) continue;
      const x0 = xs[i] + street / 2, x1 = xs[i + 1] - street / 2, z0 = zs[j] + street / 2, z1 = zs[j + 1] - street / 2;
      const cols = Math.max(1, Math.round((x1 - x0) / lotWidth)), w = (x1 - x0) / cols, d = (z1 - z0) / rows;
      for (let r = 0; r < rows; r++) for (let k = 0; k < cols; k++) {
        const rng = ctx.rngFor(`lot${i},${j},${k},${r}`);   // one stream per lot: removing one lot does not move the others' dice
        if (rng() > density) continue;
        const x = x0 + (k + 0.5) * w, z = z0 + (r + 0.5) * d, u = rng();
        const use = u < 0.12 ? 2 : u < 0.35 ? 1 : 0, floors = use === 2 ? 5 + Math.floor(rng() * 4) : use === 1 ? 2 : 1 + Math.floor(rng() * 2);
        const g = Math.min(H(x, z), H(x - w / 2, z - d / 2), H(x + w / 2, z - d / 2), H(x - w / 2, z + d / 2), H(x + w / 2, z + d / 2));
        out.push(x, z, w, d, g, use, floors, rng());
      }
    }
    return { lots: Float32Array.from(out) };
  },
};
