// engine.mod per-id entries of generated ids (core/ops/stacks.js dropUnmade, called by world.genRan): when a cell runs, entries on ids under it that it did not make go
// and leave the save; ids it made, ids of other cells and name-keyed points (byKey) keep theirs. The world half runs in the browser: npm test -- "gen world: a per-id mod".
import { Stacks } from '../../core/ops/stacks.js';


// Runs in Node: the page is only what the runner needs to open (not used)
export const specs = [
  {
    name: 'stacks: a generated cell that ran drops the per-id entries of ids it no longer makes, and only those',
    url: '/tests/threads/',
    async run({ check }) {
      const m = new Stacks({});
      m.define('lock', { per: true, min: 0 });
      m.define('named', { per: true, byKey: true });
      for (const id of ['yard:0,0:chest', 'yard:0,0:oldShed', 'yard:0,01:x', 'yard:1,0:x']) m('lock', { owner: 't', id, mul: 2 });
      m('named', { owner: 't', id: 'yard:0,0:oldShed', mul: 2 });
      m.dropUnmade('yard:0,0:', id => id === 'yard:0,0:chest');
      const ids = [...m.get('lock')._by.keys()].sort().join();
      check('the unmade id under the cell is gone; the made one, another cell\'s and a longer cell name stay', ids === ['yard:0,0:chest', 'yard:0,01:x', 'yard:1,0:x'].sort().join(), ids);
      check('a name-keyed point is not touched', m.get('named')._by.has('yard:0,0:oldShed'));
      check('the dropped entry is not saved', !JSON.stringify(m._save().lock).includes('oldShed'));
    },
  },
];
