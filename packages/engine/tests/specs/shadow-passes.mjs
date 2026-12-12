// Shadow-map redraws per frame with ao off / on (tests/shadow-passes/main.js).
export const specs = [
  {
    serial: true,   // frame times: runs alone, not beside other pages
    name: 'shadow passes per frame: once with ao on, requested redraws still drawn',
    url: '/tests/shadow-passes/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.shadowPasses());
      console.log('  shadow passes numbers:', JSON.stringify(r));
      const x = r.webgpu;
      check(`${x.backend}: without post the shadow map is redrawn once a frame (${x.off.perFrame})`, x.off.perFrame === 1, JSON.stringify(x.off));
      check(`with ao on still once a frame (${x.ao.perFrame}; frame ${x.off.ms} -> ${x.ao.ms} ms)`, x.ao.perFrame === 1, JSON.stringify(x.ao));
      check(`a redraw requested every third frame with ao on is drawn each time (${x.every3.redraws} of ${x.every3.frames / 3})`,
        x.every3.redraws === x.every3.frames / 3, JSON.stringify(x.every3));
    },
  },
];
