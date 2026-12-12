// A one-kind generator for the native gen check: each cell gets a few seeded points.
export default {
  name: 'tiles',
  cell: 64,
  run(ctx) {
    const n = 4, xs = new Float32Array(n);
    for (let i = 0; i < n; i++) xs[i] = ctx.cell.x0 + ctx.rngFor('p' + i)() * ctx.cell.size;
    return { cx: ctx.cell.cx, cz: ctx.cell.cz, xs };
  },
};
