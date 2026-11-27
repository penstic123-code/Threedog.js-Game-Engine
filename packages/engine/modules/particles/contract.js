// What any particles module must provide (fields: see gameplay/inventory.contract.js; shared check: @threedog/tools/contract).
// Content's `{ particles: { name, at, count } }` run calls emit; games define effects, attach emitters and read counts. Nothing is saved:
// particles are presentation, so a replacement only has to answer these calls.
export default {
  name: 'particles',
  describe: true,
  api: ['define', 'emit', 'attach', 'count'],
  options: {},
  saves: {},
  probe: {
    state: null,
    emits: [],
    setup: [['define', 'spark', { max: 8 }], ['emit', 'spark', { x: 0, y: 0, z: 0 }, { count: 3 }]],
  },
  ops: [],
  events: [],
};
