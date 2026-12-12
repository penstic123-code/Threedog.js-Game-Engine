// engine.assets.store (core/gen/store.js) under engine.gen, in Node: a fake dev cache (the same /__threedog/cache/ protocol the vite plugin answers) stands in for the dev server.
// Guards: a second start of the same world runs no generator; the key of a far cell is worked out from the action table alone (no upstream output read or made);
// two cells with the same output keep one file; bin files round trip exactly and zero-copy; eviction walks only the records holding an output; dispose saves the
// player-machine cache index after the last shard; cache hits do not rewrite the index each time and action shards are never evicted.
import { Threads } from '../../core/threads/Threads.js';
import { Gen } from '../../modules/gen/Gen.js';
import { GenStore, encodeBin, decodeBin } from '../../core/gen/store.js';
import { LocalCache } from '../../core/gen/localCache.js';
import { hashValue } from '../../core/base/hash.js';

const url = '/tests/threads/';

/** A cacheStore whose writes land a few ms later (as Cache Storage does), with a log of what was written in which order */
function slowBackend() {
  const files = new Map(), log = [];
  const later = () => new Promise(r => setTimeout(r, 5));
  return {
    files, log,
    get: async id => files.get(id) ?? null,
    put: async (id, b) => { await later(); files.set(id, b); log.push(id); },
    delete: async id => { files.delete(id); },
    list: async () => [...files.keys()],
  };
}
const indexIds = files => JSON.parse(new TextDecoder().decode(files.get('_index'))).map(e => e[0]);
const PREFIX = '/__threedog/cache/';

/** The plugin's cache in memory: files by name, the action table, and a log of every request (what a test asserts on) */
function fakeDevServer() {
  const files = new Map(), log = [];
  let actions = {};
  const fetch = async (u, init = {}) => {
    const name = u.slice(PREFIX.length), method = init.method ?? 'GET';
    log.push(method + ' ' + name);
    if (name === 'actions') {
      if (method === 'POST') { Object.assign(actions, JSON.parse(init.body)); return new Response('ok'); }
      return new Response(JSON.stringify({ actions, blobs: [...files.keys()].filter(k => k.endsWith('.bin')).map(k => k.slice(0, -4)) }));
    }
    if (method === 'PUT') { files.set(name, init.body); return new Response('ok'); }
    return files.has(name) ? new Response(files.get(name)) : new Response('', { status: 404 });
  };
  return { fetch, files, log, bins: () => log.filter(l => l.startsWith('GET') && l.endsWith('.bin')).length };
}

/** A Gen over its own store talking to `server`; cacheMinMs 0 stores every output, a huge one stores only the action table */
function session(server, kinds, counts, cacheMinMs = 0) {
  const store = new GenStore({ host: { fetch: server.fetch } });
  store.dev = true; store.cacheMinMs = cacheMinMs;
  const g = new Gen({ threads: new Threads(false), assets: { store } }, { seed: 4 });
  g.add(kinds(counts));
  return g;
}
const world = n => ({
  base: { name: 'base', run: () => { n.base++; return { v: Float32Array.of(1, 2, 3) }; } },
  mid: { name: 'mid', cell: 64, inputs: { b: 'base' }, run: ctx => { n.mid++; return { c: ctx.cell.cx, a: Float32Array.of(ctx.in.b.v[0], ctx.cell.cx) }; } },
  top: { name: 'top', cell: 64, inputs: { m: { from: 'mid', reach: 0 } }, run: ctx => { n.top++; return { sum: ctx.in.m.reduce((s, x) => s + x.out.c, 0), id: Uint32Array.of(ctx.cell.cx, ctx.cell.cz) }; } },
  empty: { name: 'empty', cell: 64, run: () => { n.empty++; return { z: Float32Array.of(9, 9, 9, 9) }; } },   // the same output in every cell: open ground
});
const zero = () => ({ base: 0, mid: 0, top: 0, empty: 0 });
const total = n => n.base + n.mid + n.top + n.empty;

export const specs = [
  {
    name: '[guard] gen store: the second start of the same world runs no generator (every output comes from the dev cache by its action-table key)',
    url,
    async run({ check }) {
      const server = fakeDevServer(), cells = [[5, 5], [-3, 2], [0, 0]];
      const n1 = zero(), a = session(server, world, n1);
      await a.store.ready();
      const first = [];
      for (const c of cells) first.push(await a.get('top', c));
      a.store.flush();
      check('the first start ran the generators', total(n1) > 0 && n1.top === 3, JSON.stringify(n1));
      const n2 = zero(), b = session(server, world, n2);
      const second = [];
      for (const c of cells) second.push(await b.get('top', c));
      check('second start: the generators ran 0 times', total(n2) === 0 && b.describe().runs === 0, JSON.stringify(n2));
      check('second start: the outputs are the same (hash) and their typed arrays came back whole', second.every((o, i) => hashValue(o) === hashValue(first[i]) && o.id instanceof Uint32Array), JSON.stringify(second.map(o => o.sum)));
      check('second start: the action table answered (every instance a hit)', b.describe().hits === 9 && b.describe().actions === 7, JSON.stringify(b.describe()));
    },
  },
  {
    name: '[guard] gen store: the key of a far cell is worked out from the action table alone, no upstream output is read from disk or made again',
    url,
    async run({ check }) {
      const server = fakeDevServer(), far = [40, 40];
      const a = session(server, world, zero(), 1e9);   // only the action table is kept: nothing is dear enough to store as bytes
      await a.store.ready();
      await a.get('top', far);
      a.store.flush();
      const n = zero(), b = session(server, world, n, 1e9);
      await b.store.ready();
      const node = await b._node('top', far, 0, [], {});
      check('the key and the record of a cell are known without running anything', node.key.length === 16 && node.rec.outHash.length === 16 && total(n) === 0, JSON.stringify(n));
      check('no upstream file was read for it (only the action table was asked)', server.bins() === 0 && b.store.stats.reads === 0, JSON.stringify(server.log));
      const out = await b.get('top', far);
      check('the bytes were not stored, so asking for the value makes it (and only then)', n.top === 1 && out.id[0] === 40, JSON.stringify(n));
    },
  },
  {
    name: '[guard] gen store: two cells with the same output keep one copy of the bytes',
    url,
    async run({ check }) {
      const server = fakeDevServer(), n = zero(), g = session(server, world, n);
      await g.store.ready();
      const a = await g.get('empty', [0, 0]), b = await g.get('empty', [1, 0]), c = await g.get('empty', [2, -1]);
      await new Promise(r => setTimeout(r, 0));
      const puts = server.log.filter(l => l.startsWith('PUT') && l.endsWith('.bin'));
      check('three cells ran, the three outputs are equal', n.empty === 3 && hashValue(a) === hashValue(b) && hashValue(b) === hashValue(c), JSON.stringify(n));
      check('one .bin file was written for the three', puts.length === 1 && [...server.files.keys()].filter(k => k.endsWith('.bin')).length === 1, JSON.stringify(puts));
      check('each cell still has its own action-table entry', g.store.actions.size === 3 && g.store.stats.dedup === 2, JSON.stringify({ actions: g.store.actions.size, dedup: g.store.stats.dedup }));
    },
  },
  {
    name: 'gen store: bin files round trip plain data exactly (same hash), typed arrays are views on the one buffer, 8-aligned',
    url,
    async run({ check }) {
      const value = { name: 'x', list: [1, 'two', null, [3.5, { deep: true }]], nums: { nan: NaN, inf: Infinity, ninf: -Infinity, nz: -0, undef: undefined },
        f32: Float32Array.of(1.5, -2, 3), u32: Uint32Array.of(7, 8, 9, 10, 11), u8: Uint8Array.of(1, 2, 3), f64: Float64Array.of(0.1, 0.2), inner: { more: [Int16Array.of(-1, 2)] }, empty: new Float32Array(0) };
      const buf = encodeBin(value), back = decodeBin(buf);
      check('the hash of the value read back is the hash of the value written', hashValue(back) === hashValue(value), `${hashValue(back)} vs ${hashValue(value)}`);
      check('NaN, Infinity and -0 come back as they were', Number.isNaN(back.nums.nan) && back.nums.inf === Infinity && back.nums.ninf === -Infinity && Object.is(back.nums.nz, -0) && 'undef' in back.nums && back.nums.undef === undefined);
      const arrays = [back.f32, back.u32, back.u8, back.f64, back.inner.more[0]];
      check('every typed array is a view on the one buffer (no copy) at an 8-aligned offset', arrays.every(a => a.buffer === buf && a.byteOffset % 8 === 0), JSON.stringify(arrays.map(a => a.byteOffset)));
      let bad = '';
      try { decodeBin(buf.slice(0, buf.byteLength - 8)); } catch (e) { bad += 'cut '; }
      try { decodeBin(new ArrayBuffer(16)); } catch (e) { bad += 'magic'; }
      check('a file cut short or not a bin throws (the store then makes the output again)', bad === 'cut magic', bad);
    },
  },
  {
    name: 'gen store: outputs held in memory stay under the budget (least recently used leave first) and come back from the content table when asked for again',
    url,
    async run({ check }) {
      const server = fakeDevServer(), n = zero();
      // every cell's output is a 1 KiB array; the budget holds two of them
      const big = c => ({ big: { name: 'big', cell: 64, run: ctx => { c.mid++; return { a: new Float32Array(256).fill(ctx.cell.cx) }; } } });
      const a = session(server, big, n);
      a.store.budget = () => 2500;
      await a.store.ready();
      const cells = [[0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0]];
      for (const c of cells) await a.get('big', c);
      const held = a.store.held, evicted = a.store.stats.evicted, ran = n.mid;
      check('six 1 KiB outputs were made and no more than the budget stays in memory', ran === 6 && held <= 2500 && held >= 1024, JSON.stringify({ ran, held }));
      check('the ones used longest ago were dropped, the latest two are still held', evicted === 4 && [...a.store.actions.values()].filter(r => r.out).length === 2, JSON.stringify({ evicted }));
      const again = await a.get('big', [0, 0]);
      check('asking for a dropped output reads it back from the content table: same bytes, no generator run', n.mid === 6 && again.a[0] === 0 && again.a.length === 256 && server.bins() >= 1, JSON.stringify({ ran: n.mid, bins: server.bins() }));
      check('the read-back counts against the budget too', a.store.held <= 2500, String(a.store.held));
    },
  },
  {
    name: 'gen store: over budget, eviction walks only the records that hold an output, least recently used first, beside a large action table',
    url,
    serial: true,   // judges a measured time
    async run({ check }) {
      // eviction: a big action table with few held outputs; the walk touches only the held ones, least recently used first
      const s = new GenStore({ host: {} });
      for (let i = 0; i < 50_000; i++) s.actions.set('cold' + i, { outHash: 'h' + i, bytes: 10, ms: 1, out: null });
      s.budget = () => 300;
      const rec = k => ({ outHash: 'o' + k, bytes: 100, ms: 1, out: { k } });
      for (const k of ['a', 'b', 'c']) s.record(k, rec(k));
      s.touch(s.action('a'));   // a is now the most recently used: b goes first
      s.record('d', rec('d'));
      check('over budget: the least recently used output (b) is dropped, the touched one (a) stays', !s.action('b').out && s.action('a').out && s.action('c').out && s.action('d').out && s.held === 300, `held ${s.held}`);
      check('only records that hold an output are in the eviction list', s._lru.size === 3, `lru ${s._lru.size}`);
      s.keep(s.action('b'), { k: 'b' });   // read back: b is the newest, c (oldest now) leaves
      check('an output given back counts as a use and evicts the oldest other one', s.action('b').out && !s.action('c').out && s.held === 300 && s.stats.evicted === 2, `held ${s.held} evicted ${s.stats.evicted}`);
      s.record('a', rec('a'));   // a record replaced under the same key: the old one leaves the list
      check('a replaced record is not left in the eviction list', s._lru.size === 3 && s.held === 300, `lru ${s._lru.size} held ${s.held}`);
      const t0 = performance.now();
      for (let i = 0; i < 2000; i++) s.record('n' + i, rec('n' + i));
      const ms = performance.now() - t0;
      check('2000 records over budget beside a 50 000-entry table stay cheap (each eviction walks the held outputs only)', ms < 200 && s.held <= 300, `${ms.toFixed(1)} ms`);
    },
  },
  {
    name: 'gen store: dispose writes the last action shard before the player-machine cache index that lists it, and leaves no timer',
    url,
    async run({ check }) {
      // dispose: the last shard lands before the index that lists it, and no timer is left behind
      const be = slowBackend(), g = new GenStore({ host: {} });
      g.local = await new LocalCache(be).open();
      g.record('k1', { outHash: 'x1', bytes: 4, ms: 50, out: { v: new Float32Array(1) } });   // dear enough: its output goes to the cache too
      await g.dispose();
      check('after dispose the saved index lists the action shard and the output', ['a0', 'ox1'].every(id => indexIds(be.files).includes(id)), JSON.stringify(indexIds(be.files)));
      check('the index is written after the shard', be.log.lastIndexOf('_index') > be.log.indexOf('a0'), be.log.join());
      check('no flush timer is left after dispose', g._timer === null && g.local._timer === null);
    },
  },
  {
    name: 'gen store: player-machine cache hits do not rewrite the index each time, and action shards are never evicted to make room',
    url,
    async run({ check }) {
      // reads do not rewrite the index each time; action shards are never evicted to make room
      const b2 = slowBackend(), c = await new LocalCache(b2, { maxBytes: 100, pinned: 'a' }).open();
      await c.put('a0', new ArrayBuffer(30)); await c.put('o1', new ArrayBuffer(30)); await c.flush();
      const writes = b2.log.length;
      for (let i = 0; i < 20; i++) await c.get('o1');
      await new Promise(r => setTimeout(r, 400));   // past the write debounce: a hit waits much longer
      check('20 cache hits write no index within the write debounce', b2.log.length === writes, b2.log.slice(writes).join());
      await c.put('o2', new ArrayBuffer(60));   // needs 20 more bytes: o1 goes even though the shard a0 was used longer ago
      check('the action shard is not evicted, an output is', c.has('a0') && !c.has('o1') && c.has('o2'), JSON.stringify([...c.index.keys()]));
      check('a write that only fits by evicting a shard is left out', !(await c.put('o3', new ArrayBuffer(80))) && c.has('a0'), JSON.stringify([...c.index.keys()]));
      await c.flush();
      check('no hit timer is left after the index is saved', c._timer === null);
    },
  },
];
