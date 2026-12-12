// The street grid of the example town (procedural-town example): one global instance, the first kind of the chain townLayout -> district -> buildings.
// Street centre lines run every `block` metres in both directions across a square of 2 * half metres, each moved by its own random offset (ctx.rngFor per line,
// so changing the number of lines does not shift the others). Everything below reads these two arrays, so a block is always bounded by the same lines
// whichever district asks.
export default {
  name: 'townLayout',
  ship: 'pack',   // one small instance every player needs: it goes in the game's files
  params: { block: 64, half: 512, street: 8, jitter: 5 },
  run(ctx) {
    const { block, half, street, jitter } = ctx.params, n = Math.round(2 * half / block) + 1;
    // the outer lines stay on the border, so the town is exactly 2 * half wide
    const line = axis => Float32Array.from({ length: n }, (_, i) => -half + i * block + (i === 0 || i === n - 1 ? 0 : (ctx.rngFor(axis + i)() * 2 - 1) * jitter));
    return { xs: line('x'), zs: line('z'), street, half };
  },
};
