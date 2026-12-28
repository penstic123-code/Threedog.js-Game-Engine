// R74 no alias methods (error): a public method or getter whose whole body forwards to another public member says the same thing twice, and an AI then
// picks either name at random (the redesign removed the forwards of terrain / vegetation to their draw modules and of Engine to its services for that reason).
//   Flagged, in classes under core/ and modules/: a method or getter that is public (no `_` / `#` name, no `private`, no @internal) and whose body is one
//   `return this.<path>(args)` with the arguments passed on as they came (same names, same order, a rest parameter spread), or one `return this.<path>`.
//   The target must itself be public: a sibling public method / getter of the same class (`this.of(x)`), or the engine's public tree (`this.engine.audio.running`).
//   Not flagged: a target with a private segment (`this._x.y()`, `this.#x`), and a delegate to a part the class is built from (`this.bag.add(x)`, `this.records.get(id)`):
//   the class is the one public door to that part, which is composition, not a second name for a public thing. A body that adds anything
//   (a default, a second call, a conversion, a check) is not a forward.
// Known limit: only the one-statement shape is read; a forward through a local variable or an arrow is not seen. A method that must stay a forward
// (the JS word of a platform interface) goes into EXCEPTIONS below with the reason; one that is no longer a forward is an error too.
import { ts, parse, visit, lineOf, walk, P } from './_lib.mjs';

/** 'File.js Class.member' -> why it is a forward on purpose */
export const EXCEPTIONS = {};

const isPrivateName = n => !n || /^[_#]/.test(n);
const pathOf = e => {   // this.a.b.c -> ['a','b','c'], else null
  const out = [];
  while (ts.isPropertyAccessExpression(e)) { out.unshift(e.name.text); e = e.expression; }
  return e.kind === ts.SyntaxKind.ThisKeyword && out.length ? out : null;
};
const internal = n => ts.getJSDocTags(n).some(t => t.tagName.text === 'internal');

/** Forwarding members of one parsed file: [{ name, line }] */
export function forwardsIn(sf) {
  const found = [];
  visit(sf, n => {
    if (!ts.isClassLike(n)) return;
    const cls = n.name?.text ?? '(class)';
    const siblings = new Set(n.members.filter(x => (ts.isMethodDeclaration(x) || ts.isGetAccessorDeclaration(x)) && x.name && ts.isIdentifier(x.name) && !isPrivateName(x.name.text) && !internal(x)).map(x => x.name.text));
    for (const m of n.members) {
      if (!(ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m)) || !m.body || !m.name || !(ts.isIdentifier(m.name))) continue;
      if (isPrivateName(m.name.text) || internal(m) || m.modifiers?.some(x => x.kind === ts.SyntaxKind.PrivateKeyword || x.kind === ts.SyntaxKind.StaticKeyword)) continue;
      if (m.body.statements.length !== 1 || !ts.isReturnStatement(m.body.statements[0]) || !m.body.statements[0].expression) continue;
      let e = m.body.statements[0].expression;
      if (ts.isAwaitExpression(e)) e = e.expression;
      let path;
      if (ts.isCallExpression(e)) {
        path = pathOf(e.expression);
        const params = m.parameters.map(p => !p.initializer && ts.isIdentifier(p.name) ? { n: p.name.text, rest: !!p.dotDotDotToken } : null);
        if (!path || params.includes(null) || e.arguments.length !== params.length) continue;
        if (!e.arguments.every((a, i) => params[i].rest ? ts.isSpreadElement(a) && a.expression.getText() === params[i].n : ts.isIdentifier(a) && a.text === params[i].n)) continue;
      } else if (ts.isGetAccessorDeclaration(m)) path = pathOf(e);
      if (!path || path.some(isPrivateName)) continue;
      if (!(path.length === 1 ? siblings.has(path[0]) : path[0] === 'engine')) continue;
      found.push({ name: `${cls}.${m.name.text}`, to: path.join('.'), line: lineOf(m) });
    }
  });
  return found;
}

export default {
  id: 'R74', title: 'No alias: a public member does not only forward to another public member', game: false,
  async run() {
    const out = [], used = new Set();
    for (const file of [...walk(`${P.ENGINE_REL}/core`), ...walk(P.MODULES_REL)]) {
      if (/[.]generated[.]js$|\/tests\//.test(file)) continue;
      for (const f of forwardsIn(parse(file))) {
        const key = `${file.split('/').pop()} ${f.name}`;
        if (key in EXCEPTIONS) { used.add(key); continue; }
        out.push({ level: 'error', file, line: f.line, msg: `${f.name} only forwards to this.${f.to}: two public names for one thing`, fix: `delete ${f.name.split('.').pop()} and let callers use this.${f.to} (no alias left behind); if it must stay, add it to EXCEPTIONS in R74 with the reason` });
      }
    }
    for (const k of Object.keys(EXCEPTIONS)) if (!used.has(k)) out.push({ level: 'error', file: 'packages/tools/rules/R74-no-aliases.mjs', line: 1, msg: `EXCEPTIONS lists '${k}', which is no longer a forward`, fix: 'delete the line' });
    return out;
  },
};
