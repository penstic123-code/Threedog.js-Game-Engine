// What any interactions module must provide (fields: see inventory.contract.js; shared check: @threedog/tools/contract).
// The prompt UI part and the pick rule are replaceable without replacing the module (pick: fn, engine.ui parts).
export default {
  name: 'interactions',
  api: ['pick'],
  ops: ['interaction.use'],
  events: ['interaction:hold', 'interaction:interrupt'],
  saves: {},   // the state is on the world records (interact.spent), saved with them
  describe: true,
  options: { pick: 'nearest' },   // the probe needs no key (the game binds it in real use)
  probe: {
    setup: [],
    emits: [],
    state: null,
  },
};
