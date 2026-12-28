import { ts } from '../rules/_lib.mjs';
import { tokenize } from '../rules/R10-duplicates.mjs';

export const name = 'R10: syntax boundaries in duplicate windows';
const tokens = text => tokenize(ts.createSourceFile('sample.js', text, ts.ScriptTarget.Latest, true));

export function run({ check }) {
  const after = tokens("import './patch.js';\nwork();\nexport { a } from './other.js';");
  check('R10 keeps code and re-exports after side-effect imports', after[0]?.line === 2 && after.some(t => t.line === 3));
  check('R10 skips multiline imports and keeps dynamic imports', tokens("import {\na\n} from './a.js';\nimport('./x');")[0]?.line === 4);
  const nested = tokens('const f = `a ${`b ${{x:1}.x} c`} d ${x}`;\nnext();');
  check('R10 nested templates preserve tokens after the final backtick', nested.slice(-4).every(t => t.line === 2) && nested.length >= 4);
  check('R10 regular expressions stay whole and division stays separate', tokens('const x = /[}]/g; x / y;').length === 9);
}
