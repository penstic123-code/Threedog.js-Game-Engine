// Native guards: a failing background compile never kills the process, auto falls back with a reason, bad exec input throws (the js-side guards are in engine/tests/specs/data-core.mjs).
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { createWorld } from '../src/data/index.js';
import { nativeTarget } from '../src/data/nativeTarget.js';

const compileNativeAsync = nativeTarget.compileAsync;

const fail = msg => { throw new Error('guards: ' + msg); };
process.on('unhandledRejection', e => { console.error('unhandled rejection', e); process.exit(1); });

// 1. a C++ source that cannot compile: the callback gets the error, nothing is left rejected
process.env.THREEDOG_SYSCACHE = fs.mkdtempSync(path.join(os.tmpdir(), 'td-guards-'));
const err = await new Promise(res => { compileNativeAsync('this is not c++ ' + Date.now(), (e) => res(e)); });
if (!err || err.code !== 'native-msvc-compile-failed') fail('bad cpp must report through the callback');
await new Promise(r => setTimeout(r, 50)); // would let an unhandled rejection fire

// 2. a cache hit reports through the same callback
const good = '#include <cstdint>\nextern "C" __declspec(dllexport) void run(void**,const int32_t*,int32_t,int,int,float,const double*,uint32_t,uint32_t){}\n';
let hit = null;
await new Promise(res => compileNativeAsync(good, (e, p) => { if (e) fail('good cpp: ' + e.message); res(p); }));
compileNativeAsync(good, (e, p) => { hit = p; });
if (!hit) fail('cache hit must call back synchronously');

// 3. auto with no way to compile native (packed build, empty cache): js runs, reason lands in describe().nativeReason
process.env.THREEDOG_PACKED = '1';
const w = createWorld({ capacity: 20000, tickRate: 30 });
w.define.component('P', { x: 'f32' });
for (let i = 0; i < 20000; i++) w.spawn({ P: {} });
w.system('inc', { reads: [], writes: ['P'] }, (p) => { p.x += 1; });
for (let t = 0; t < 400; t++) {
  w.step(1 / 30);
  await new Promise(r => setTimeout(r, 1));
  if (w.describe().systems[0].auto.state === 'pinned') break;
}
const s0 = w.describe().systems[0];
if (s0.target === 'native' || !s0.nativeReason) fail('auto must fall back and name the reason: ' + JSON.stringify(s0));
delete process.env.THREEDOG_PACKED;

// 4. exec rejects non-typed-array, wrong TypedArray types, missing columns, short columns/mask/params, and negative count
const addon = { load: nativeTarget.load, exec: nativeTarget.exec };
const dll = path.join(process.env.THREEDOG_SYSCACHE, fs.readdirSync(process.env.THREEDOG_SYSCACHE).find(f => f.endsWith('.dll')));
const h = addon.load(dll);
const mask = new Int32Array(8), params = new Float64Array(1);
const must = (fn, re, what) => { try { fn(); } catch (e) { if (re.test(e.message)) return; throw e; } fail(what); };
must(() => addon.exec(h, [{}], mask, 1, 4, 0.1, params, 1, 1), /not a TypedArray/, 'plain object column');
must(() => addon.exec(h, [new Float32Array(2)], mask, 1, 4, 0.1, params, 1, 1), /need at least 4/, 'short column');
must(() => addon.exec(h, [new Float32Array(8)], new Int32Array(2), 1, 4, 0.1, params, 1, 1), /mask has 2/, 'short mask');
must(() => addon.exec(h, [new Float32Array(8)], new Float32Array(8), 1, 4, 0.1, params, 1, 1), /mask expected Int32Array/, 'wrong mask TypedArray type');
must(() => addon.exec(h, [new Float32Array(8)], mask, 1, 4, 0.1, new Float32Array(1), 1, 1), /params expected Float64Array/, 'wrong params TypedArray type');
must(() => addon.exec(h, [new Float32Array(8)], mask, 1, -1, 0.1, params, 1, 1), /count must not be negative/, 'negative count');
addon.exec(h, [new Float32Array(8)], mask, 1, 4, 0.1, params, 1, 1);

// 4b. Generated DLL exports ABI metadata: wrong column TypedArray type, missing column, and short params are rejected
const typedCpp = nativeTarget.print([{ op: 'empty' }], [{ varName: '_c0_x', type: 'f32' }, { varName: '_c0_id', type: 'i32' }], ['a', 'b'], 0);
const typedDll = nativeTarget.compileSync(typedCpp);
const th = addon.load(typedDll);
must(() => addon.exec(th, [new Float32Array(8)], mask, 1, 4, 0.1, new Float64Array(2), 1, 1), /expected at least 2 columns/, 'too few columns');
must(() => addon.exec(th, [new Int32Array(8), new Int32Array(8)], mask, 1, 4, 0.1, new Float64Array(2), 1, 1), /column 0 expected Float32Array/, 'wrong column 0 type');
must(() => addon.exec(th, [new Float32Array(8), new Float32Array(8)], mask, 1, 4, 0.1, new Float64Array(2), 1, 1), /column 1 expected Int32Array/, 'wrong column 1 type');
must(() => addon.exec(th, [new Float32Array(8), new Int32Array(8)], mask, 1, 4, 0.1, new Float64Array(1), 1, 1), /params has 1 elements, need at least 2/, 'short params');
addon.exec(th, [new Float32Array(8), new Int32Array(8)], mask, 1, 4, 0.1, new Float64Array(2), 1, 1);

// 5. the born-this-tick rule holds in the C++ loop: a newborn made by a rows system is skipped by the native system this tick and run the next
const w5 = createWorld({ capacity: 8, tickRate: 30, target: 'native' });
w5.define.component('A', { n: 'f32' });
let born = -1;
w5.spawn({ A: {} });
w5.system('spawner', { writes: ['A'], rows: true }, (a, i) => { if (born < 0) born = w5.spawn({ A: {} }); });
w5.system('inc', { writes: ['A'], target: 'native' }, (a) => { a.n += 1; });
w5.step(1 / 30);
if (w5.columns.A.n[0] !== 1 || w5.columns.A.n[born] !== 0) fail(`native newborn ran in its birth tick: ${[...w5.columns.A.n.subarray(0, 2)]}`);
w5.step(1 / 30);
if (w5.columns.A.n[born] !== 1) fail('native newborn must run on the next tick');
console.log('guards: ok');
