// R47 module types (error): every engine module definition in packages/engine/modules declares a type from core/engine/moduleTypes.js (MODULE_TYPES),
// and a 'world' type module draws nothing: the files that define world modules have no scene.add( and no renderer. in code.
// Why static as well as at runtime: engine.use reads a missing type as 'rules' and throws only for an unknown one, and only for the modules a test installs; this reads them all.
// The world rule is per defining file, not per folder, because one folder may hold both halves (modules/weather: Weather.js is the state,
// weatherDraw.js the picture). Drawing for a world module goes in its drawing half, which reads the state.
// Known limits: a definition is an object literal with name: '...' and label or install (like R16); a world module that draws from a helper
// file it imports is not followed.
import { moduleDefsOf, hasProp, walk, read, codeOnly, lines, P } from './_lib.mjs';

/** the type names, read from the engine source so this rule never keeps its own copy */
function typeNames() {
  const src = read(`${P.CORE_REL}/engine/moduleTypes.js`);
  const body = src.match(/export const MODULE_TYPES = \{([\s\S]*?)\n\};/)?.[1] ?? '';
  return [...body.matchAll(/^\s+(\w+):/gm)].map(m => m[1]);
}

export default {
  id: 'R47', title: 'Every engine module declares its type; world modules draw nothing',
  run() {
    const out = [], types = typeNames();
    for (const f of walk(P.MODULES_REL)) {
      const defs = moduleDefsOf(f).filter(d => hasProp(d.node, 'label') || hasProp(d.node, 'install'));
      for (const d of defs) if (!types.includes(d.type)) out.push({ level: 'error', file: f, line: d.line,
        msg: `module ${d.name} has ${d.type ? `type '${d.type}', which is not a module type` : 'no type'}`,
        fix: `add type: '<${types.join(' | ')}>' to its definition (what it may own: core/engine/moduleTypes.js)` });
      if (!defs.some(d => d.type === 'world')) continue;
      lines(f).forEach((raw, i) => {
        const code = codeOnly(raw);
        if (/\bscene\.add\(|\brenderer\./.test(code)) out.push({ level: 'error', file: f, line: i + 1,
          msg: `a world module file draws (${code.match(/\bscene\.add\(|\brenderer\./)[0]})`,
          fix: 'a world module holds state only: draw it from a picture module that reads the state (see modules/weather/weatherDraw.js)' });
      });
    }
    return out;
  },
};
