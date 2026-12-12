// Detection: R86 engine comments are English. A CJK character in a // or /* */ comment of packages/engine/**/*.js is an error: the engine is read by people and AIs who share one
// language, and a comment in another one is skipped or misread. Strings and code are not read, so game-visible sample text (I18n tables, dialogue lines) stays as data.
// Not scanned: tests/, examples/, docs/, dist/, node_modules/ (R30 plus examples). A comment that must quote a sample string ends with `// cjk-ok: why` on that line.
// Known limits: line based (a `//` inside a regex literal reads as a comment start); a block comment is followed through its lines, a string that spans lines is not.
import { walk, lines, P } from './_lib.mjs';

const CJK = /[\u3000-\u303f\u3400-\u4dbf\u4e00-\u9fff\uff00-\uffef]/;
const OK = /\bcjk-ok:/;

/** The 1-based lines of `src` whose comment part holds CJK text (strings blanked first so '//' inside a string is not a comment) */
export function cjkCommentLines(src) {
  const out = [];
  let block = false;
  src.forEach((raw, i) => {
    let s = raw.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""'), text = '';
    if (block) {
      const end = s.indexOf('*/');
      text = end < 0 ? s : s.slice(0, end);
      block = end < 0;
      if (!block) s = s.slice(end + 2);
    }
    if (!text && !block) {
      const lc = s.indexOf('//'), bc = s.indexOf('/*');
      if (bc >= 0 && (lc < 0 || bc < lc)) {
        const end = s.indexOf('*/', bc + 2);
        text = end < 0 ? s.slice(bc) : s.slice(bc, end);
        block = end < 0;
      } else if (lc >= 0) text = s.slice(lc);
    }
    if (CJK.test(text) && !OK.test(raw)) out.push(i + 1);
  });
  return out;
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
