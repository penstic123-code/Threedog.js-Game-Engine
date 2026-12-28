// One system using every compilable construct (for loop + break/continue, params, rand, helpers, bit ops, int division),
// run on js / native (and gpu when native's gpu example injects a renderer) and compared column by column.
// Integer columns must match bit for bit; float columns within FLOAT_TOL (js computes in double, native/gpu in float).
import { pathToFileURL } from 'node:url';
import { createWorld } from '../src/data/index.js';

const N = 5000;
const TICKS = 6;
const FLOAT_TOL = 1e-4;

const lerp = (a, b, t) => a + (b - a) * t;
const mix = (h, k) => Math.imul(h ^ k, 0x45d9f3b);

const SYSTEM = (S, V, dt, helpers) => {
  let h = S.h;
  let acc = 0;
  for (let i = 0; i < rounds; i++) {
    if (i === skip) continue;
    h = helpers.mix(h, i + 1) >>> 0;
    h = (h ^ (h >>> 13)) >>> 0;
    acc += rand(i) * 0.25;
    if (acc > limit) break;
  }
  S.h = h;
  S.n = (S.n << 1) ^ (h & 255);
  S.q = (S.n / 3) | 0;
  S.m = ~S.n >> 2;
  S.u = (h >>> 3) & 0xffff;
  V.v = helpers.lerp(V.v, S.x, 0.5) + gravity * dt;
  S.x += acc;
  S.acc = acc;
  S.r = rand(99);
};

export async function runSyntax(target, gpu = null) {
  const world = createWorld({ capacity: N, target, seed: 12345 });
  if (gpu) world.setGpu(gpu);
  world.define.component('S', { h: 'u32', n: 'i32', q: 'i32', m: 'i32', u: 'u32', x: 'f32', acc: 'f32', r: 'f32' });
  world.define.component('V', { v: 'f32' });
  for (let i = 0; i < N; i++) {
    world.spawn({ S: { h: (Math.imul(i + 1, 2654435761) >>> 0), n: -37 * i, x: i * 0.01 }, V: { v: i % 7 } });
  }
  const sys = world.system('syntax', {
    reads: [], writes: ['S', 'V'], target,
    params: { rounds: 6, skip: 2, limit: 0.45, gravity: 9.8 },
    helpers: { lerp, mix },
  }, SYSTEM);
  await sys.ready;
  const info = world.describe().systems[0];
  if (info.target !== target) throw new Error(`syntax: expected target '${target}', got '${info.target}' (${info.nativeReason})`);
  for (let t = 0; t < TICKS; t++) {
    if (t === 3) { sys.params.rounds = 3; sys.params.gravity = 2.5; } // runtime params: no recompile
    const p = world.step(1 / 30);
    if (p) await p;
  }
  if (gpu) await world.sync('S', 'V');
  const cols = {};
  for (const [c, fields] of Object.entries({ S: ['h', 'n', 'q', 'm', 'u', 'x', 'acc', 'r'], V: ['v'] })) {
    for (const f of fields) cols[`${c}.${f}`] = Float64Array.from(world.columns[c][f].subarray(0, N));
  }
  return cols;
}

export function compareSyntax(ref, got, label) {
  for (const [name, a] of Object.entries(ref)) {
    const b = got[name];
    const isInt = ['S.h', 'S.n', 'S.q', 'S.m', 'S.u'].includes(name);
    let bad = 0, worst = 0;
    for (let i = 0; i < N; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (!Number.isFinite(d) || (isInt ? d !== 0 : d > FLOAT_TOL * Math.max(1, Math.abs(a[i])))) bad++;
      worst = Math.max(worst, d);
    }
    if (bad) throw new Error(`syntax ${label}: ${name} differs in ${bad}/${N} entities (max diff ${worst})`);
  }
  console.log(`syntax ${label}: ${Object.keys(ref).length} columns x ${N} entities match (int columns bit-exact, floats within ${FLOAT_TOL})`);
}

export async function runSemantics(target, gpu = null) {
  const M = 16;
  const world = createWorld({ capacity: M, target, seed: 777 });
  if (gpu) world.setGpu(gpu);
  world.define.component('E', {
    a: 'f32', b: 'f32', postOut: 'f32', preOut: 'f32',
    branchOut: 'f32', notOut: 'f32', scCalls: 'f32', scValue: 'f32', condOut: 'f32', retCalls: 'f32',
  });
  for (let i = 0; i < M; i++) {
    world.spawn({
      E: {
        a: i % 2,          // 0 or 1
        b: (i >> 1) % 2,   // 0 or 1
        postOut: 0, preOut: 0, branchOut: 0, notOut: 0, scCalls: 0, scValue: 0, condOut: 0, retCalls: 0,
      },
    });
  }
  const sys = world.system('semantics', { reads: [], writes: ['E'], target }, (e) => {
    let v = 10;
    e.postOut = v++;     // must be 10, v becomes 11
    e.preOut = ++v;      // must be 12, v becomes 12
    if (e.a) {
      e.branchOut = 1;
    } else if (e.b) {
      e.branchOut = 2;
    } else {
      e.branchOut = 3;
    }
    e.notOut = !e.a ? 5 : 9;
    let calls = 0;
    const rAnd = e.a && (calls += 1);
    const rOr = e.b || (calls += 10);
    e.scCalls = calls + (rAnd ? 100 : 0) + (rOr ? 1000 : 0);
    let left = e.a, side = 0;
    const value = left++ || ++side;
    e.scValue = (e.a && 9) + (e.b || 7) + rAnd + rOr + value + left * 100 + side * 1000;
    let cCalls = 0;
    e.condOut = e.a ? (cCalls += 2) : (cCalls += 7);
    e.condOut += cCalls * 10;
    if (!e.a) return (e.retCalls += 5);
    e.retCalls += 1;
  });
  await sys.ready;
  const info = world.describe().systems[0];
  if (info.target !== target) throw new Error(`semantics: expected target '${target}', got '${info.target}' (${info.nativeReason})`);
  const p = world.step(1 / 30);
  if (p) await p;
  if (gpu) await world.sync('E');
  const cols = {};
  for (const f of ['postOut', 'preOut', 'branchOut', 'notOut', 'scCalls', 'scValue', 'condOut', 'retCalls']) {
    cols[`E.${f}`] = Float64Array.from(world.columns.E[f].subarray(0, M));
  }
  return cols;
}

export function compareSemantics(ref, got, label) {
  for (const [name, a] of Object.entries(ref)) {
    const b = got[name];
    for (let i = 0; i < a.length; i++) {
      if (!(Math.abs(a[i] - b[i]) <= 1e-4)) {
        throw new Error(`semantics ${label}: ${name}[${i}] expected ${a[i]}, got ${b[i]}`);
      }
    }
  }
  for (const [i, value] of [1118, 229, 1103, 213].entries()) {
    if (got['E.scValue'][i] !== value) throw new Error('short-circuit value or evaluation count mismatch at ' + i);
  }
  // Exact value sanity checks on reference entities (0: a=0,b=0; 1: a=1,b=0; 2: a=0,b=1; 3: a=1,b=1)
  if (got['E.postOut'][0] !== 10 || got['E.preOut'][0] !== 12) throw new Error(`semantics ${label}: postfix/prefix mismatch`);
  if (got['E.branchOut'][0] !== 3 || got['E.branchOut'][1] !== 1 || got['E.branchOut'][2] !== 2) throw new Error(`semantics ${label}: numeric if/else-if mismatch`);
  if (got['E.notOut'][0] !== 5 || got['E.notOut'][1] !== 9) throw new Error(`semantics ${label}: numeric ! mismatch`);
  // a=0,b=0 -> && skipped (0), || ran (+10, rOr=1 -> +1000) => 1010
  // a=1,b=0 -> && ran (+1, rAnd=1 -> +100), || ran (+10, rOr=1 -> +1000) => 1111
  // a=0,b=1 -> && skipped (0), || skipped (rOr=1 -> +1000) => 1000
  // a=1,b=1 -> && ran (+1, rAnd=1 -> +100), || skipped (rOr=1 -> +1000) => 1101
  const expectedSc = [1010, 1111, 1000, 1101];
  for (let i = 0; i < 4; i++) {
    if (got['E.scCalls'][i] !== expectedSc[i]) throw new Error(`semantics ${label}: short-circuit[${i}] expected ${expectedSc[i]}, got ${got['E.scCalls'][i]}`);
  }
  if (got['E.retCalls'][0] !== 5 || got['E.retCalls'][1] !== 1) throw new Error(`semantics ${label}: return side-effect mismatch`);
  console.log(`semantics ${label}: postfix/prefix, numeric !/if, short-circuit &&/||/?:, return side-effects match`);
}

// Constructs outside the subset must say why, and still run in JS.
function checkRejections() {
  const world = createWorld({ capacity: 4, target: 'auto' });
  world.define.component('P', { x: 'f32', y: 'f32' });
  world.spawn({ P: { x: 1, y: 0 } });
  const cases = {
    'while loop': [(p) => { let i = 0; while (i < 3) { p.x += 1; i++; } }, /unbounded loops/, {}],
    'data-dependent bound': [(p) => { for (let i = 0; i < p.x; i++) p.x += 1; }, /loop bound/, {}],
    'outer identifier': [(p) => { p.x += speed; }, /outer-scope identifier 'speed'.*params/, {}],
    'helper calling a helper': [(p, _dt, h) => { p.x = h.f(p.x); }, /only Math\.\*, rand\(k\) and helpers/, { helpers: { f: (a) => g(a) } }],
  };
  // describe() under 'auto' reports the fallback reason
  for (const [name, [fn, re, extra]] of Object.entries(cases)) {
    if (name === 'outer identifier') continue; // would throw ReferenceError when run; only its reason is checked
    world.system(`auto_${name}`, { reads: [], writes: ['P'], ...extra }, fn);
  }
  const reasons = Object.fromEntries(world.describe().systems.map(s => [s.name, s.nativeReason]));
  for (const [name, [, re]] of Object.entries(cases)) {
    if (name === 'outer identifier') continue;
    const r = reasons[`auto_${name}`];
    if (!r || !re.test(r)) throw new Error(`syntax: '${name}' expected reason ${re}, got ${r}`);
    if (world.describe().systems.find(s => s.name === `auto_${name}`).target !== 'js') throw new Error(`syntax: '${name}' should fall back to js`);
  }
  // Unrestricted JS fallback must preserve return <expr> side effects
  const wRet = createWorld({ capacity: 4, target: 'js' });
  wRet.define.component('P', { x: 'f32', y: 'f32' });
  wRet.spawn({ P: { x: 0, y: 0 } });
  wRet.spawn({ P: { x: 1, y: 0 } });
  wRet.system('unrestrictedReturn', { reads: [], writes: ['P'] }, (p) => {
    let k = 0; while (k < 1) k++;
    if (p.x === 0) return (p.x = 42, p.y = 7);
    return (p.y = 99);
  });
  wRet.step(1 / 30);
  if (wRet.columns.P.x[0] !== 42 || wRet.columns.P.y[0] !== 7 || wRet.columns.P.y[1] !== 99) {
    throw new Error(`syntax: unrestricted return dropped side effects: x=${[...wRet.columns.P.x.subarray(0, 2)]} y=${[...wRet.columns.P.y.subarray(0, 2)]}`);
  }
  console.log('syntax rejections: unbounded loop / data-dependent bound / a helper calling a helper report their reason, fall back to js, and preserve return <expr> side effects');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const js = await runSyntax('js');
  const native = await runSyntax('native');
  compareSyntax(js, native, 'js vs native');
  const semJs = await runSemantics('js');
  const semNative = await runSemantics('native');
  compareSemantics(semJs, semNative, 'js vs native');
  const reason = (() => {
    const w = createWorld({ capacity: 2 });
    w.define.component('P', { x: 'f32' });
    try { w.system('o', { reads: [], writes: ['P'], target: 'native' }, (p) => { p.x += speed; }); } catch (e) { return e.message; }
    return '';
  })();
  if (!/outer-scope identifier 'speed'.*params/.test(reason)) throw new Error(`syntax: outer identifier reason: ${reason}`);
  console.log(`syntax outer identifier: ${reason}`);
  checkRejections();
}
