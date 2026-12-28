// Detection: R28 no silent catch or catch that only logs. A catch block (or .catch handler) that is empty without explanation or whose whole body is one
// console.error / console.warn / console.log call hides a gameplay failure in dev: the game runs on half-updated and tests pass.
// Engine code reports through reportError (errors.js: frozen with engine.dev.error in dev, once in release), warnOnce, or handles the failure (returns false, retries, falls back) and says so.
// Flags: uncommented empty `catch {}`, an empty `.catch(() => {})` handler with no comment, and single-line or multi-line `catch (x) { console.error/warn/log(...); }` / `.catch(x => console.error/warn/log(...))`
// in packages/engine/{core,modules,render,ui}. Allowlist tags: // r28-ignore, // expected, // silent-ok (or a /* comment */ inside an empty catch block).
// Level: error in core (fixed there), warn elsewhere (modules still have some; fix them, then raise to error).
import { ts, engineFiles, parse, visit, lineOf, lineTag, P } from './_lib.mjs';
import { comments } from './_tokens.mjs';

const TAGS = ['r28-ignore', 'expected', 'silent-ok'];
// [file under packages/engine, reason]
const ALLOW = [
  ['core/base/Events.js', 'fallback when the bus has no onError (an Events built without an engine); the engine always passes reportListenerError'],
];
const CONSOLE_LOG_FN = new Set(['error', 'warn', 'log']);
const R28_FIX = 'gameplay failure: reportError(engine, err, where); a warning said once: warnOnce(coded(code, text)); or handle it (return false, fall back) and comment why';

function consoleCallKind(expr) {
  if (!expr || !ts.isCallExpression(expr)) return null;
  const callee = expr.expression;
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === 'console' && CONSOLE_LOG_FN.has(callee.name.text)) {
    return `console.${callee.name.text}`;
  }
  return null;
}

function onlyLogStatement(block) {
  if (!block || block.statements.length !== 1) return null;
  const st = block.statements[0];
  return ts.isExpressionStatement(st) ? consoleCallKind(st.expression) : null;
}

// A comment explaining a previous .then belongs to that step. Start at the handler name.
export function promiseCatches(sf) {
  const out = [], starts = sf.getLineStarts();
  let spans;
  visit(sf, node => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression) || node.expression.name.text !== 'catch') return;
    const arg = node.arguments[0];
    if (!arg || !(ts.isArrowFunction(arg) || ts.isFunctionExpression(arg))) return;
    const block = ts.isBlock(arg.body);
    const fn = block ? onlyLogStatement(arg.body) : consoleCallKind(arg.body);
    if (!fn && (!block || arg.body.statements.length)) return;
    const name = node.expression.name, line = lineOf(name);
    const first = name.getStart(sf), last = starts[sf.getLineAndCharacterOfPosition(node.end).line + 1] ?? sf.text.length;
    spans ??= comments(sf);
    for (const { start, end } of spans) {
      if (start >= last) break;
      if (!fn && start >= first) return;
      const onLine = start >= first && start < (starts[line] ?? sf.text.length);
      const above = line > 1 && start >= starts[line - 2] && start < starts[line - 1] && !sf.text.slice(starts[line - 2], start).trim();
      if ((onLine || above) && TAGS.some(t => sf.text.slice(start, end).includes(t))) return;
    }
    out.push({ node, line, fn });
  });
  return out;
}

export const emptyCatchHandlers = sf => promiseCatches(sf).filter(hit => !hit.fn).map(hit => hit.node);

export default {
  id: 'R28', title: 'No catch that only logs (report through reportError / warnOnce, or handle it)',
  run() {
    const out = [];
    for (const f of engineFiles()) {
      const base = f.slice(P.ENGINE_REL.length + 1);
      if (ALLOW.some(([file]) => file === base)) continue;
      const level = base.startsWith('core/') ? 'error' : 'warn';
      const sf = parse(f);
      for (const { line, fn } of promiseCatches(sf)) {
        const msg = fn ? `a catch whose only job is ${fn}` : 'empty .catch handler with no explanation';
        out.push({ level, file: f, line, msg, fix: R28_FIX });
      }
      visit(sf, node => {
        if (ts.isCatchClause(node)) {
          const line = lineOf(node);
          if (lineTag(f, line, TAGS)) return;
          if (node.block.statements.length === 0) {
            if (/\/\*|\*\//.test(node.block.getText(sf)) || /\/\//.test(node.block.getText(sf))) return;
            out.push({ level, file: f, line, msg: 'empty catch block with no explanation', fix: R28_FIX });
            return;
          }
          const fn = onlyLogStatement(node.block);
          if (fn) out.push({ level, file: f, line, msg: `a catch whose only job is ${fn}`, fix: R28_FIX });
          return;
        }
      });
    }
    return out;
  },
};
