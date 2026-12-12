// R83 tests (no browser): fixture sources only. The live engine is checked by `npm run check` itself.
import { ts } from '../rules/_lib.mjs';
import { doorCalls } from '../rules/R83-session-doors.mjs';

export const name = 'R83 session doors: engine code calls the own doors, not the ones that join the playthrough scope';

export async function run({ check }) {
  const found = src => doorCalls(ts.createSourceFile('x.js', src, ts.ScriptTarget.Latest, true)).map(c => c.door);
  check('[guard] every public door that registers a handle is found, whatever the engine variable is called',
    found("e.input.push('a'); this.engine.ui.open('w'); e.cameras.add(r); e.particles.attach('x', o); e.gfx.decals.add(p); e.stream.addSource(p); e.audio.playSfx('s', { loop: true });").length === 7);
  check('the own doors, a one-shot sound, other attach/add calls and text are not', found("e.input.pushOwn('a'); e.cameras.addOwn(r); e.audio.playSfx('s'); e.audio.playSfxOwn('s', { loop: true }); e.stream._addSource(p); things.addSource(s); this.edits.attach(); e.lights.add(p); const t = 'e.input.push(x)'; // e.ui.open('w')").length === 0);
}
