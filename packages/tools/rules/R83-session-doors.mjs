// Detection: R83 engine code does not call the public doors that register a handle in the playthrough's scope (error).
// Why: a handle made through a public door in play (input.push, ui.open, cameras.add, a looping audio.playSfx, particles.attach, decals.add, stream.addSource)
// joins session scope and is removed by the next load. For the game that is right (a window it opened ends with the playthrough). For an engine module it is
// wrong: a cutscene's input lock or a ride's camera would be torn down under it by a quick load. The engine's own holds use the doors that adopt nothing:
// input.pushOwn, cameras.addOwn, audio.playSfxOwn, stream._addSource (design: docs/plans/done/2026-12-08-session-teardown-design.md §4.5; scope: core/saves/session.js).
// Flags, in packages/engine/{core,modules}: a call whose callee ends in `input.push`, `ui.open`, `cameras.add`, `particles.attach`, `decals.add`, `stream.addSource`,
// or `.playSfx(..., { loop })` (a one-shot sound adopts nothing). Found in the syntax tree: comments and strings do not count.
// Allowed on purpose: `// session-scope: <why>` on the line or the whole-line comment above, for a window or hold that really belongs to the playthrough
// (the inventory and settings windows the player opens). There is no internal door for ui.open yet, so those carry the tag.
// Known limit: found by the callee's spelling, so an alias (`const open = e.ui.open`) passes; whether the call runs in play or in boot is not decided (boot adopts nothing, so a tag is the cheap answer).
import { ts, parse, visit, engineFiles, lineOf, lineTag, P } from './_lib.mjs';

const TAG = 'session-scope';
const DOORS = [
  { re: /(^|\.)input\.push$/, own: 'input.pushOwn' },
  { re: /(^|\.)ui\.open$/, own: 'a window of your own through its part (no internal ui door yet: tag the line `// session-scope: why` when the window belongs to the playthrough)' },
  { re: /(^|\.)cameras\.add$/, own: 'cameras.addOwn' },
  { re: /(^|\.)particles\.attach$/, own: 'the emitter handle through ctx.track' },
  { re: /(^|\.)decals\.add$/, own: 'the handle through ctx.track' },
  { re: /(^|\.)stream\.addSource$/, own: 'stream._addSource' },
];

/** Public session-registering doors called in one source file: [{ node, door, own }] */
export function doorCalls(sf) {
  const out = [];
  visit(sf, n => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const callee = n.expression.getText(sf).replace(/\s+/g, '');
    for (const d of DOORS) if (d.re.test(callee)) out.push({ node: n, door: callee.split('.').slice(-2).join('.'), own: d.own });
    // only a loop is registered: any `x.playSfx(name, { loop: ... })`
    if (n.expression.name.text === 'playSfx' && n.arguments.some(a => ts.isObjectLiteralExpression(a) && a.properties.some(p => p.name?.getText(sf) === 'loop'))) {
      out.push({ node: n, door: 'audio.playSfx({ loop })', own: 'audio.playSfxOwn' });
    }
  });
  return out;
}

export default {
  id: 'R83', title: 'Engine code uses the own doors, not the ones that join the playthrough scope',
  run() {
    const out = [];
    for (const f of engineFiles()) {
      const base = f.slice(P.ENGINE_REL.length + 1);
      if (!/^(core|modules)\//.test(base) || /\.generated\.js$/.test(f)) continue;
      for (const c of doorCalls(parse(f))) {
        const line = lineOf(c.node);
        if (lineTag(f, line, [TAG])) continue;
        out.push({ level: 'error', file: f, line, msg: `${c.door}() joins the playthrough scope: a load removes what it made`, fix: `use ${c.own}; or tag the line \`// ${TAG}: why\` when it should end with the playthrough` });
      }
    }
    return out;
  },
};
