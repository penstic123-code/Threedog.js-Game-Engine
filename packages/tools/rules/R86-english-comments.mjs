// Detection: R86 engine comments are English. A CJK character in a // or /* */ comment of packages/engine/**/*.js is an error: the engine is read by people and AIs who share one
// language, and a comment in another one is skipped or misread. Strings and code are not read, so game-visible sample text (I18n tables, dialogue lines) stays as data.
// Not scanned: tests/, examples/, docs/, dist/, node_modules/ (R30 plus examples). A comment that must quote a sample string ends with `// cjk-ok: why` on that line.
import { ts, walk, lines, P } from './_lib.mjs';
import { comments } from './_tokens.mjs';

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const OK = /\bcjk-ok:/;

/** Lines with CJK in a comment. Multiple comments can share a line and its exemption. */
export function cjkCommentLines(src) {
  if (!src.some(line => CJK.test(line))) return [];
  const sf = ts.createSourceFile('sample.js', src.join('\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const out = new Set();
  for (const { start, end } of comments(sf)) {
    const first = sf.getLineAndCharacterOfPosition(start).line;
    sf.text.slice(start, end).split('\n').forEach((part, i) => {
      if (CJK.test(part) && !OK.test(src[first + i])) out.add(first + i + 1);
    });
  }
  return [...out];
}

export default {
  id: 'R86', title: 'Engine comments are English',
  run() {
    const out = [];
    for (const f of walk(P.ENGINE_REL)) {
      if (/\/(node_modules|tests|examples|docs|dist)\//.test(f)) continue;
      for (const line of cjkCommentLines(lines(f))) out.push({ level: 'error', file: f, line, msg: 'engine comments are English: this comment holds CJK text', fix: 'write the comment in English (what it is / why); a sample string that must stay gets `// cjk-ok: why` on that line' });
    }
    return out;
  },
};
