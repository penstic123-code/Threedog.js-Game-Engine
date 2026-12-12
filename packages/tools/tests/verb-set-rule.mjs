// R69 tests (no browser): fixture items only, so a change to the real surface cannot hide a broken rule. The live surface is checked by `npm run check` itself.
import { verbProblems, docListProblems, VERBS } from '../rules/R69-one-verb-set.mjs';

export const name = 'R69 verb table: reserved verbs give back handles, unknown verbs and service removes are errors, pending rows rot';

export async function run({ check }) {
  // handle: null = not callable; ret / voidReturn as api-count reads them
  const item = (name, o = {}) => ({ group: 'engine sub-objects', decl: 'types/x.d.ts', handle: false, sig: '(name: string) => void', ret: 'void', voidReturn: true, ...o, name });
  const msgs = (items, ex = {}, pend = {}) => verbProblems(items, ex, pend).map(r => r.msg);
  const handled = o => ({ handle: true, ret: '{ remove(): void; }', voidReturn: false, ...o });
  check('a new add without remove() is an error', msgs([item('things.add')]).some(m => /things\.add \(add\) does not give back a handle/.test(m)));
  check('an on* hook without remove() is an error, with remove() it passes', msgs([item('things.onHit')]).length === 1 && !msgs([item('things.onHit', handled())]).length);
  check('[guard] define, take, watch, bind must give back a handle', ['define', 'take', 'watch', 'bind'].every(n => msgs([item('things.' + n)]).length >= 1)
    && !msgs([item('things.take', handled())]).length);
  // why a guard: register next to define is the exact drift the rule exists for; it must fail even when the function returns a handle
  check('[guard] register / create / make / put / spawn are errors even when they return a handle', ['register', 'createThing', 'makeThing', 'putThing', 'spawn'].every(n => msgs([item('things.' + n, handled())]).length === 1));
  check('spawn flagged with the verb to use instead', verbProblems([item('things.spawn', handled())])[0].fix.includes('add'));
  check('clear / forget / release / unload / dispose are errors, a listed exception passes', ['clear', 'forgetAll', 'release', 'unload', 'dispose'].every(n => msgs([item('things.' + n)]).length === 1)
    && !msgs([item('things.unload')], { 'things.unload': 'pair of load' }).length);
  check('service remove / removeX flagged, but a word that merely starts with remov is not', msgs([item('things.remove'), item('things.removeAll')]).length === 2 && !msgs([item('things.removal', { voidReturn: false, ret: 'number' })]).length);
  check('domain verbs, set and get pass whatever they return', !msgs([item('things.set'), item('things.get', { ret: 'any', voidReturn: false }), item('things.play'), item('things.flush'), item('things.canCapture', { ret: 'boolean', voidReturn: false })]).length);
  check('unknown verb: a noun leaf that returns nothing is flagged', msgs([item('things.sway')]).some(m => /'sway' is not in the verb table/.test(m)));
  check('unknown verb: a noun leaf that returns a handle is flagged', msgs([item('things.view', handled())]).some(m => /'view' is not in the verb table/.test(m)));
  check('noun query passes (returns a value)', !msgs([item('things.height', { ret: 'number', voidReturn: false }), item('things.of', { ret: 'Character', voidReturn: false })]).length);
  const def = (name, sig) => item(name, { sig, ...handled() });
  check('[guard] a define that does not take the name first is an error; with a string name first it passes',
    msgs([def('things.define', '(def: object) => { remove(): void }')]).some(m => /without taking the name first/.test(m)) && !msgs([def('things.define', '(name: string, def: object) => { remove(): void }')]).length);
  check('add family: two addX with one return type flagged, different return types pass',
    msgs([item('c.addBox', handled()), item('c.addBall', handled())]).some(m => /c\.addBox, c\.addBall are one add/.test(m))
    && !msgs([item('r.addStatic', handled()), item('r.addProvider', handled({ ret: '{ remove(): void; id: number; }' }))]).length);
  check('an exported make* is flagged, create* passes', msgs([item('makeWindow', { group: 'exports threedog' })]).some(m => /makeWindow: an exported factory/.test(m)) && !msgs([item('createWindow', { group: 'exports threedog' })]).length);
  check('not callable, or outside engine and module APIs, is not read', !msgs([item('things.add', { handle: null }), item('createThing', { group: 'exports threedog', handle: true })]).length);
  check('a listed exception passes', !msgs([item('things.register', handled())], { 'things.register': 'alias' }).length);
  check('[guard] an exception that no longer applies is an error, so the list cannot rot', msgs([item('things.add', handled())], { 'things.add': 'old' }).some(m => /no longer applies/.test(m))
    && msgs([], { 'gone.add': 'old' }).some(m => /'gone\.add' no longer applies/.test(m)));
  // PENDING: a name another task renames is a note, not an error; once the name is gone the row is an error
  const bad = [item('hud.bar', handled())];
  check('pending: a flagged name in PENDING is no error and is listed as parked', !msgs(bad, {}, { 'hud.bar': 'core 7' }).length && verbProblems(bad, {}, { 'hud.bar': 'core 7' }).pending.includes('hud.bar'));
  check('pending: a pending name that is not flagged but still exists stays quiet', !msgs([item('player.name', { handle: null })], {}, { 'player.name': 'core 2' }).length);
  check('[guard] pending rots when the name is gone: an error naming the task', msgs([item('x.add', handled())], {}, { 'hud.bar': 'core 7' }).some(m => /pending 'hud\.bar' \(core 7\) is gone/.test(m)));
  check('pending covers each name of an add family', !msgs([item('c.addBox', handled()), item('c.addBall', handled())], {}, { 'c.addBox': 'collision 4', 'c.addBall': 'collision 4' }).length);
  // why a guard: the CONVENTIONS lines are the copy an AI reads; each must name exactly the table's keys, or the two lists drift apart again (they had: 5 names vs 17)
  const verbs = { add: { reserved: true, returns: 'handle' }, play: { returns: 'any' } }, ab = { 'a.add': 'x', 'b.on': 'y' };
  const lines = (ex, res, dom) => `# x\nExceptions to the verb rules: ${ex}\nReserved verbs: ${res}\nDomain verbs: ${dom}\n`, doc = (t, ex = ab) => docListProblems(t, ex, verbs).map(r => r.msg);
  check('[guard] each CONVENTIONS verb line must name exactly its table', !doc(lines('`a.add`, `b.on`', '`add`', '`play`')).length
    && doc(lines('`a.add`', '`add`', '`play`')).some(m => /`b\.on` is missing/.test(m))
    && doc(lines('`a.add`, `b.on`', '`add`, `set`', '`play`')).some(m => /names `set`/.test(m))
    && doc(lines('`a.add`, `b.on`', '`add`', '')).some(m => /`play` is missing from the CONVENTIONS "Domain verbs"/.test(m))
    && doc('no such line').length === 3);
  check('the table: every reserved verb has a meaning and a return; define and add return handles', Object.entries(VERBS).filter(([, v]) => v.reserved).every(([, v]) => v.means && v.returns) && VERBS.define.returns === 'handle' && VERBS.add.returns === 'handle');
}
