// Detection: R85 a generator module (virtual:threedog-gen files and the project files they import, the same list as R84) does not compare, floor or round the result of a transcendental
// function (error). Flagged: Math.sin / cos / tan / asin / acos / atan / atan2 / sinh / cosh / tanh / asinh / acosh / atanh / exp / expm1 / log / log2 / log10 / log1p / pow / cbrt / hypot and
// the `**` operator, when their value (or a `const x = <that>` variable read in the same function) is an operand of < > <= >= == != === !== or the argument of Math.floor / ceil / round / trunc.
// Why: the last digit of these functions differs between JS engines and between a browser and native. A stable id and every discrete choice (is there a lot here, is it a door) must come from
// integer arithmetic, mulberry32 (ctx.rng / ctx.rngFor) and the upstream outputs, or a save made in one browser hangs its changes on the wrong houses in another (design: procedural world §4.4).
// Not flagged: a transcendental value that only ends up in a position, a size or a colour (a float output may differ in the last digit; a hash of it does not matter to an id). Math.sqrt, abs,
// min, max, floor of plain arithmetic, `Math.imul` are exact on every engine.
// Allowed on purpose: `// float-ok: <why>` on the line or the whole-line comment above, for a threshold that cannot change an id (a rounding of a size for a mesh).
// A `const` set from a tainted name is tainted too (followed until nothing new). Known limit: only same-file names; a value passed through a function argument or an object field is not followed.
import { ts, parse, visit, lineOf, lineTag } from './_lib.mjs';
import { genFiles } from './R84-gen-determinism.mjs';

const TRANSCENDENTAL = new Set(['sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'sinh', 'cosh', 'tanh', 'asinh', 'acosh', 'atanh', 'exp', 'expm1', 'log', 'log2', 'log10', 'log1p', 'pow', 'cbrt', 'hypot']);
const DISCRETE = new Set(['floor', 'ceil', 'round', 'trunc']);
const COMPARE = new Set([ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken]);
const FIX = 'decide ids and discrete choices from integers, ctx.rng() / ctx.rngFor(stableId) and upstream outputs; use the transcendental value only for positions and sizes (or tag a harmless threshold // float-ok: why)';

const isTrans = n => (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Math' && TRANSCENDENTAL.has(n.expression.name.text))
  || (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.AsteriskAsteriskToken);
const hasTrans = n => { let hit = false; visit(n, c => { if (isTrans(c)) hit = true; }); return hit; };
const isDiscrete = n => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === 'Math' && DISCRETE.has(n.expression.name.text);

/** Violations in one parsed source: [{ line, what }] (unit tests call it on a text) */
export function scanSource(sf) {
  if (!hasTrans(sf)) return [];
  // Bind only this file. A property or another block's local can have the same spelling.
  const options = { allowJs: true, noLib: true, noResolve: true, types: [] };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = () => sf;
  const checker = ts.createProgram([sf.fileName], options, host).getTypeChecker(), tainted = new Set();
  const reads = n => hasTrans(n) || (() => { let hit = null; visit(n, c => {
    if (ts.isIdentifier(c) && tainted.has(checker.getSymbolAtLocation(c))) hit = c.text;
  }); return hit; })();
  for (let grew = true; grew;) {
    grew = false;
    visit(sf, n => {
      if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
      const symbol = checker.getSymbolAtLocation(n.name);
      if (symbol && !tainted.has(symbol) && reads(n.initializer)) { tainted.add(symbol); grew = true; }
    });
  }
  const out = [];
  visit(sf, n => {
    if (ts.isBinaryExpression(n) && COMPARE.has(n.operatorToken.kind)) {
      const side = [n.left, n.right].find(reads);
      if (side) out.push({ line: lineOf(n), what: `a comparison on ${hasTrans(side) ? 'a transcendental result' : `'${reads(side)}', set from one`}` });
    } else if (isDiscrete(n) && n.arguments.some(reads)) out.push({ line: lineOf(n), what: `Math.${n.expression.name.text} of a transcendental result` });
  });
  return out;
}
/** The findings in a piece of generator text (tests) */
export const scanText = text => scanSource(ts.createSourceFile('gen.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS));

export default {
  id: 'R85', title: 'Generator modules decide ids and discrete choices without transcendental-function thresholds',
  run({ dirs } = {}) {   // dirs: tests point it at a temporary game
    const out = [];
    for (const f of genFiles(dirs)) for (const hit of scanSource(parse(f)))
      if (!lineTag(f, hit.line, ['float-ok'])) out.push({ level: 'error', file: f, line: hit.line, msg: `generator code has ${hit.what}: the last digit differs between JS engines, so an id or a choice decided here can differ between browsers`, fix: FIX });
    return out;
  },
};
