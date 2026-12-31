// The player-machine cache of generated outputs (core/gen/localCache.js, host.cacheStore): save safety under the shared origin quota, the byte cap over a long walk, and that a release
// start (no dev server) takes everything from the cache. Run: npm test -- "gen cache"
import { LocalCache } from '../../core/gen/localCache.js';

const url = '/tests/gen-town/';
const buf = n => new ArrayBuffer(n);

/** One origin quota shared by "saves" and the cache, as in a browser: every write counts against it and one that does not fit throws (QuotaExceededError) */
function origin(quota, others) {
  const o = { quota, others, files: new Map(), failed: 0 };
  o.usage = () => o.others + [...o.files.values()].reduce((s, b) => s + b.byteLength, 0);
  o.backend = {
    get: async id => o.files.get(id) ?? null,
    put: async (id, b) => { if (o.usage() - (o.files.get(id)?.byteLength ?? 0) + b.byteLength > o.quota) { o.failed++; throw new Error('QuotaExceededError'); } o.files.set(id, b); },
    delete: async id => { o.files.delete(id); },
    list: async () => [...o.files.keys()],
    quota: async () => ({ usage: o.usage(), quota: o.quota }),
    persist: async () => false,
  };
  /** a save: IndexedDB in the same bucket */
  o.save = n => { if (o.usage() + n > o.quota) { o.failed++; return false; } o.others += n; return true; };
  return o;
}

export const specs = [
  {
    name: 'gen cache: open removes files the index does not list (a crash between a file write and the index save)',
    url,
    async run({ check }) {
      const o = origin(1e9, 0), a = await new LocalCache(o.backend).open();
      await a.put('kept', buf(10)); await a.flush();
      o.files.set('orphan', buf(20));   // written, index never saved
      const b = await new LocalCache(o.backend).open();
      check('the orphan is gone and the listed file stays', !o.files.has('orphan') && o.files.has('kept') && b.has('kept'), [...o.files.keys()].join());
    },
  },
  {
    name: 'gen cache: quota nearly full -> the cache stops writing at half of what is left (evicting its own files first) and a save still succeeds',
    url,
    async run({ check }) {
      const o = origin(1000, 850), c = await new LocalCache(o.backend, { maxBytes: 1e9 }).open();   // 150 left: the cache may hold 75
      check('a file that fits is written', await c.put('o1', buf(60)) && c.has('o1'), JSON.stringify(c.describe()));
      check('the next one evicts the first (least recently used) instead of growing', await c.put('o2', buf(60)) && !c.has('o1') && c.has('o2') && c.bytes === 60, JSON.stringify(c.describe()));
      check('one larger than the whole share is left out (not written)', !(await c.put('o3', buf(100))) && !c.has('o3') && c.stats.skipped === 1, JSON.stringify(c.describe()));
      check('a save of the other half of what was left still succeeds', o.save(75) && o.failed === 0, 'usage ' + o.usage() + ' of ' + o.quota);
      // everything else fills the bucket: nothing may be written, and what the cache holds goes first when the room shrinks
      const full = origin(1000, 990), d = await new LocalCache(full.backend).open();   // 10 left: 5 for the cache
      check('with the origin full the cache writes nothing and no write is even tried', !(await d.put('o1', buf(6))) && full.files.size === 0 && full.failed === 0, JSON.stringify(d.describe()));
      const shrink = origin(1000, 100), e = await new LocalCache(shrink.backend).open();
      await e.put('o1', buf(300)); await e.put('o2', buf(100));
      shrink.others = 700;   // the saves grew: 300 left, the cache may hold 150
      check('when the saves grow the cache gives room back on its next write', await e.put('o3', buf(50)) && e.bytes <= 150 && shrink.save(100), JSON.stringify(e.describe()));
      // a backend that refuses the write (no estimate to warn it) only costs a skipped write
      const blind = origin(100, 0); blind.backend.quota = async () => null;
      const f = await new LocalCache(blind.backend, { maxBytes: 1e9 }).open();
      check('a refused write is skipped, not thrown', !(await f.put('o1', buf(500))) && f.stats.skipped === 1 && f.bytes === 0, JSON.stringify(f.describe()));
    },
  },
  {
    name: 'gen cache: with a 1 GB cap a long walk (100 GB of outputs) never takes the cache over the cap, and what was used last is still there',
    url,
    async run({ check }) {
      const sizes = new Map(), backend = { get: async () => buf(1), put: async (id, b) => { sizes.set(id, b.byteLength); }, delete: async id => { sizes.delete(id); }, quota: async () => null, persist: async () => true };
      const c = await new LocalCache(backend, { maxBytes: 1024 ** 3 }).open();
      let seed = 7, worst = 0, written = 0;
      const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
      const fake = n => ({ byteLength: n });   // sizes only: no 100 GB is allocated
      for (let i = 0; i < 5000; i++) {
        const n = Math.floor(2e6 + rnd() * 38e6);   // 2..40 MB
        if (await c.put('o' + i, fake(n))) written += n;
        const held = [...sizes.values()].reduce((s, x) => s + x, 0);
        worst = Math.max(worst, c.bytes, held);
        if (i === 4999) check('the index and the backend hold the same bytes', held === c.bytes, held + ' vs ' + c.bytes);
      }
      check('the cache never held more than the 1 GB cap (peak ' + (worst / 1024 ** 2).toFixed(0) + ' MB of ' + (written / 1024 ** 3).toFixed(0) + ' GB written)', worst <= 1024 ** 3 && written > 50 * 1024 ** 3, 'peak ' + worst);
      check('the last files written are still held, the first ones are gone', c.has('o4999') && c.has('o4990') && !c.has('o0'), JSON.stringify(c.describe()));
    },
  },
  {
    name: 'gen cache: a release start (no dev server) takes the second entry from the browser cache and generates 0; changing one generator misses only that kind',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, gens } = threedogGenTown, cells = [[0, 0], [1, 0], [0, 1]];
        await caches.delete('threedog-gen:' + location.pathname);
        const session = async (kinds, tag) => {
          const E = make({ threads: false, saveKey: 'gen-cache-' + tag, kinds });
          E.assets.store.dev = false; E.assets.store.cacheMinMs = 0;   // a release: no dev cache answers, the browser's Cache Storage is all there is
          await E.start();
          await E.assets.store.ready();
          for (const c of cells) await E.gen.get('buildings', c);
          await E.assets.store.flush();
          const d = E.gen.describe(), out = { runs: d.runs, byKind: Object.fromEntries(Object.entries(d.byKind).map(([k, v]) => [k, v.runs])), hits: d.hits, local: E.assets.store.local?.describe(), tables: Object.keys(d.chunks) };
          E.dispose();
          return out;
        };
        // Only the requested cells participate in this cache test. A visible
        // cell's fixed-tick collision fallback must not wait for Cache Storage.
        // Preserve the non-enumerable bundled code hash on the data-only copy.
        const kinds = Object.fromEntries(Object.entries(gens).filter(([, k]) => k.engine !== 'proxy').map(([name, kind]) => {
          if (!kind.show) return [name, kind];
          const descriptors = Object.getOwnPropertyDescriptors(kind);
          delete descriptors.show;
          return [name, Object.defineProperties({}, descriptors)];
        }));
        const first = await session(kinds, 'a'), second = await session(kinds, 'b');
        // one generator changed (its code, not its output): a plain copy has no build-time code hash, so it hashes its own source text
        const edited = { ...kinds, district: { ...kinds.district, run: ctx => kinds.district.run(ctx) } };
        const third = await session(edited, 'c');
        return { first, second, third, persisted: first.local?.persisted };
      });
      const { first, second, third } = r;
      check('only explicit requests contributed to generation counts', [first, second, third].every(s => s.tables.length === 0), JSON.stringify(r));
      check('the first start generated and wrote to the cache', first.runs > 0 && first.local?.writes > 0, JSON.stringify(first));
      check('the second start (same cache, no dev server) generated 0 and hit every instance', second.runs === 0 && second.hits > 0, JSON.stringify(second));
      const ran = Object.entries(third.byKind).filter(([, n]) => n > 0).map(([k]) => k);
      check('one generator changed: only that kind missed (the others hit by their keys, the changed one produced the same output)', ran.length === 1 && ran[0] === 'district', JSON.stringify(third));
    },
  },
];
