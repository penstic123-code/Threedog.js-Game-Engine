import { ts } from '../rules/_lib.mjs';
import { hardcodedLines } from '../rules/R15-hardcoded-text.mjs';
import { promiseCatches } from '../rules/R28-silent-catch.mjs';
import { orphans } from '../rules/R43-orphan-jsdoc.mjs';

export const name = 'R15, R28 and R43: locale tables, catch explanations and JSDoc boundaries';
const src = (text, file = 'sample.js') => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);

export function run({ check }) {
  const hard = text => hardcodedLines(src(text)).join();
  check('R15 a trailing comment or an unmatched brace in a table cannot hide later text',
    hard("const STRINGS = { a: '甲' }; // {\nshow('乙');\ne.i18n.set({\n en: {a: '{甲'} // {\n}); // end\nshow('丙');") === '2,6');
  check('R15 prefixed tables, same-line code and existing exceptions',
    hard("const SAVE_STRINGS = { a: '甲' }; show('乙');\nconsole.log('甲');\nconst c = { label: '乙' };") === '1');
  const catches = text => promiseCatches(src(text)).map(x => x.line).join();
  check('R28 a URL and a previous comment do not explain an empty handler',
    catches("fetch('https://expected').catch(()=>{});\nload()\n.then(go) // ok\n.catch(()=>{});") === '1,4');
  check('R28 locate both handler kinds and honor tags at the handler or directly above it',
    catches('a()\n.catch(e=>console.warn(e)); // silent-ok\nb()\n.catch(e=>console.log(e));\nc()\n// r28-ignore\n.catch(()=>{});\nd()\n.catch(()=>{});') === '4,9');
  check('R28 a local explanation or a real recovery passes',
    !catches('p.catch(()=>{}).finally(cleanup); // retry\np.catch(function(){ /* gone */ });\np.catch(retry);'));
  const hits = orphans(src('interface X {\r\n/* section */\r\n/** real */\r\nx: string;\r\n// */\r\n/** old */\r\n/** new */\r\ny: string;\r\n/* end */\r\n}', 'sample.d.ts'));
  check('R43 only JSDoc can be orphaned', hits.length === 1 && hits[0].line === 6 && hits[0].token === '/**');
}
