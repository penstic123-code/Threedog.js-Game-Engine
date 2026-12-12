// The fog's sky cover (modules/fog/skyCover.js): the share of sky the air at a point sees, read per world position on a ground with an off-centre roof slab (tests/sky-cover).
export const specs = [
  {
    // 不许绕开: air under a roof must see (almost) no sky and air in the open all of it; a flipped or shifted height map would put the dark patch elsewhere
    name: '[guard] sky cover: the share is ~0 under a roof, ~1 beside it and in the open, at the roof\'s own place (not mirrored)',
    url: '/tests/sky-cover/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.skyCoverRun());
      console.log('  sky cover numbers:', JSON.stringify(r));
      const j = JSON.stringify(r);
      check('the map was drawn', r.on.draws >= 1, j);
      check(`under the roof's centre the share is ${r.underRoof} (under 0.15)`, r.underRoof < 0.15, j);
      check(`near the roof's edge under it ${r.roofEdgeIn} (under 0.3)`, r.roofEdgeIn < 0.3, j);
      check(`in the open ${r.outsideLeft} / ${r.outsideFar} / past the roof's z edge ${r.beyondRoofZ} (over 0.7)`, r.outsideLeft > 0.7 && r.outsideFar > 0.7 && r.beyondRoofZ > 0.5, j);
      check(`mirrored in x ${r.mirrorX} and z ${r.mirrorZ} the roof is not there (over 0.7)`, r.mirrorX > 0.7 && r.mirrorZ > 0.7, j);
    },
  },
];
