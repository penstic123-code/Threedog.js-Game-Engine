// What `threedog how --card` prints is checked against a live engine: a card is the first thing an AI copies from, and a card built from a guessed name reads as true
// (engine.vegetation-draw, "npcs: nothing to install"). Every card goes through here, so a new module or group is covered without a list to keep.
import { fileURLToPath } from 'node:url';
import { capabilityCards } from '@threedog/tools/how-browse';

const DOCS = fileURLToPath(new URL('../../docs/', import.meta.url));

export const specs = [
  {
    name: '[guard] how cards: every Use line names a real member and every Install line is true',
    url: '/tests/review3-docs/index.html',
    timeout: 120000,
    async run({ check, page }) {
      const all = capabilityCards(DOCS).filter(c => c.kind !== 'recipe');
      // Requires prints calls without imports. Resolve each through its own
      // module's canonical target, including factories providing multiple slots.
      const owners = Object.fromEntries(all.filter(c => c.kind === 'module').map(({ entry: { factory } }) => [factory.name, factory.from]));
      const cards = all.map(({ id, kind, use, install, requires, create, entry }) => ({ id, kind, use, install, requires, create, expected: entry.factory?.name }));
      check('there are module and group cards', ['module', 'group'].every(k => cards.some(c => c.kind === k)), String(cards.length));
      const bad = await page.evaluate(async ({ cards, owners }) => {
        const TD = window.TD, out = [];
        const canvas = document.body.appendChild(document.createElement('canvas'));
        let n = 0;
        const fresh = () => TD.createEngine({ canvas, ui: { loading: false }, urlState: false, pixelRatio: 1, adaptiveResolution: false, saveKey: `how-card-${++n}` });
        const dependency = text => {
          const call = /^(\w+)\(\)$/.exec(text)?.[1];
          if (!Object.hasOwn(owners, call)) throw new Error(`unknown required module ${text}`);
          return window.cardFactory(owners[call], call)();
        };
        // `a.b()` is a function on engine.a, `a.b` or `engine.a` is a member; a dash or an unknown name is what this test exists to catch
        const real = (e, word) => {
          const path = word.replace(/^engine\./, '').replace(/\(\)$/, '').split('.');
          if (path.some(k => !/^\w+$/.test(k))) return false;
          // an optional module not installed reads as a named dev error (module-missing): the member exists, the module is just not in this engine
          const read = (o, k) => { try { return o?.[k]; } catch (err) { if (err.code === 'module-missing') return Symbol.for('missing-module'); throw err; } };
          const owner = path.slice(0, -1).reduce(read, e), last = path.at(-1), v = path.length > 1 ? read(owner, last) : e[last];
          if (v === Symbol.for('missing-module')) return true;
          // a member that is still null (engine.players.local.character, engine.dev.error) has no methods to read yet, so only its own name can be checked here
          if (path.length > 1 && owner == null && e[path[0]] === null) return true;
          return word.endsWith('()') ? typeof v === 'function' : path.length > 1 ? v !== undefined : last in e;
        };
        for (const c of cards) {
          const e = fresh(), say = msg => out.push(`${c.id}: ${msg}`), freeCard = !c.expected && c.install === 'in every engine, nothing to install';
          try {
            if (!freeCard) {
              const match = /^import \{ (\w+) \} from '([^']+)'; engine\.use\(\1\((?:\{ ([\w, ]+) \})?\)\)$/.exec(c.install);
              if (!match) throw new Error(`invalid Install line: ${c.install}`);
              const [, call, from, wanted] = match;
              if (c.expected && call !== c.expected) say(`Install calls ${call}, expected ${c.expected}`);
              const factory = window.cardFactory(from, call);
              if (from !== owners[call]) say(`Install imports ${call} from ${from}, expected ${owners[call]}`);
              // what the line says the game must pass: values only this test needs, and an option nobody filled in here fails the install below
              const fill = { pick: 'nearest', role: 'host', transport: TD.fakeNetwork().connect() }, given = Object.fromEntries((wanted?.split(', ') ?? []).map(k => [k, fill[k]]));
              if (/^\w+$/.test(c.id) && c.kind === 'group' && e[c.id] != null) say(`Install says to install something, but a bare engine has engine.${c.id}`);
              const need = c.requires === 'none' ? [] : c.requires.split(', ').flatMap(dependency);
              e.use(...need, ...[factory(wanted ? given : undefined)].flat());
            } else if (!(c.id in e)) say('says "in every engine", a bare engine has no such member');
            for (const word of (c.use ?? '').split(', ').filter(Boolean)) if (!real(e, word)) say(`Use names ${word}, which is not there`);
            if (c.create) {
              if (e[c.id] != null) say(`Create says engine.${c.id} waits, it is there after install`);
              const fn = /(engine\.\S+)\(\) runs/.exec(c.create)?.[1];
              if (!fn || !real(e, fn + '()')) say(`Create names ${fn}, which is not there`);
            }
          } catch (err) { say(`the install line threw: ${String(err?.message ?? err).split('\n')[0].slice(0, 160)}`); }
          try { e.dispose({ keepContext: true }); } catch { /* the next card gets a new engine either way */ }
        }
        return out;
      }, { cards, owners });
      check('every card holds on a live engine', !bad.length, bad.join(' | '));
    },
  },
];
