// Rule R86 on sample sources: CJK in a // or /* */ comment is found (also inside a block comment, after code, in JSDoc); strings, `cjk-ok:` lines and the R80 browser-side mark are not.
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'rule R86: engine comments are English';
const found = src => cjkCommentLines(src.split('\n')).join();

export function run({ check }) {
  check('a line comment is found', found('const a = 1;\n// 中文注释\nconst b = 2;') === '2');
  check('a comment after code is found', found('const a = 1; // 尾注释') === '1');
  check('every line of a block comment is found, also without a leading star', found('/**\n * 第一行\n 第二行\n */\nx();') === '2,3');
  check('code after a block comment on the same line is not a comment', found('/* ok */ const s = "中文";') === '');
  check('a string holding CJK is not a comment', found('const s = "中文"; const t = \'// 中文\';') === '');
  check('English comments pass', found('// plain\n/** doc */\nconst a = 1;') === '');
  check('cjk-ok on the line allows a quoted sample', found('// sample "中文" // cjk-ok: quoted player text') === '');
  check('apostrophes inside a comment are text', found("// don't use 中文, it's slow") === '1');
  check('scan all comments and report each line once', found('/** doc */ x(); // 中文\n/* start\n end */ /* 中文\n 中文 */ // 中文') === '1,3,4');
  check('template text is data, an interpolation can contain a comment', found('const x = `// 中文\n${a /* 中文 */}`;') === '2');
}
