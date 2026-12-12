// R37 module options without a params schema (error): readParams is the one validator of module options
// A module definition (an object literal with name: '...' and install) built by a factory that takes an options parameter (opts / options / all)
// should carry `params` (a readParams schema), so engine.dev.catalog(name) shows the options and their defaults and a misspelled one throws in dev.
// Error: every module is on params now, so a new factory that falls back to a hand-written checkOptions key list is caught at once. Fix: `readParams(name, PARAMS, opts)` at the top of the factory
// and `params: PARAMS, options: opts` on the definition (keysSchema(KEYS) is the quick form when the values take several shapes).
import { lineOf, moduleOptionDefs } from './_lib.mjs';

export default {
  id: 'R37', title: 'module options without a params schema',
  run() {
    const out = [];
    let withParams = 0;
    for (const { file, node, name, hasParams } of moduleOptionDefs()) {
      if (hasParams) { withParams++; continue; }
      out.push({ level: 'error', file, line: lineOf(node), msg: `module ${name} takes options but has no params schema (engine.dev.catalog shows none)`,
        fix: "readParams(name, PARAMS, opts) at the top of the factory and `params: PARAMS, options: opts` on the definition (keysSchema(KEYS) is the quick form)" });
    }
    out.note = `${out.length} modules still without params, ${withParams} with`;
    return out;
  },
};
