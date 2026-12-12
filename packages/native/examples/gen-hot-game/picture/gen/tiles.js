// A one-kind generator for the native hot swap check: the number of points per cell comes from a helper file.
import { POINTS } from '../lib/count.js';

export default {
  name: 'tiles',
  cell: 64,
  run(ctx) {
    const xs = new Float32Array(POINTS);
    for (let i = 0; i < POINTS; i++) xs[i] = ctx.cell.x0 + ctx.rngFor('p' + i)() * ctx.cell.size;
    return { xs };
  },
};
