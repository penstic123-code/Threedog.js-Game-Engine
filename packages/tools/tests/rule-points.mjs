// Replaceable rules (ctx.rule): a rule is a plain shared point, so the module system gives it owners, conflicts, layers and cleanup; this checks the
// reader on the real Stacks: default, name, function, false, per id, sharing one rule between two readers, a bad name.
// The "no way around it" check: no module keeps its own rule registry; every ctx.rule goes through engine.mod.
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readFileSync } from 'node:fs';
import { ENGINE } from '../paths.mjs';

const { Stacks } = await import(pathToFileURL(join(ENGINE, 'core/ops/stacks.js')).href);

export const name = 'rules: ctx.rule on a shared point';

const fresh = () => { const e = { events: { emit() {} } }; e.mod = new Stacks(e); return e; };
const code = f => { try { f(); return 'no throw'; } catch (x) { return x.code; } };

export async function run({ check }) {
  {
    const e = fresh(), r = e.mod.rule('fall', 'rescue');
    check('default: the reader\'s own default, with no entry', r.decide('p', {}) === 'rescue' && r.value() === 'rescue');
    const h = e.mod('fall', { owner: 'game', set: false });
    check('false for everyone = manual', r.decide('p', {}) === false);
    h.remove();
    check('... and the default comes back', r.decide('p', {}) === 'rescue');
    e.mod('fall', { owner: 'game', id: 'boss', set: (facts, eng) => (facts.y < 0 && eng === e ? false : 'rescue') });
    check('a function per id gets (facts, engine); others keep the default', r.decide('boss', { y: -1 }) === false && r.decide('boss', { y: 1 }) === 'rescue' && r.decide('p', {}) === 'rescue');
    check('a function shows in describe() as a function', /function/.test(e.mod.describe()['fall[boss]'].how));
    check('a rule is not saved', !('fall' in e.mod._save()));
  }
  {
    const e = fresh(), a = e.mod.rule('fall', 'rescue'), b = e.mod.rule('fall', 'keep', ['keep', 'drop']);
    check('a second reader shares the point and keeps its own default', a.value() === 'rescue' && b.value() === 'keep');
    e.mod('fall', { owner: 'g', set: 'drop' });
    check('a name is checked against the reader\'s own list', b.decide(null) === 'drop' && code(() => a.decide(null)) === 'unknown-name');
    e.mod.define('n', {});
    check('a point of another shape is not a rule', code(() => e.mod.rule('n', 'x')) === 'engine-misuse');
  }
  {
    const e = fresh(), g = e.mod.rule('graph', 'humanoid');
    const data = { body: { bone: 'b' } };
    e.mod('graph', { owner: 'g', set: data });
    check('data passes through as the decision', g.decide(null) === data);
  }
  // a closed install gets an inert answer (group N review), a live one the Stacks reader: still no second registry
  check('ctx.rule is the Stacks reader, no second registry', /rule: \(n, def, names\) => \(stale\(\) \? \{[^}]*\} : this\.mod\.rule\(n, def, names\)\)/.test(readFileSync(join(ENGINE, 'core/engine/modules.js'), 'utf8')));
}
