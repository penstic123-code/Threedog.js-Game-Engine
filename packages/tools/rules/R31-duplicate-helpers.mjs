// Detection: R31 one small helper, one copy. Flags a top-level arrow helper (const fmt = (s, p) => ...) whose body appears,
// under any name, in another engine or tools file: the copies drift apart (one keeps unknown {k}, another prints "undefined"). R10 misses them (below its size).
// Level: error when every copy is in core (core shares one: e.g. fmt in validate.js), warn when a copy is in a module, tools or native (move it to core, common.js, or tools/lib).
// Scope: packages/engine/{core,modules,render,ui} + packages/tools/ + packages/native/{src,bin}, compared across packages (excluding tests/fixtures/ and templates/).
//   Not scanned: packages/native/{examples,tools}, standalone scripts (isStandaloneScript in _lib.mjs says why).
import { ts, dupFiles, parse, lineOf, P } from './_lib.mjs';

// [file under packages/engine (or repo-rel for tools), helper name, reason]
const ALLOW = [
  ['core/threads/threadPure.js', 'fmt', 'worker code: threadPure.js stays import-free'],
];

export default {
  id: 'R31', title: 'One copy of each small helper',
  run() {
    const seen = new Map();   // normalized "params => body" -> [{ file, base, isEngine, line, name }]
    const files = dupFiles();
    for (const f of files) {
      const isEngine = f.startsWith(P.ENGINE_REL + '/');
      const base = isEngine ? f.slice(P.ENGINE_REL.length + 1) : f;
      const sf = parse(f);
      for (const st of sf.statements) {
        if (!ts.isVariableStatement(st) || !(st.declarationList.flags & ts.NodeFlags.Const)) continue;
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer || !ts.isArrowFunction(d.initializer)) continue;
          const fn = d.initializer, body = fn.body.getText(sf);
          if (body.length < 20 || ALLOW.some(([file, name]) => file === base && name === d.name.text)) continue;
          const params = fn.parameters.map(p => p.getText(sf)).join(', ');
          const pStr = fn.parameters.length === 1 && !fn.getText(sf).startsWith('(') ? params : `(${params})`;
          const key = `${pStr} => ${body}`.replace(/\s+/g, ' ');
          if (!seen.has(key)) seen.set(key, []);
          seen.get(key).push({ file: f, base, isEngine, line: lineOf(d), name: d.name.text });
        }
      }
    }
    const out = [];
    for (const list of seen.values()) {
      if (new Set(list.map(x => x.file)).size < 2) continue;
      const core = list.every(x => x.isEngine && x.base.startsWith('core/'));
      for (const x of list.slice(1)) out.push({ level: core ? 'error' : 'warn', file: x.file, line: x.line,
        msg: `helper ${x.name} repeats ${list[0].name} of ${list[0].file}:${list[0].line}`, fix: 'import the one copy (core helpers: validate.js fmt, math.js; tools: packages/tools/lib/), or move it to a shared file' });
    }
    return out;
  },
};
