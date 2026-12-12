// The data world (engine/core/data/world.js): columns, scheduling, the js target, injected targets, and the rules that hold on every target.
// It runs in Node: the world has no DOM and imports no Node module, so the page below is only what the runner needs to open (it is not used).
// The native and GPU targets are checked in packages/native (syntax-gpu, auto-gpu, data-words) and tests/data-words (gpu in the browser): they need MSVC and a GPU.
import { createWorld } from '../../core/data/world.js';
import { compileSystem } from '../../core/data/compile.js';
import { readFileSync } from 'node:fs';
import { runWords, expectedWords, compareWords } from '../fixtures/dataWords.mjs';
import { SNAPSHOT_SYSTEMS } from '../fixtures/dataSystems.mjs';

const url = '/tests/threads/';
const mk = (opt = {}) => createWorld({ capacity: 64, tickRate: 30, compile: compileSystem, ...opt });
const throws = (fn) => { try { fn(); } catch (e) { return e; } return null; };

export const specs = [
  {
    name: '[guard] data-core: a compiled js system moves every entity, columns are SharedArrayBuffer in Node, commits count the ticks',
    url,
    async run({ check }) {
      const N = 1000, TICKS = 90, dt = 1 / 30;
      const world = createWorld({ capacity: N, tickRate: 30, target: 'js', compile: compileSystem });
      world.define.component('Position', { x: 'f32', y: 'f32' });
      world.define.component('Velocity', { x: 'f32', y: 'f32' });
      for (let i = 0; i < N; i++) world.spawn({ Position: {}, Velocity: { x: 0.5 + i / (N - 1), y: 1 } });
      world.system('move', { reads: ['Velocity'], writes: ['Position'] }, (p, v, dt) => { p.x += v.x * dt; p.y += v.y * dt; });
      for (let t = 0; t < TICKS; t++) world.step(dt);
      const xs = world.columns.Position.x, ys = world.columns.Position.y;
      let worst = 0;
      for (let i = 0; i < N; i++) worst = Math.max(worst, Math.abs(xs[i] - (0.5 + i / (N - 1)) * TICKS * dt), Math.abs(ys[i] - TICKS * dt));
      check('every entity moved by velocity * time', worst < 1e-3, `worst error ${worst}`);
      check('the columns live on SharedArrayBuffer here', xs.buffer instanceof SharedArrayBuffer);
      check('commits applied one request per tick', world.commits.stats.applied === TICKS, JSON.stringify(world.commits.stats));
      const d = world.describe();
      check('describe lists the system on js, in order, with the entity count', d.systems.length === 1 && d.systems[0].target === 'js' && d.entities === N, JSON.stringify(d));
    },
  },
  {
    name: '[guard] data-core: auto without a native target pins js and names why; a missing compiler and a rows system on another target throw with a code',
    url,
    async run({ check }) {
      const w = mk({ capacity: 20000 });
      w.define.component('P', { x: 'f32' });
      for (let i = 0; i < 20000; i++) w.spawn({ P: {} });
      w.system('inc', { reads: [], writes: ['P'] }, (p) => { p.x += 1; });
      for (let t = 0; t < 40 && w.describe().systems[0].auto.state !== 'pinned'; t++) w.step(1 / 30);
      const s = w.describe().systems[0];
      check('auto settles on js', s.auto.state === 'pinned' && s.target === 'js', JSON.stringify(s));
      check('the reason for native and for gpu is given', /no native target/.test(s.auto.excluded.native) && /no GPU context/.test(s.auto.excluded.gpu), JSON.stringify(s.auto.excluded));
      check('the work was done', w.columns.P.x[0] > 0 && w.columns.P.x[19999] === w.columns.P.x[0]);


      const w3 = createWorld({ capacity: 4 });
      w3.define.component('P', { x: 'f32' });
      const e3 = throws(() => w3.system('s', { writes: ['P'] }, (p) => { p.x += 1; }));
      check('a restricted-subset system without compile throws compile-missing with the fix', e3?.code === 'compile-missing' && /rows: true/.test(e3.message), String(e3));
      const e4 = throws(() => w3.system('s', { writes: ['P'], rows: true, target: 'gpu' }, () => {}));
      check('a rows system asked for another target says it only runs on js', /only runs on js/.test(e4?.message ?? ''), String(e4));
    },
  },
  {
    name: '[guard] data-core: outside the subset says why and still runs on js; the subset itself computes ints, loops, params, helpers and rand the same every run',
    url,
    async run({ check }) {
      const world = mk({ capacity: 4, target: 'auto' });
      world.define.component('P', { x: 'f32' });
      world.spawn({ P: { x: 1 } });
      const mix = (h, k) => Math.imul(h ^ k, 0x45d9f3b);
      const cases = {
        'while loop': [(p) => { let i = 0; while (i < 3) { p.x += 1; i++; } }, /unbounded loops/, {}],
        'data-dependent bound': [(p) => { for (let i = 0; i < p.x; i++) p.x += 1; }, /loop bound/, {}],
        'helper calling a helper': [(p, _dt, h) => { p.x = h.f(p.x); }, /only Math\.\*, rand\(k\) and helpers/, { helpers: { f: (a) => g(a) } }],
      };
      for (const [name, [fn, , extra]] of Object.entries(cases)) world.system(name, { reads: [], writes: ['P'], ...extra }, fn);
      const by = Object.fromEntries(world.describe().systems.map(s => [s.name, s]));
      for (const [name, [, re]] of Object.entries(cases)) check(`${name}: reason reported, target js`, re.test(by[name].nativeReason ?? '') && by[name].target === 'js', JSON.stringify(by[name]));
      const wn = mk({ capacity: 2, target: 'native' });
      wn.define.component('P', { x: 'f32' });
      const e = throws(() => wn.system('o', { writes: ['P'] }, (p) => { p.x += 1; }));
      check('target native without a native target throws and says so', /cannot compile to native: no native target/.test(e?.message ?? ''), String(e));

      const run = (seed) => {
        const w = mk({ capacity: 16, target: 'js', seed });
        w.define.component('S', { h: 'u32', n: 'i32', q: 'i32', a: 'f32' });
        for (let i = 0; i < 16; i++) w.spawn({ S: { h: i + 10, n: -37 * i } });
        w.system('syn', { reads: [], writes: ['S'], params: { rounds: 5, skip: 2 }, helpers: { mix } }, (S, _dt, helpers) => {
          let h = S.h, acc = 0;
          for (let i = 0; i < rounds; i++) { if (i === skip) continue; h = helpers.mix(h, i + 1) >>> 0; acc += rand(i) * 0.25; if (h === 0) break; }
          S.h = h; S.n = (S.n << 1) ^ (h & 255); S.q = (S.n / 3) | 0; S.a = acc;
        });
        for (let t = 0; t < 3; t++) w.step(1 / 30);
        const c = w.columns.S;
        return [Array.from(c.h), Array.from(c.n), Array.from(c.q), Array.from(c.a)];
      };
      const a = run(7), b = run(7), c = run(8);
      check('same seed, same columns', JSON.stringify(a) === JSON.stringify(b));
      check('another seed changes the rand columns only', JSON.stringify(a[3]) !== JSON.stringify(c[3]) && JSON.stringify(a[0]) === JSON.stringify(c[0]));
      const ref = (() => { let h = 10, n = 0; for (let t = 0; t < 3; t++) { for (let i = 0; i < 5; i++) { if (i === 2) continue; h = mix(h, i + 1) >>> 0; } n = (n << 1) ^ (h & 255); } return [h, n]; })();
      check('entity 0 matches a hand-run of the same ints (u32 / i32 wrap, bit ops, helper)', a[0][0] === ref[0] && a[1][0] === ref[1], JSON.stringify({ got: [a[0][0], a[1][0]], ref }));
    },
  },
  {
    name: '[guard] data-core: without cross-origin isolation the columns are plain ArrayBuffers',
    url,
    async run({ check }) {
      globalThis.crossOriginIsolated = false;
      try {
        const w = mk();
        w.define.component('P', { x: 'f32' });
        w.spawn({ P: { x: 2 } });
        const col = w.columns.P.x;
        check('column and mask are not SharedArrayBuffer', col.buffer instanceof ArrayBuffer && !(col.buffer instanceof SharedArrayBuffer), col.buffer.constructor.name);
        w.system('inc', { writes: ['P'] }, (p) => { p.x += 1; });
        w.step(1 / 30);
        w.step(1 / 30);
        check('systems run on them as usual (spawned between ticks: it runs from the first step)', col[0] === 4, String(col[0]));
      } finally { delete globalThis.crossOriginIsolated; }
    },
  },
  {
    name: '[guard] data-core: spawn into a full world throws world-full; a despawned slot makes room again',
    url,
    async run({ check }) {
      const w = mk({ capacity: 3 });
      w.define.component('P', { x: 'f32' });
      const ids = [0, 1, 2].map(() => w.spawn({ P: {} }));
      const e = throws(() => w.spawn({ P: {} }));
      check('the 4th spawn throws code world-full naming the capacity', e?.code === 'world-full' && /capacity 3/.test(e.message), String(e));
      check('nothing was written past the end', w.describe().entities === 3);
      w.despawn(ids[1]);
      check('a freed slot is reused', w.spawn({ P: {} }) === ids[1]);
    },
  },
  {
    name: '[guard] data-core: an entity born during a tick (inside a system) is first run by the next tick; one spawned between ticks runs on the next tick',
    url,
    async run({ check }) {
      const w = mk({ target: 'js' });
      w.define.component('Age', { n: 'f32' });
      w.define.component('Mark', { n: 'f32' });
      let spawnedId = -1;
      // the spawner is a rows system (it needs the world); the counter is a compiled system: both targets must skip the newborn
      w.system('spawner', { writes: ['Mark'], rows: true }, (m, i) => { if (i === 0 && spawnedId < 0) spawnedId = w.spawn({ Age: {}, Mark: {} }); });
      w.system('age', { writes: ['Age'] }, (a) => { a.n += 1; });
      w.system('rowsAge', { writes: ['Mark'], rows: true }, (m, i) => { if (i !== 0) m.n[i] += 1; });
      w.spawn({ Age: {}, Mark: {} });          // entity 0, spawned between ticks
      w.step(1 / 30);
      check('tick 1: entity 0 ran once, the newborn did not run on either kind of system', w.columns.Age.n[0] === 1 && w.columns.Age.n[spawnedId] === 0 && w.columns.Mark.n[spawnedId] === 0, JSON.stringify({ spawnedId, age: [...w.columns.Age.n.subarray(0, 2)], mark: [...w.columns.Mark.n.subarray(0, 2)] }));
      w.step(1 / 30);
      check('tick 2: the newborn runs now', w.columns.Age.n[spawnedId] === 1 && w.columns.Mark.n[spawnedId] === 1 && w.columns.Age.n[0] === 2, JSON.stringify({ age: [...w.columns.Age.n.subarray(0, 2)], mark: [...w.columns.Mark.n.subarray(0, 2)] }));
    },
  },
  {
    name: '[guard] data-core: a rows system gets (columns..., i, dt) as written, so closures and engine calls work; it orders with the others by reads and writes',
    url,
    async run({ check }) {
      const w = mk({ target: 'js' });
      w.define.component('P', { x: 'f32' });
      w.define.component('V', { v: 'f32' });
      for (let i = 0; i < 5; i++) w.spawn({ P: {}, V: { v: i } });
      let calls = 0, lastDt = 0;
      const outer = { gain: 10 };                       // a closure variable: the compiled subset would reject this name
      w.system('scale', { reads: ['V'], writes: ['P'], rows: true }, (p, v, i, dt) => { calls++; lastDt = dt; p.x[i] = v.v[i] * outer.gain; });
      w.system('add', { reads: [], writes: ['P'] }, (p) => { p.x += 1; });   // registered after: runs after 'scale' (same-component writers keep registration order)
      w.step(0.5);
      const xs = Array.from(w.columns.P.x.subarray(0, 5));
      check('the closure was read, once per entity, with dt', calls === 5 && lastDt === 0.5, `${calls} ${lastDt}`);
      check('then the compiled system added to the rows system result', JSON.stringify(xs) === JSON.stringify([1, 11, 21, 31, 41]), JSON.stringify(xs));
      const d = w.describe().systems;
      check('describe: both on js, scale before add', d.map(s => s.name).join() === 'scale,add' && d.every(s => s.target === 'js'), JSON.stringify(d));
      outer.gain = 100; w.step(0.5);
      check('changing the closure variable changes the next tick', w.columns.P.x[1] === 101, String(w.columns.P.x[1]));
    },
  },
  {
    name: '[guard] data-core: snapshot and restore bring the entities back; restore clears the born-this-tick mark',
    url,
    async run({ check }) {
      const w = mk({ target: 'js' });
      w.define.component('P', { x: 'f32' });
      for (let i = 0; i < 4; i++) w.spawn({ P: { x: i } });
      w.system('inc', { writes: ['P'] }, (p) => { p.x += 1; });
      w.step(1 / 30);
      w.despawn(2);
      const snap = JSON.parse(JSON.stringify(w.snapshot()));
      w.step(1 / 30); w.spawn({ P: { x: 50 } });
      w.restore(snap);
      w.step(1 / 30);
      const xs = Array.from(w.columns.P.x.subarray(0, 4));
      check('restore returned the saved entities (slot 2 stays free) and they run on', JSON.stringify(xs.filter((_, i) => i !== 2)) === JSON.stringify([2, 3, 5]) && w.describe().entities === 3, JSON.stringify(xs));
    },
  },
  {
    name: '[guard] data-core: world.skip(dt, done) calls the skip hook of each system that has one, in order, and describe() marks them',
    url,
    async run({ check }) {
      const world = mk();
      world.define.component('P', { x: 'f32' });
      world.spawn({ P: {} });
      const log = [];
      world.system('grow', { writes: ['P'], rows: true, skip: (dt, done) => log.push(['grow', dt, done]) }, (p, i, dt) => { p.x[i] += dt; });
      world.system('plain', { reads: ['P'], rows: true }, () => {});
      world.skip(30, false); world.skip(12, true);
      check('only the system with a hook was called, with dt and done', JSON.stringify(log) === JSON.stringify([['grow', 30, false], ['grow', 12, true]]), JSON.stringify(log));
      check('nothing was stepped by the skip', world.columns.P.x[0] === 0, String(world.columns.P.x[0]));
      const sys = world.describe().systems;
      check('describe marks the system with a hook', sys.find(s => s.name === 'grow').skip === true && !sys.find(s => s.name === 'plain').skip, JSON.stringify(sys.map(s => [s.name, s.skip])));
    },
  },
  {
    name: '[guard] data-core: 40 components (the 31st and later sit in mask word 1): low-word, mixed and high-word systems compute what the hand-worked loop does; a rows system and a reused slot honour the higher words; 100 components use three of them',
    url,
    async run({ check }) {
      const js = await runWords(mk, 'js');
      let msg = '';
      try { msg = compareWords(expectedWords(), js, 'hand vs js'); } catch (e) { msg = e.message; }
      check('the js target matches the hand-worked result column by column', /match/.test(msg), msg);

      const w = mk({ capacity: 8, target: 'js' });
      for (let c = 0; c < 100; c++) w.define.component('C' + c, { x: 'i32' });
      const a = w.spawn({ C1: {}, C35: {}, C99: {} }), b = w.spawn({ C1: {}, C35: {} }), c = w.spawn({ C1: {}, C70: {}, C99: {} });
      w.system('rows35', { writes: ['C1'], reads: ['C35'], rows: true }, (one, _f, i) => { one.x[i] += 1; });
      w.system('far', { writes: ['C99'], reads: ['C35'] }, (f) => { f.x += 10; });
      w.step(1 / 30);
      check('a rows system runs on the entities with its word-1 component only', w.columns.C1.x[a] === 1 && w.columns.C1.x[b] === 1 && w.columns.C1.x[c] === 0, JSON.stringify([w.columns.C1.x[a], w.columns.C1.x[b], w.columns.C1.x[c]]));
      check('a system over words 1 and 3 runs only where both are set', w.columns.C99.x[a] === 10 && w.columns.C99.x[c] === 0, JSON.stringify([w.columns.C99.x[a], w.columns.C99.x[c]]));
      w.despawn(a);
      const d = w.spawn({ C1: {} });
      w.step(1 / 30); w.step(1 / 30);
      check('a reused slot starts without the higher-word components of its last owner', d === a && w.columns.C1.x[d] === 0 && w.columns.C99.x[d] === 10, JSON.stringify([d, a, w.columns.C1.x[d], w.columns.C99.x[d]]));
      const snap = w.snapshot();
      check('snapshot names each entity\'s components across words', JSON.stringify(snap.entities.map(e => Object.keys(e.components))) === JSON.stringify([['C1'], ['C1', 'C35'], ['C1', 'C70', 'C99']]), JSON.stringify(snap.entities));
    },
  },
  {
    name: '[guard] data-core: a system that uses only the first 30 components generates the same js loop source as before mask words (tests/fixtures/data-world-code.json)',
    url,
    async run({ check }) {
      const before = JSON.parse(readFileSync(new URL('../fixtures/data-world-code.json', import.meta.url), 'utf8'));
      // a world whose compiler hands back the loop source of the last system it compiled
      const spy = () => { const out = { source: null }; out.world = createWorld({ capacity: 8, target: 'js', compile: (...a) => { const r = compileSystem(...a); out.source = r.source; return r; } }); return out; };
      for (const s of SNAPSHOT_SYSTEMS) {
        const low = spy();
        for (let c = 0; c < 40 - s.components.length; c++) low.world.define.component('pad' + c, { x: 'f32' });   // the world has word 1, the system does not use it
        for (const [n, schema] of s.components) low.world.define.component(n, schema);
        // the padding came first, so this system's components sit past the 30th: define them first instead
        const low0 = spy();
        for (const [n, schema] of s.components) low0.world.define.component(n, schema);
        for (let c = 0; c < 40 - s.components.length; c++) low0.world.define.component('pad' + c, { x: 'f32' });
        low0.world.system(s.name, s.opts, s.fn);
        check(`'${s.name}' in a 40-component world, on its first components: the loop source is byte-identical to before`, low0.source === before.find(b => b.name === s.name).js, low0.source);
        low.world.system(s.name, s.opts, s.fn);
        check(`'${s.name}' on components past the 30th: one word-1 test more, the rest the same`, low.source !== low0.source && low.source.replace(/\n  if \(\(_hm0\[_i\] & _hr0\) !== _hr0\) continue;/, '') === low0.source, low.source);
      }
    },
  },
  {
    name: '[guard] data-core: a save made before mask words loads into a 40-component world with entities and components unchanged and the higher word at 0; a save with word-1 components round-trips',
    url,
    async run({ check }) {
      // the save part's form has not changed (components by name, no mask): this is one written by the engine before mask words existed
      const old = { highWater: 4, tick: 12, entities: [{ id: 0, components: { A: { x: 1 } } }, { id: 2, components: { A: { x: 2 }, B: { y: 3 } } }, { id: 3, components: {} }] };
      const make = () => {
        const w = mk({ capacity: 8, target: 'js' });
        w.define.component('A', { x: 'f32' }); w.define.component('B', { y: 'i32' });
        for (let c = 2; c < 40; c++) w.define.component('C' + c, { v: 'f32' });
        w.system('hi', { writes: ['C35'] }, (h) => { h.v += 1; });
        return w;
      };
      const w = make();
      w.restore(JSON.parse(JSON.stringify(old)), { strict: true });
      const back = w.snapshot();
      check('entities and their components are what the save holds', w.count === 3 && JSON.stringify(back.entities) === JSON.stringify(old.entities) && back.highWater === 4, JSON.stringify(back));
      w.step(1 / 30);
      check('the higher word is 0 after the load: a word-1 system runs on none of them', [0, 1, 2, 3].every(i => w.columns.C35.v[i] === 0), JSON.stringify(Array.from(w.columns.C35.v.subarray(0, 4))));
      const e = w.spawn({ A: { x: 9 }, C35: { v: 5 } });
      const w2 = make();
      w2.restore(JSON.parse(JSON.stringify(w.snapshot())), { strict: true });
      w2.step(1 / 30);
      check('a saved word-1 component comes back and its system runs on it', w2.columns.C35.v[e] === 6 && w2.columns.A.x[e] === 9 && w2.count === 4, JSON.stringify([w2.columns.C35.v[e], w2.columns.A.x[e], w2.count]));
    },
  },
  {
    name: '[guard] data-core: a gpu system counts its storage buffers (columns it touches + mask words): at the device limit it builds, one mask word more throws storage-bindings naming the system',
    url,
    async run({ check }) {
      const tsl = await import('three/tsl');
      const w = mk({ capacity: 16, target: 'js' });
      for (let c = 0; c < 40; c++) w.define.component('C' + c, { a: 'f32', b: 'f32', c: 'f32' });
      w.setGpu({ renderer: { backend: { device: { limits: { maxStorageBuffersPerShaderStage: 8 } } } }, tsl });
      // 7 columns touched + mask word 0 = 8; the fields the code never touches bind nothing
      const body = (z, x, y) => { z.a = x.a + y.a; z.b = x.b + y.b; z.c = y.a; };
      const e0 = throws(() => w.system('atLimit', { target: 'gpu', writes: ['C2'], reads: ['C0', 'C1'] }, body));
      check('7 columns and mask word 0 fit a limit of 8', e0 === null && w.describe().systems[0].target === 'gpu', String(e0));
      const e1 = throws(() => w.system('overLimit', { target: 'gpu', writes: ['C35'], reads: ['C0', 'C1'] }, body));
      check('the same system on a word-1 component needs 9 and throws, naming it', e1?.code === 'storage-bindings' && /'overLimit'/.test(e1.message) && /9 storage buffers \(7 columns, 2 mask words\)/.test(e1.message), String(e1));
      w.dispose();
    },
  },
  {
    name: '[guard] data-core: consecutive statements a minifier joined with commas still compile to the subset and compute the same',
    url,
    async run({ check }) {
      let ir = null;
      const w = createWorld({ capacity: 4, target: 'js', compile: (...a) => { const r = compileSystem(...a); ir = r.ir; return r; } });
      w.define.component('P', { a: 'i32', b: 'f32' });
      w.spawn({ P: { a: 1, b: 2 } });
      // eslint-disable-next-line no-sequences
      w.system('seq', { writes: ['P'] }, (p) => { p.a = p.a + 2, p.b = p.a * 0.5; });
      w.step(1 / 30);
      check('compiled to the subset (an IR the native and gpu targets print) and ran in order', ir !== null && w.columns.P.a[0] === 3 && w.columns.P.b[0] === 1.5, JSON.stringify([ir !== null, w.columns.P.a[0], w.columns.P.b[0]]));
    },
  },
];
