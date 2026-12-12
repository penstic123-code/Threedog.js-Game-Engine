// One generator kind, so a packed game builds virtual:threedog-gen through the runtime's hook outside the repo (pack-roundtrip-check): a cell gets a few seeded points.
export default {
  name: 'points',
  cell: 32,
  run(ctx) {
    const xs = new Float32Array(3);
    for (let i = 0; i < xs.length; i++) xs[i] = ctx.cell.x0 + ctx.rngFor('p' + i)() * ctx.cell.size;
    return { xs };
  },
};
