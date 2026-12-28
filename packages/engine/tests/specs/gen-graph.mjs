// engine.gen 的依赖图核心（modules/gen/Gen.js），在 Node 里跑：假 Worker 用同一个 makeGenHandler 另起一份（另一套种类表、结构化克隆收发），不开页面。
// 守住：线程开 / 关同一实例 outHash 相同；上游代码改了但输出没变时下游不重算（提前截断）；地形高度函数源码改了，读地形的实例失效、不读的不动；
// 空实例的调度开销 < 0.2 ms / 实例；hashValue 与键顺序无关、类型数组按字节、函数报错。
import { Threads } from '../../core/threads/Threads.js';
import { Gen } from '../../modules/gen/Gen.js';
import { GenStore } from '../../core/gen/store.js';
import { bundledKinds, makeGenHandler } from '../../modules/gen/genJob.js';
import { hashValue } from '../../core/base/hash.js';
import { createTerrain } from '@threedog/kits/open-world';

const url = '/tests/threads/';
// the engine a Gen needs: its threads, maybe terrain, and the assets' store (no dev cache here: nothing is read or written, the action table is memory)
const engine = parts => ({ ...parts, assets: { store: new GenStore({}) } });
// 假 Worker：自己的一份处理函数（像真 worker 一样只认打包进来的种类），消息和回复都克隆一遍
const fakeWorkers = kinds => {
  const made = [];
  class FakeWorker {
    constructor() { this.h = makeGenHandler(kinds, null, createTerrain); this.runs = 0; made.push(this); }
    postMessage({ id, data }) {
      const msg = structuredClone(data);
      if (!id) { this.h(msg); return; }
      this.runs++;
      setTimeout(() => { try { this.onmessage?.({ data: { id, data: structuredClone(this.h(msg)) } }); } catch (err) { this.onmessage?.({ data: { id, error: err.message } }); } }, 0);
    }
    terminate() {}
  }
  return { made, Worker: FakeWorker };
};
const ground = cfg => ({ genInput: () => ({ cfg, edits: null, make: createTerrain }) });

const layout = { name: 'layout', run: ctx => ({ streets: Float32Array.from([ctx.rng(), ctx.rng(), ctx.rng()]) }) };
const district = {
  name: 'district', cell: 64, inputs: { layout: 'layout', ground: { from: 'terrain', reach: 8 } },
  run(ctx) {
    const lots = [];
    for (let i = 0; i < 8; i++) { const r = ctx.rngFor('lot' + i); lots.push(ctx.cell.x0 + r() * 64, ctx.in.ground.height(ctx.cell.x0 + i, ctx.cell.z0)); }
    return { lots: Float32Array.from(lots), first: ctx.in.layout.streets[0] };
  },
};

export const specs = [
  {
    name: '[guard] gen: the same instance has the same outHash with threads on (gen lane worker) and off (main thread), and verify() agrees',
    url,
    async run({ check }) {
      const kinds = bundledKinds([[{ ...layout }, 'c-layout'], [{ ...district }, 'c-district']]);
      const fw = fakeWorkers(kinds), cfg = { seed: 3, height: '(x, z) => 0.1 * x + Math.sin(z * 0.05) * 4' };
      const threadsOn = new Threads(2, 4);
      const on = new Gen(engine({ threads: threadsOn, terrain: ground(cfg) }), { seed: 7 });
      on.add(kinds);
      const off = new Gen(engine({ threads: new Threads(false), terrain: ground(cfg) }), { seed: 7 });
      off.add(kinds);
      // the lane's create is a literal new Worker(new URL(...)) for bundlers; here the fake class stands in for it
      globalThis.Worker = fw.Worker;
      try {
        const a = await on._resolve('district', [1, -2], 0, []), b = await off._resolve('district', [1, -2], 0, []);
        check('the gen lane ran on a worker', on._lane.describe().where === 'workers' && fw.made.some(w => w.runs > 0), JSON.stringify(on._lane.describe()));
        check('threads on and off: same outHash', a.outHash === b.outHash && a.outHash.length === 16, `${a.outHash} vs ${b.outHash}`);
        check('the output arrived whole (typed array, terrain heights read)', a.out.lots instanceof Float32Array && a.out.lots.length === 16 && Number.isFinite(a.out.lots[1]));
        const v = await on.verify('district', [1, -2]);
        check('verify(): main thread and worker agree', v.same && v.where === 'workers', JSON.stringify(v));
        const d = on.describe();
        check('describe().gen counts kinds, instances and runs', d.kinds.join() === 'layout,district' && d.instances === 2 && d.runs === 2 && d.lane === 'workers', JSON.stringify(d));
      } finally { delete globalThis.Worker; threadsOn.dispose(); }
    },
  },
  {
    name: '[guard] gen: an upstream kind whose code changed but whose output did not leaves its downstream alone (early cutoff, counted)',
    url,
    async run({ check }) {
      const g = new Gen(engine({ threads: new Threads(false) }), { seed: 1 });
      const down = { name: 'down', cell: 32, inputs: { up: 'up' }, run: ctx => ({ n: ctx.in.up.v + ctx.cell.cx }) };
      g.add({ up: { name: 'up', run: () => ({ v: 1 }) }, down });
      await g.get('down', [0, 0]); await g.get('down', [1, 0]);
      const runs = () => JSON.stringify(g.describe().byKind);
      check('first pass: up once, down twice', g._stats.kinds.up.runs === 1 && g._stats.kinds.down.runs === 2, runs());
      g.add({ name: 'up', run: () => ({ v: 2 - 1 }) });   // other code, same output
      await g.get('down', [0, 0]); await g.get('down', [1, 0]);
      check('up ran again (its code hash changed)', g._stats.kinds.up.runs === 2, runs());
      check('down did not: its key holds up\'s output hash, which did not change', g._stats.kinds.down.runs === 2 && g._stats.kinds.down.hits === 2, runs());
      g.add({ name: 'up', run: () => ({ v: 5 }) });   // a real change
      check('a changed output reaches down', (await g.get('down', [1, 0])).n === 6 && g._stats.kinds.down.runs === 3, runs());
    },
  },
  {
    name: '[guard] gen: changing the terrain height function source invalidates the instances that read the terrain, and only those',
    url,
    async run({ check }) {
      const terrain = ground({ seed: 1, height: '(x, z) => x * 0.1' });
      const g = new Gen(engine({ threads: new Threads(false), terrain }), { seed: 1 });
      g.add({ name: 'onGround', cell: 16, inputs: { ground: 'terrain' }, run: ctx => ({ h: ctx.in.ground.height(ctx.cell.x0 + 8, 0) }) });
      g.add({ name: 'plain', cell: 16, run: ctx => ({ c: ctx.cell.cx }) });
      const h1 = (await g.get('onGround', [1, 0])).h; await g.get('plain', [1, 0]);
      // the terrain module hands out a new config object when its config is replaced (ChunkManager.reinit)
      const cfg2 = { seed: 1, height: '(x, z) => x * 0.2' };
      terrain.genInput = () => ({ cfg: cfg2, edits: null, make: createTerrain });
      const h2 = (await g.get('onGround', [1, 0])).h; await g.get('plain', [1, 0]);
      check('the instance reading the terrain ran again with the new height', g._stats.kinds.onGround.runs === 2 && Math.abs(h1 - 2.4) < 1e-6 && Math.abs(h2 - 4.8) < 1e-6, JSON.stringify({ h1, h2, k: g._stats.kinds }));
      check('the instance not reading it was a hit', g._stats.kinds.plain.runs === 1 && g._stats.kinds.plain.hits === 1, JSON.stringify(g._stats.kinds));
      // an edit under the instance's box changes its key too
      terrain.genInput = () => ({ cfg: cfg2, edits: { h: [3, 0, 9], t: [] }, make: createTerrain });
      await g.get('onGround', [1, 0]);
      check('a terrain edit in reach invalidates it as well', g._stats.kinds.onGround.runs === 3, JSON.stringify(g._stats.kinds));
    },
  },
  {
    name: '[guard] gen: scheduling an empty instance costs under 0.2 ms (main thread, no worker)',
    url,
    serial: true,   // judged by a measured time: alone, so other pages do not slow it
    async run({ check }) {
      const g = new Gen(engine({ threads: new Threads(false) }), { seed: 1 });
      g.add({ name: 'empty', cell: 16, run: () => null });
      for (let i = 0; i < 200; i++) await g.get('empty', [i, -1]);   // warm up the JIT
      const N = 4000, t0 = performance.now();   // measure
      for (let i = 0; i < N; i++) await g.get('empty', [i % 64, Math.floor(i / 64)]);
      const cold = (performance.now() - t0) / N;   // measure
      const t1 = performance.now();   // measure
      for (let i = 0; i < N; i++) await g.get('empty', [i % 64, Math.floor(i / 64)]);
      const hit = (performance.now() - t1) / N;   // measure
      check(`empty instance: ${cold.toFixed(4)} ms generated, ${hit.toFixed(4)} ms from the action table (target < 0.2)`, cold < 0.2 && hit < 0.2, JSON.stringify({ cold, hit }));
    },
  },
  {
    name: 'gen: hashValue ignores key order, reads typed arrays as bytes, refuses functions; add refuses a bad kind',
    url,
    async run({ check }) {
      check('key order does not matter', hashValue({ a: 1, b: [2, 'x'] }) === hashValue({ b: [2, 'x'], a: 1 }));
      check('typed arrays by type and bytes', hashValue(Float32Array.of(1, 2)) !== hashValue(Float64Array.of(1, 2)) && hashValue(Float32Array.of(1, 2)) === hashValue(Float32Array.of(1, 2)));
      check('-0 and 0 differ, 1 and "1" differ', hashValue(-0) !== hashValue(0) && hashValue(1) !== hashValue('1'));
      let threw = ''; try { hashValue({ f: () => 1 }); } catch (e) { threw = e.message; }
      check('a function is refused', /plain objects/.test(threw), threw);
      const g = new Gen(engine({ threads: new Threads(false) }), { seed: 1 });
      let bad = ''; try { g.add({ name: 'x', cell: -1, run() {} }); } catch (e) { bad = e.code; }
      let cyc = ''; g.add({ a: { name: 'a', inputs: { b: 'b' }, run() {} }, b: { name: 'b', inputs: { a: 'a' }, run() {} } });
      try { await g.get('a'); } catch (e) { cyc = e.message; }
      check('a bad cell and a circle are refused with gen-kind', bad === 'gen-kind' && /a -> b -> a/.test(cyc), bad + ' / ' + cyc);
    },
  },
];
