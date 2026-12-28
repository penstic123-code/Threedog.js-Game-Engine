// R15 no Chinese text hard-coded in engine code (error): developer-facing text in engine source (index.js, core, modules, render, ui) is
// English; player-facing text goes in the locale tables and is shown through engine.i18n.t(). A Chinese string in code is a player string that
// skipped the tables, so an English game shows it untranslated.
// Not flagged: comment lines, error and log messages (console.*, throw new Error, new Error(...)), string tables (STRINGS = {...},
// i18n.set({...}): R12 checks what they show), a module's display label (only a fallback; the loading screen reads module.<name>, R3),
// the files that are string tables, and the debug panel (a dev tool).
import { ts, visit, read, parse, engineFiles, reE } from './_lib.mjs';

const CJK = /[一-鿿]/, CJK_STRING = /(['"`])[^'"`]*[一-鿿][^'"`]*\1/;
// [path regex, reason]
const ALLOW = [
  [reE('modules\\/debug\\/'), 'the debug panel is a dev tool'],
  [/strings\.js$/, 'string tables: this is where the text lives'],
  [reE('core\\/base\\/I18n\\.js$'), 'the core locale tables'],
];
/** A line without its // and /* *\/ comments; quotes are kept, since the strings are what this rule reads */
const noComments = line => line.replace(/(['"`])(?:\\.|(?!\1).)*\1|\/\/.*$|\/\*.*?\*\//g, m => m.startsWith('/') ? '' : m);

/** Blank locale table literals without losing line numbers or other code on the same line. */
export function hardcodedLines(sf) {
  let text = '', cursor = 0;
  visit(sf, n => {
    if (!ts.isObjectLiteralExpression(n) || n.pos < cursor) return;
    const p = n.parent;
    const table = (ts.isVariableDeclaration(p) && /STRINGS$/.test(p.name.getText())) ||
      (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken && /STRINGS$/.test(p.left.getText())) ||
      (ts.isCallExpression(p) && p.arguments[0] === n && /(?:^|\.)i18n\.set$/.test(p.expression.getText()));
    if (!table) return;
    text += sf.text.slice(cursor, n.getStart(sf)) + n.getText(sf).replace(/[^\r\n]/g, ' ');
    cursor = n.end;
  });
  const out = [];
  (text + sf.text.slice(cursor)).split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*(\*|\/\*|\/\/)/.test(raw)) return;
    const code = noComments(raw);
    if (!CJK_STRING.test(code) || /console\.(warn|error|log|info)|throw new Error|new Error\(/.test(code)) return;
    if (/label:\s*'|rigModule\('/.test(code)) return;
    out.push(i + 1);
  });
  return out;
}

export default {
  id: 'R15', title: 'No Chinese text hard-coded in engine code (player text goes in the locale tables)',
  run() {
    const out = [];
    for (const f of engineFiles()) {
      if (ALLOW.some(([r]) => r.test(f))) continue;
      if (!CJK.test(read(f))) continue;
      const raw = read(f).split(/\r?\n/);
      for (const line of hardcodedLines(parse(f))) {
        out.push({ level: 'error', file: f, line, msg: `hard-coded Chinese text: ${raw[line - 1].trim().slice(0, 70)}`,
          fix: 'put the text in the locale tables (zh-CN and en) and show it with engine.i18n.t(\'key\')' });
      }
    }
    return out;
  },
};
