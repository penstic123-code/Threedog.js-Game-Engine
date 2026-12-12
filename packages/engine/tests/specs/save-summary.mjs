// [guard] saves.list() carries the parts a game marked `summary: true`, read from the stored save text (not from live game state), migrated to the current shape,
// and re-read after each new save. Without it a start screen would keep a second copy of level / gold / play time. Run: threedog test "Save summary"
export const specs = [
  {
    name: '[guard] Save summary: list() rows hold the summary parts, from stored text, migrated, and fresh after the next save',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {}, name = 'save-summary-' + Math.random();
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        let gold = 5;
        const E = mk(createEngine, name);
        await E.start();
        E.saves.define('hero', { save: () => ({ gold }), load: d => { gold = d.gold; }, summary: true });
        E.saves.define('big', { save: () => ({ n: 1 }), load() {} });
        await E.saves.save('s1');
        out.first = E.saves.list().find(x => x.slot === 's1').summary;
        gold = 9; await E.saves.save('s1');                                    // data changed: the cached summary must go
        out.second = E.saves.list().find(x => x.slot === 's1').summary;
        await E.saves.flush?.();
        E.dispose();
        // a new engine of the same game: the summary comes from the stored text while the game's own state is still the default
        const F = mk(createEngine, name);
        await F.start();
        gold = -1;
        F.saves.define('hero', { save: () => ({ gold }), load() {}, summary: true });
        out.reopened = F.saves.list().find(x => x.slot === 's1')?.summary;
        // a version 1 save lists in the shape version 2 reads
        const old = { format: 1, savedAt: 1, versions: { vh: 1 }, parts: { vh: { gold: 7 } } };
        F.saves.define('vh', { version: 2, migrate: { 1: d => ({ ...d, coins: d.gold }) }, save: () => ({}), load() {}, summary: true });
        await F.saves.import(btoa(unescape(encodeURIComponent(JSON.stringify(old)))), 'old');
        out.migrated = F.saves.list().find(x => x.slot === 'old')?.summary;
        F.dispose();
        [console.error, console.warn] = quiet;
        return out;
      });
      check('first list() carries the marked part only', JSON.stringify(r.first) === '{"hero":{"gold":5}}', JSON.stringify(r.first));
      check('a newer save replaces the cached summary', r.second?.hero?.gold === 9, JSON.stringify(r.second));
      check('a new engine lists the stored summary, not live state', r.reopened?.hero?.gold === 9, JSON.stringify(r.reopened));
      check('an old version lists migrated', r.migrated?.vh?.coins === 7, JSON.stringify(r.migrated));
    },
  },
  {
    name: '[guard] Save summary: memory keeps only summaries (no save text; the store lists rows without text); an old save without a summary gets one from its text, once',
    url: '/tests/threads/',
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {}, name = 'save-summary-mem-' + Math.random();
        const heap = () => performance.memory?.usedJSHeapSize ?? 0;
        const parts = Array.from({ length: 40 }, () => { const a = []; for (let i = 0; i < 6500; i++) a.push({ id: i, x: i * 0.37, y: i * 1.13, name: 'tree-' + i, tags: [i % 7, i % 11] }); return a; });
        const defineAll = E => { E.saves.define('hero', { save: () => ({ gold: 5 }), load() {}, summary: true }); parts.forEach((d, i) => E.saves.define('w' + i, { save: () => d, load() {} })); };
        const E = mk(createEngine, name);
        defineAll(E);
        await E.start();
        const h0 = heap();
        for (const slot of ['auto-1', 'auto-2', 'auto-3']) await E.saves.save(slot);   // keep: 3 of a ~20 MB world
        await E.saves.flush();
        const S = E.saves, len = (await S._text('auto-1')).length;
        out.textChars = 3 * len;
        out.heldChars = JSON.stringify([...S._meta, ...S._sum]).length;   // everything the saves keep per slot
        out.noJsonMap = S._json === undefined;
        out.heapGrowthMB = (heap() - h0) / 1048576;
        // an old save: a row written before summaries existed (summary null), with the text in it
        const old = JSON.stringify({ format: 1, savedAt: 1, versions: { hero: 1 }, parts: { hero: { gold: 7 } } });
        await S.store.putSlot('old', 1, old, 'old:1', undefined, null);
        await S.flush(); E.dispose();
        const F = mk(createEngine, name);
        defineAll(F);
        await F.start();   // waits for the summaries of old rows
        out.rows = (await F.saves.store.slots()).map(x => ({ slot: x.slot, hasText: 'json' in x, summary: x.summary }));
        out.old = F.saves.list().find(x => x.slot === 'old')?.summary;
        out.auto = F.saves.list().find(x => x.slot === 'auto-1')?.summary;
        out.text = (await F.saves._text('old')) === old;
        F.dispose();
        return out;
      });
      check('no slot text is held in memory', r.noJsonMap, JSON.stringify(r));
      check('what the saves keep per slot is a small fraction of the texts (' + r.heldChars + ' chars vs ' + r.textChars + ', heap growth ' + r.heapGrowthMB?.toFixed(1) + ' MB)', r.heldChars < r.textChars / 1000, JSON.stringify(r));
      check('the store lists rows without text, with a summary', r.rows.length === 4 && r.rows.every(x => !x.hasText), JSON.stringify(r.rows));
      check('a save made by this build lists its summary from the first boot after', r.auto?.hero?.gold === 5, JSON.stringify(r.auto));
      check('an old save lists a summary built from its text, and the text is still readable', r.old?.hero?.gold === 7 && r.text, JSON.stringify(r.old));
      check('the built summary is stored beside the save', r.rows.find(x => x.slot === 'old')?.summary?.parts?.hero?.gold === 7, JSON.stringify(r.rows));
    },
  },
];
