// Temporal antialiasing is one algorithm at every render scale (post-effects temporalAA is three's TAAUNode; at scale 1 it is TAAU at 1:1). The page compares TAAU at 1:1
// with TRAA on one scene (the old code used TRAA there), then runs the real effect across scale 1: its stage is not rebuilt when the scale crosses 1.
export const specs = [
  {
    name: '[guard] temporalAA at scale 1 is TAAU: as good as TRAA at 1:1, and crossing scale 1 does not rebuild it',
    url: '/tests/post-taau/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.run()), c = await ev(() => window.cross());
      const J = JSON.stringify;
      check('the same picture: mean luma within 2%, mean absolute difference under 0.01 (still and moving)', Math.abs(r.meanLuma.taau - r.meanLuma.traa) < 0.02 * r.meanLuma.traa && r.diffStill < 0.01 && r.diffMoving < 0.01, J(r));
      // antialiased edge pixels (strictly between black and white): TAAU at 1:1 smooths at least as much as TRAA
      check('TAAU antialiases the edges as TRAA does (grey edge pixels not fewer than 80%)', r.taau.still.grey >= 0.8 * r.traa.still.grey && r.taau.moving.grey >= 0.8 * r.traa.moving.grey, J(r));
      check('crossing scale 1: the temporalAA stage is built and kept, and the scene stays drawn', c.built && c.keptBelow && c.keptBack && c.lit > 500, J(c));
      check('a velocity effect of the game before temporalAA does not decide who upscales: still TAAU', c.how === 'taau', J(c));
    },
  },
];
