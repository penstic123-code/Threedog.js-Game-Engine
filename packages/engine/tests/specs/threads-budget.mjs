// engine.threads budget and watchdog (core/threads/Threads.js), in Node with a fake Worker class: no page, no real thread.
// Guards: all lanes and the decoders together hold at most the budget (4 cores -> 3, was 17); a task that is slow but sends heartbeats is not restarted;
// a silent worker is restarted alone, and only repeated failures move its lane to the main thread; when the budget is short, priority decides which lane runs on the main thread
// and lanes never trade workers back and forth; decoders give their worker back when idle and the pool returns to budget.
import { Threads } from '../../core/threads/Threads.js';
import { hold } from '../../core/assets/assetLoad.js';

const url = '/tests/threads/';
// A worker that answers every task after `delay` ms and, when `beat`, sends a heartbeat every 20 ms meanwhile; `silent` swallows all messages.
const makeWorkers = ({ delay = 0, beat = false, silent = false } = {}) => {
  const made = [];
  class FakeWorker {
    constructor() { this.dead = false; made.push(this); }
    postMessage({ id, data }) {
      if (!id || silent) return;
      const hb = beat ? setInterval(() => !this.dead && this.onmessage?.({ data: { hb: 1 } }), 20) : 0;
      setTimeout(() => { clearInterval(hb); if (!this.dead) this.onmessage?.({ data: { id, data: data.x * 2 } }); }, delay);
    }
    terminate() { this.dead = true; }
  }
  return { made, Worker: FakeWorker };
};
const lane = (T, fw, opt = {}) => T.lane({ create: () => new fw.Worker(), local: () => m => m.x * 2, ...opt });
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const specs = [
  {
    name: '[guard] threads budget: on 4 cores the lanes and both decoders together hold at most 3 workers (was 17)',
    url,
    async run({ check }) {
      const fw = makeWorkers({ delay: 15 });
      const T = new Threads('auto', 4);
      const lanes = ['pure', 'chunks', 'path'].map(name => lane(T, fw, { name }));
      T.decoder('draco'); T.decoder('ktx2');
      // flood every lane so each wants as many workers as it can get
      await Promise.all(lanes.flatMap(l => Array.from({ length: 12 }, (_, i) => l.run({ x: i }))));
      const alive = fw.made.filter(w => !w.dead).length;
      check('the budget is cores - 1 = 3', T.size === 3, String(T.size));
      check('lane workers plus decoder workers never exceed the budget (decoders hold 2, so 1 lane worker)', alive + T.decoders.size <= 3 && T.used <= 3, JSON.stringify({ alive, used: T.used }));
      check('a lane without budget still answers (main thread this time)', (await lanes[2].run({ x: 5 })) === 10);
      const d = T.describe();
      check('describe() lists budget, holders and every lane', d.budget === 3 && d.used === T.used && d.decoders.length === 2 && Object.keys(d.lanes).join() === 'pure,chunks,path', JSON.stringify(d));
      T.dispose();
    },
  },
  {
    name: '[guard] threads budget: budget 1, two lanes -- the earlier lane keeps the worker, the other stays on the main thread and never takes it back; a higher priority lane takes it once and keeps it (no trading)',
    url,
    async run({ check }) {
      const fw = makeWorkers();
      const T = new Threads(1, 4);
      const a = lane(T, fw, { name: 'a' }), b = lane(T, fw, { name: 'b' });
      await a.run({ x: 1 });
      await b.run({ x: 1 });
      check('b is pinned to the main thread, one worker alive, describe says so', a.size === 1 && b.size === 0 && b.describe().where === 'main-thread' && a.describe().where === 'workers' && fw.made.filter(w => !w.dead).length === 1, JSON.stringify(T.describe()));
      a.workers[0].last -= 3000;   // a idle for 3 s: the old rule would hand the worker to b
      await b.run({ x: 2 });
      check('b still does not take a worker from the lane that outranks it', a.size === 1 && b.size === 0 && fw.made.length === 1, JSON.stringify(T.describe()));
      const c = lane(T, fw, { name: 'c', priority: 5 });
      await c.run({ x: 1 });
      check('a lane with higher priority takes the idle worker; a is pinned from now on', c.size === 1 && a.size === 0 && a.describe().where === 'main-thread', JSON.stringify(T.describe()));
      c.workers[0].last -= 3000;
      for (let i = 0; i < 4; i++) { check('a (main thread) still answers', (await a.run({ x: i })) === 2 * i); await b.run({ x: i }); }
      check('c kept its worker and only 2 workers were ever made (nobody took it back)', c.size === 1 && a.size === 0 && b.size === 0 && fw.made.length === 2, JSON.stringify({ made: fw.made.length, ...T.describe() }));
      T.dispose();
    },
  },
  {
    name: '[guard] threads budget: a lane that answered on the main thread drops its local handler when it gets a worker; decoders returned later give budget to pinned lanes',
    url,
    async run({ check }) {
      const fw = makeWorkers();
      const T = new Threads(3, 4);
      T.decoder('draco'); T.decoder('ktx2');
      const x = lane(T, fw, { name: 'x' }), y = lane(T, fw, { name: 'y' });
      await x.run({ x: 1 });
      check('decoders hold 2 of 3: x has the last worker, y is pinned and runs locally (handler built)', x.size === 1 && (await y.run({ x: 2 })) === 4 && y.size === 0 && !!y.handler, JSON.stringify(T.describe()));
      T.release('draco'); T.release('ktx2');
      await y.run({ x: 3 });
      check('after the decoders gave their budget back y gets a worker and its local handler is dropped', y.size === 1 && y.handler === null && y.describe().where === 'workers', JSON.stringify(T.describe()));
      T.dispose();
    },
  },
  {
    name: '[guard] threads budget: a lane that has a worker AND a local handler (a local task still open) still falls back after 3 failures and finishes its tasks',
    url,
    async run({ check }) {
      const origWarn = console.warn; console.warn = () => {};
      try {
        const fw = makeWorkers({ silent: true });
        const T = new Threads(1, 4);
        const hi = lane(T, fw, { name: 'hi', priority: 1 });
        hi.run({ x: 0 });   // never answers (silent worker): only occupies the budget until hi is disposed
        const l = T.lane({ name: 'l', create: () => new fw.Worker(), local: () => m => (m.x === 1 ? sleep(500).then(() => 2) : m.x * 2), timeout: 60 });
        const slowLocal = l.run({ x: 1 });   // pinned: runs locally, keeps the handler busy for 500 ms
        hi.dispose();                          // budget is free: l gets a worker (silent)
        const p = l.run({ x: 2 });
        await sleep(20);   // the local handler is built on a microtask
        check('the lane has a worker and a local handler at once', l.size === 1 && !!l.handler);
        const v = await Promise.race([p, sleep(4000).then(() => 'hung')]);
        check('after 3 silent failures the task is still answered, lane on the main thread', v === 4 && l.describe().where === 'main-thread' && l.restarts === 3 && (await slowLocal) === 2, JSON.stringify({ v, ...l.describe() }));
        T.dispose();
      } finally { console.warn = origWarn; }
    },
  },
  {
    name: '[guard] threads watchdog: a task 25 s slow with steady heartbeats does not move the lane to the main thread (time scaled 1:100)',
    url,
    async run({ check }) {
      // 25 s of work against a 20 s timeout, scaled down: 250 ms against 200 ms, heartbeat every 20 ms
      const fw = makeWorkers({ delay: 250, beat: true });
      const T = new Threads(2, 4);
      const l = lane(T, fw, { name: 'slow', timeout: 200 });
      const v = await l.run({ x: 21 });
      check('the slow task answered from the worker', v === 42);
      check('the lane stayed on workers: no restart, still a worker, where = workers', l.restarts === 0 && l.size === 1 && l.describe().where === 'workers', JSON.stringify(l.describe()));
      check('only one worker was ever created', fw.made.length === 1);
      T.dispose();
    },
  },
  {
    name: '[guard] threads watchdog: a silent worker is restarted alone and its task retried; 3 failures in a row move the lane to the main thread',
    url,
    async run({ check }) {
      const origWarn = console.warn; console.warn = () => {};
      try {
        // first worker silent, later ones fine: one restart, the task is answered by the new worker
        const made = []; let n = 0;
        class W { constructor() { this.n = n++; made.push(this); } postMessage({ id, data }) { if (id && this.n > 0) setTimeout(() => this.onmessage({ data: { id, data: data.x * 2 } }), 5); } terminate() { this.dead = true; } }
        const T = new Threads(2, 4);
        const l = T.lane({ name: 'flaky', create: () => new W(), local: () => m => m.x * 2, timeout: 100 });
        const got = await l.run({ x: 7 });
        check('the task was answered after only the silent worker was replaced', got === 14 && l.restarts === 1 && l.size === 1 && l.describe().where === 'workers', JSON.stringify(l.describe()));
        T.dispose();
        // every worker silent: after 3 failures in a row the lane answers on the main thread
        const fw = makeWorkers({ silent: true });
        const T2 = new Threads(2, 4);
        const l2 = lane(T2, fw, { name: 'dead', timeout: 60 });
        const t0 = performance.now();
        const v2 = await Promise.race([l2.run({ x: 3 }), sleep(5000).then(() => 'hung')]);
        check('after 3 failures the lane runs on the main thread and the task still finishes', v2 === 6 && l2.describe().where === 'main-thread' && l2.restarts === 3 && fw.made.length === 3, JSON.stringify({ v2, ms: performance.now() - t0, ...l2.describe() }));
        check('the budget is returned', T2.used === 0);
        T2.dispose();
      } finally { console.warn = origWarn; }
    },
  },
  {
    name: '[guard] threads budget: a lane floods up to the budget (3 workers on 4 cores); a decoder added when lanes hold everything goes over by one, then an idle lane worker is returned',
    url,
    async run({ check }) {
      const fw = makeWorkers({ delay: 15 });
      const T = new Threads('auto', 4); T.idleMs = 40;
      const lanes = ['pure', 'chunks', 'path'].map(name => lane(T, fw, { name }));
      await Promise.all(Array.from({ length: 12 }, (_, i) => lanes[0].run({ x: i })));   // alone first: the others would share the budget with it (see the fair-share spec)
      check('the first lane flooded took the whole budget (free budget is always given)', lanes[0].size === 3 && T.used === 3, JSON.stringify(T.describe()));
      for (const s of lanes[0].workers) s.last -= 3000;
      await lanes[1].run({ x: 1 }); await lanes[2].run({ x: 1 });
      check('the other lanes get their first worker from the spare ones of the lane that holds three', lanes.every(l => l.size === 1) && T.used === 3, JSON.stringify(T.describe()));
      const one = lane(new Threads(3, 4), fw, { name: 'solo' });
      await Promise.all(Array.from({ length: 12 }, (_, i) => one.run({ x: i })));
      check('a lone lane expands to the whole budget when flooded', one.size === 3, String(one.size));
      one.threads.dispose();
      for (const l of lanes) for (const w of l.workers) w.last = performance.now();   // all recently used
      T.decoder('draco');
      check('no worker idle yet: the decoder goes over budget by one', T.used === 4, String(T.used));
      await sleep(250);
      check('an idle lane worker was returned, the pool fits the budget again', T.used <= 3 && T.decoders.size === 1, JSON.stringify(T.describe()));
      T.dispose();
    },
  },
  {
    name: '[guard] threads budget: budget 4, a lane that works all the time does not keep the other lane on the main thread (each gets a worker; one finishing lets the other fill the budget; priority weights the rest)',
    url,
    serial: true,   // judges by a measured time (R56)
    async run({ check }) {
      const fw = makeWorkers({ delay: 10 });
      const T = new Threads(4, 8);
      const slow = { local: () => m => sleep(10).then(() => m.x * 2) };   // a main-thread answer takes time too, so a lane refilling itself on microtasks cannot starve the timers
      const chunks = lane(T, fw, { name: 'chunks', ...slow }), gen = lane(T, fw, { name: 'gen', ...slow });
      let stop = false;
      // a lane with steady work: keeps 8 tasks open at all times (a finished task is replaced at once)
      const feed = l => { let n = 0, live = 0; const go = () => { live++; l.run({ x: 1 }).then(() => { live--; if (!stop) go(); else if (!live) done(); }); }; let done; const p = new Promise(r => { done = r; }); for (; n < 8; n++) go(); return p; };
      const fc = feed(chunks);
      await sleep(80);
      check('the first lane flooded the whole budget (free budget is always given)', chunks.size === 4 && T.used === 4, JSON.stringify(T.describe()));
      const fg = feed(gen);
      let ms = 0;
      while (gen.size < 1 && ms < 500) { await sleep(10); ms += 10; }
      check('gen got a worker within a few task lengths, not after the 2 s idle wait', gen.size >= 1 && ms < 300, JSON.stringify({ ms, ...T.describe() }));
      await sleep(120);
      check('with both busy the budget is split 2 + 2 and never exceeded', chunks.size === 2 && gen.size === 2 && T.used <= 4, JSON.stringify(T.describe()));
      stop = true; await Promise.all([fc, fg]);
      // chunks is done: gen floods again and takes the whole budget
      stop = false;
      const fg2 = feed(gen);
      await sleep(500);
      check('chunks finished: gen fills the whole budget', gen.size === 4 && chunks.size === 0 && T.used === 4, JSON.stringify(T.describe()));
      stop = true; await fg2;
      T.dispose();
      // priority weights the split: 4 workers, weights 1 : 3 -> 1 + 3
      const T2 = new Threads(4, 8);
      const lo = lane(T2, fw, { name: 'lo', ...slow }), hi = lane(T2, fw, { name: 'hi', priority: 2, ...slow });
      stop = false;
      const fl = feed(lo); await sleep(80); const fh = feed(hi); await sleep(250);
      check('a higher priority lane gets the larger share, both keep at least one', hi.size === 3 && lo.size === 1 && T2.used <= 4, JSON.stringify(T2.describe()));
      stop = true; await Promise.all([fl, fh]);
      T2.dispose();
    },
  },
  {
    name: '[guard] threads watchdog: a main thread stalled for longer than the timeout does not count as worker silence (no restart)',
    url,
    async run({ check }) {
      const fw = makeWorkers({ delay: 80 });
      const T = new Threads(2, 4);
      const l = lane(T, fw, { name: 'stall', timeout: 100 });
      const p = l.run({ x: 4 });
      for (const end = performance.now() + 300; performance.now() < end;);   // the page freezes: the reply and the watchdog timer both wait in the queue
      check('the answer arrives from the same worker, nothing restarted', (await p) === 8 && l.restarts === 0 && fw.made.length === 1, JSON.stringify(l.describe()));
      T.dispose();
    },
  },
  {
    name: '[guard] threads watchdog: a worker that heartbeats forever but never answers is failed after 10 x timeout; the task still finishes',
    url,
    async run({ check }) {
      const origWarn = console.warn; console.warn = () => {};
      try {
        const made = [];
        class Beater { constructor() { made.push(this); } postMessage({ id }) { if (id && !this.hb) this.hb = setInterval(() => this.onmessage?.({ data: { hb: 1 } }), 5); } terminate() { clearInterval(this.hb); } }
        const T = new Threads(2, 4);
        const l = T.lane({ name: 'loop', create: () => new Beater(), local: () => m => m.x * 2, timeout: 20 });
        const v = await Promise.race([l.run({ x: 3 }), sleep(5000).then(() => 'hung')]);
        check('restarted although heartbeats kept coming; after 3 the lane answers locally', v === 6 && l.restarts === 3 && l.describe().where === 'main-thread', JSON.stringify({ v, ...l.describe() }));
        T.dispose();
      } finally { console.warn = origWarn; }
    },
  },
  {
    name: '[guard] threads decoders: an idle decoder is disposed and returns its worker; a use in between keeps it; the next load makes a new one',
    url,
    async run({ check }) {
      const T = new Threads(3, 4);
      const log = [];
      const assets = { engine: { threads: T, _decoders: null }, gltf: { setDRACOLoader: d => log.push(d ? 'set' : 'unset'), setKTX2Loader() {} }, _loaders: {}, _dec: {}, _decoderIdleMs: 60, draco: null, ktx2: null };
      const a = await hold(assets, 'draco');
      check('the decoder holds one budget slot while in use', T.decoders.has('draco') && T.used === 1 && !!assets.draco);
      const b = await hold(assets, 'draco');
      a.release(); await sleep(120);
      check('still used by the second load: kept', T.decoders.has('draco') && !!assets.draco);
      b.release();
      check('same loader instance for both users', a.loader === b.loader);
      await sleep(40);
      const c = await hold(assets, 'draco'); c.release();   // a new use inside the idle time restarts the wait
      await sleep(40);
      check('a use inside the idle time kept it', T.decoders.has('draco'));
      await sleep(120);
      check('idle: loader disposed, slot released, cache cleared, glTF loader detached', !T.decoders.has('draco') && T.used === 0 && assets.draco === null && !assets._loaders.draco && log.at(-1) === 'unset', JSON.stringify({ d: [...T.decoders], log }));
      const d = await hold(assets, 'draco'); d.release();
      check('the next load builds a new loader (a disposed DRACOLoader cannot be reused)', d.loader !== a.loader && T.decoders.has('draco'));
      await sleep(120);
      T.dispose();
    },
  },
];
