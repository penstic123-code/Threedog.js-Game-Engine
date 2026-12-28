// R44 an engine module without a describe hook
// Why: engine.describe() is how an AI checks a module did its job without a screenshot ("is the music playing", "how many bodies sleep").
// A module that reports nothing is a blind spot: the AI has to guess or read three.js objects. So every module definition in packages/engine/modules
// (an object literal with name: '...' and install) carries `describe`, a compact state the AI needs to verify behaviour (core/inspect/Describe.js header).
// Error, not warning: a new module without one is caught at once instead of piling up like the old list did.
import { ts, moduleDefs, moduleDefsIn, hasProp } from './_lib.mjs';

const missingDescribe = d => hasProp(d.node, 'install') && !hasProp(d.node, 'describe');
export const scanText = (text, file = 'mod.js') =>
  moduleDefsIn(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)).filter(missingDescribe).map(m => m.name);

export default {
  id: 'R44', title: 'engine module without a describe hook',
  run() {
    const out = moduleDefs().filter(missingDescribe).map(({ name, file, line }) => ({
      level: 'error', file, line, msg: `module ${name} has no describe hook: engine.describe() says nothing about it`,
      fix: 'add describe(e, ctx) { return { ...compact state an AI checks... }; } to the definition (see core/inspect/Describe.js)',
    }));
    out.note = `${out.length} modules without describe`;
    return out;
  },
};
