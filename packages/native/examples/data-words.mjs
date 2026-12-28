// 多字掩码在 native 上：40 个组件（第 31 个起在掩码字 1）的同一组系统，native 与 js 逐列相同（整数逐位，浮点 1e-4 内），js 又与手算相同；
// 只用前 30 个组件的系统，打印出的 C++ 与多字掩码之前逐字相同（tests/fixtures/data-world-code.json），所以它们的 dll 哈希不变、跑的是同一份代码。
// 场景与 js、gpu 两个目标共用：engine/tests/fixtures/dataWords.mjs。
import { createWorld } from '../src/data/index.js';
import { nativeTarget } from '../src/data/nativeTarget.js';
import { runWords, expectedWords, compareWords } from '../../engine/tests/fixtures/dataWords.mjs';
import { SNAPSHOT_SYSTEMS } from '../../engine/tests/fixtures/dataSystems.mjs';
import { readFileSync } from 'node:fs';

const fail = msg => { throw new Error('data-words: ' + msg); };

// Plain systems never consult the C++ target. Empty worlds restore without allocating slot arrays.
const plain = createWorld({ target: 'js', native: () => fail('JS loaded native') });
plain.restore(plain.snapshot(), { strict: true });
plain.define.component('P', { x: 'f32' });
plain.system('move', { writes: ['P'] }, p => { p.x += 1; });
plain.spawn({ P: { x: 1 } });
plain.step();
if (plain.columns.P.x[0] !== 2) fail('JS step');
plain.dispose();

// 1. C++ of low-word systems: byte for byte what it was
const before = JSON.parse(readFileSync(new URL('../../engine/tests/fixtures/data-world-code.json', import.meta.url), 'utf8'));
for (const s of SNAPSHOT_SYSTEMS) {
  let cpp = null;
  const w = createWorld({ capacity: 8, target: 'auto', native: { ...nativeTarget, print: (...a) => (cpp = nativeTarget.print(...a)) } });
  for (const [n, schema] of s.components) w.define.component(n, schema);
  w.system(s.name, { ...s.opts, target: 'auto' }, s.fn);   // JS-only systems no longer print C++
  const want = before.find(b => b.name === s.name).cpp;
  if (cpp !== want) fail(`system '${s.name}': printed C++ differs from the one before mask words`);
}
console.log(`data-words: C++ of ${SNAPSHOT_SYSTEMS.length} low-word systems is byte-identical to before`);

// 2. 40 components: native == js == hand
const js = await runWords(createWorld, 'js');
console.log(compareWords(expectedWords(), js, 'hand vs js'));
console.log(compareWords(js, await runWords(createWorld, 'native'), 'js vs native'));
