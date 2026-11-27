// R38 module options without a JSDoc description (warning count; `threedog catalog <id>` shows "(no doc)" for them)
// The catalog takes each option's type and sentence from the metadata (metadata.mjs reads the generated api page's "Options" lines and factory JSDoc),
// so the description is written once. A module whose factory takes options and declares `params` should document every option key.
// Fix: add the options typedef (`@typedef {{ key?: type }}` with a `/** sentence */` per key, or an interface in types/*.d.ts), then `npm run map`.
import { metadata } from 'threedog/metadata';
import { lineOf, moduleOptionDefs } from './_lib.mjs';

export default {
  id: 'R38', title: 'module options without a description',
  run() {
    const out = [];
    let ok = 0;
    for (const { file, node, name, hasParams } of moduleOptionDefs()) {
      if (!hasParams) continue;
      const m = metadata.modules[name];
      if (!m?.documented) {
        out.push({ level: 'warn', file, line: lineOf(node), msg: `module ${name}: no documented options (no "Options" section on its api page)`,
          fix: 'give the factory a typed @param {XOptions} opts whose keys have /** sentence */ comments, then npm run map' });
        continue;
      }
      const bare = Object.entries(m.params ?? {}).filter(([, v]) => !v.desc).map(([k]) => k);
      if (bare.length) out.push({ level: 'warn', file, line: lineOf(node), msg: `module ${name}: ${bare.length} option(s) without a description: ${bare.join(', ')}`,
        fix: 'add a /** sentence */ above each key of the options typedef, then npm run map' });
      else ok++;
    }
    out.note = `${out.length} modules with undocumented options, ${ok} fully documented`;
    return out;
  },
};
