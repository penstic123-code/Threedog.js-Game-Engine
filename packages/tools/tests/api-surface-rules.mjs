// R73 to R78 (no browser): fixtures only, so a change to the real surface cannot hide a broken rule. The live surface is checked by `npm run check` itself.
import { topProblems } from '../rules/R73-top-level-names.mjs';
import { forwardsIn } from '../rules/R74-no-aliases.mjs';
import { leafProblems } from '../rules/R75-same-leaf-signature.mjs';
import { mountProblems, engineWrites } from '../rules/R76-module-mount.mjs';
import { devProblems } from '../rules/R77-dev-under-dev.mjs';
import { limitProblems, strayTools } from '../rules/R78-cli-mcp-limit.mjs';
import { ts } from '../rules/_lib.mjs';

export const name = 'R73-R78 API surface rules: top-level names, aliases, same leaf, mount, @dev, CLI limit';

const src = text => ts.createSourceFile('x.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

export async function run({ check }) {
  // R73
  const mem = (name, sig = 'X') => ({ group: 'engine members', name, sig });
  const table = { a: 'x', b: 'x', c: 'x' };
  check('R73: listed names within the limits pass', !topProblems([mem('a'), mem('b'), mem('c', '?X')], table, 2, 3).length);
  check('R73: [guard] a name with no line in TOP is an error', topProblems([mem('a'), mem('z')], table, 9, 9).some(r => /engine\.z has no line/.test(r.msg)));
  check('R73: [guard] a listed name that is gone is an error (the list cannot rot)', topProblems([mem('a')], table, 9, 9).some(r => /'b'.*no longer/.test(r.msg)));
  check('R73: kernel limit counts only non-optional members, the total counts all', topProblems([mem('a'), mem('b'), mem('c')], table, 2, 9).some(r => /kernel/.test(r.msg))
    && !topProblems([mem('a'), mem('b'), mem('c', '?X')], table, 2, 9).length && topProblems([mem('a'), mem('b'), mem('c', '?X')], table, 9, 2).some(r => /every module/.test(r.msg)));
  // R74
  const fw = text => forwardsIn(src(text)).map(f => f.name);
  check('R74: a method that only forwards to a sibling public method is an alias', fw('class A { of(x) { return this.get(x); } get(x) { return 1; } }').join() === 'A.of');
  check('R74: a getter that returns a sibling getter is an alias', fw('class A { get a() { return this.b; } get b() { return 1; } }').join() === 'A.a');
  check('R74: [guard] a private target, a changed argument, a default or a second statement is not an alias',
    !fw('class A { a(x) { return this._b(x); } _b(x) {} }').length && !fw('class A { a(x) { return this.b(x + 1); } b(x) {} }').length
    && !fw('class A { a(x = 1) { return this.b(1); } b(x) {} }').length && !fw('class A { a(x) { this.n++; return this.b(x); } b(x) {} }').length);
  check('R74: a delegate to a part the class is built from is composition, not an alias', !fw('class A { add(x) { return this.bag.add(x); } }').length);
  check('R74: forwarding a parameter with a default still provides behavior',
    !fw("class A { load(slot = 'auto') { return this.engine.saves.load(slot); } }").length);
  // R75
  const fn = (name, sig, group = 'engine sub-objects') => ({ group, name, sig, handle: false });
  check('R75: same leaf and same signature on two names is an error', leafProblems([fn('a.go', '() => void'), fn('b.go', '() => void')], {}).some(r => /'go'.*a\.go, b\.go/.test(r.msg)));
  check('R75: a different signature, a non-callable item or another group is fine', !leafProblems([fn('a.go', '() => void'), fn('b.go', '(x: number) => void'), { ...fn('a.n', 'number'), handle: null }, { ...fn('b.n', 'number'), handle: null }, fn('c.go', '() => void', 'exports threedog')], {}).length);
  check('R75: [guard] a listed pair passes, a stale entry is an error', !leafProblems([fn('a.go', '() => void'), fn('b.go', '() => void')], { 'a.go,b.go': 'why' }).length
    && leafProblems([fn('a.go', '() => void')], { 'a.go,b.go': 'old' }).some(r => /no longer applies/.test(r.msg)));
  // R76
  const mod = (name, type, mount) => ({ name, type, mount });
  const mp = (mods, ex = {}) => mountProblems(mods, ex).map(r => r.msg);
  check('R76: a picture module needs a mount, a mounted one passes', mp([mod('s', 'picture')]).some(m => /no mount/.test(m)) && !mp([mod('s', 'picture', 'gfx.s'), mod('m', 'picture', 'audio.m'), mod('r', 'rules')]).length);
  check('R76: [guard] mount outside gfx / audio, or on a module that is not a picture module, is an error', mp([mod('s', 'picture', 'ui.s')]).length === 1 && mp([mod('q', 'rules', 'gfx.q')]).some(m => /for picture modules/.test(m)));
  check('R76: a listed picture module without mount passes, a stale entry is an error', !mp([mod('c', 'picture')], { c: 'why' }).length && mp([mod('c', 'picture', 'gfx.c')], { c: 'old' }).some(m => /no longer/.test(m)));
  check('R76: a dev mount is fine on any module type', !mp([mod('d', 'ui', 'dev.panel')]).length);
  const members = new Set(['npcs', 'camera2']);
  check('R76: assigning an engine member from module code is found; a local `e.x =` is not', engineWrites(src('e.npcs = api; engine.camera2 = p; e.since = 0; e.npcs.x = 1;'), members).map(w => w.member).join() === 'npcs,camera2');
  check('R76: assigning into a mount namespace (`e.dev.panel =`, `e.gfx.sky =`) is found as `dev.panel` / `gfx.sky`', engineWrites(src('e.dev.panel = d; engine.gfx.sky = s; e.other.x = 1; e.dev.panel.x = 2;'), members).map(w => w.member).join() === 'dev.panel,gfx.sky');
  // R77
  const dv = (name, dev) => ({ group: 'engine sub-objects', name, decl: 'types/x.d.ts', dev });
  check('R77: a @dev member outside dev is an error, under dev or untagged passes', devProblems([dv('level.peek', true)]).length === 1 && !devProblems([dv('dev.peek', true), dv('level.peek', false), { ...dv('x.y', true), group: 'error codes' }]).length);
  // R78
  const cli = new Set(['a', 'b', 'picture', 'lib']);
  check('R78: more commands than the limit is an error', limitProblems(cli, {}, 3).some(r => /limit is 3/.test(r.msg)) && !limitProblems(cli, {}, 4).length);
  check('R78: a tool must be a command, or a command plus a sub-word', !strayTools({ a: {}, picture_compare: { cmd: 'picture-compare' }, lib_list: {}, x: { cmd: 'b' } }, cli).length
    && strayTools({ a: {}, ghost: {} }, cli).join() === 'ghost');
}
