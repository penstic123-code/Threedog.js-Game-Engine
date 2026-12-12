// [guard] The save pipeline (autosave stall, summaries in memory, autosave rotation, typed arrays, native store): one item per fix, each reproduces its audit case.
const PAGE = '/tests/threads/';
const BIG = `(n) => { const a = []; for (let i = 0; i < n; i++) a.push({ id: i, x: i * 0.37, y: i * 1.13, name: 'tree-' + i, tags: [i % 7, i % 11] }); return a; }`;

export const specs = [
  {
    name: 'Save pipeline: a part is stringified without a replacer (V8 fast path); NaN is still found by path, a legitimate null is not an error',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-plain', ui: { title: { title: 'T' } } });
        let part = { list: [1, 2, null], who: null };
        E.saves.define('spPlain', { save: () => part, load() {} });
        await E.start();
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const real = JSON.stringify; let replacers = 0;
        JSON.stringify = (v, rep, ...rest) => { if (typeof rep === 'function') replacers++; return real(v, rep, ...rest); };
        const nullOk = await E.saves.save('p1');
        part = { pos: [1, NaN] };
        const nanOk = await E.saves.save('p2');
        JSON.stringify = real;
        [console.error, console.warn] = quiet;
        const out = { replacers, nullOk, nanOk, kept: await E.saves.check('p1'), none: await E.saves.check('p2'), dev: E.dev.error?.message ?? '' };
        E.dev.error = null; E.dispose();
        return out;
      });
      check('saving a part never passes a replacer function to JSON.stringify', r.replacers === 0, JSON.stringify(r));
      check('a part holding a legitimate null saves and reads back', r.nullOk === true && r.kept === null, JSON.stringify(r));
      check('a NaN deep in a part is still refused, naming the path, and nothing is written', r.nanOk === false && r.none === 'missing' && /pos\[1\]/.test(r.dev), JSON.stringify(r));
    },
  },
  {
    serial: true,   // a frame-time bound: other pages beside it make its frames long
    name: 'Save pipeline: a live autosave of a ~20 MB world is one moment: an item moving world -> inventory meanwhile is neither duplicated nor lost; gameplay pauses briefly, no long frame',
    url: PAGE,
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-live', ui: { title: { title: 'T' } } });
        // a world is many parts (cells, fauna, chronicle ...): 40 parts of ~0.5 MB, 20.8 MB together; the item sits on the ground (first part) or in the bag (last)
        const mk = (0, eval)(mkBig), parts = Array.from({ length: 40 }, () => mk(6500));
        const ground = new Set(['sword']), bag = new Set();
        E.saves.define('spGround', { save: () => ({ items: [...ground] }), load() {} });
        parts.forEach((d, i) => E.saves.define('spWorld' + i, { save: () => d, load() {} }));
        E.saves.define('spBag', { save: () => ({ items: [...bag] }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        const len = parts.reduce((n, d) => n + JSON.stringify(d).length, 0);
        // the player picks the sword up on the fixed step after the autosave started
        let asked = -1, written = null;
        E.saves.autosave(0.5 / 60);   // every 0.5 fixed seconds
        { const f = E.saves._ask.bind(E.saves); E.saves._ask = (...a) => { if (asked < 0) asked = E.time.tick; return f(...a); }; }
        E.onFixed(() => { if (asked >= 0 && E.time.tick > asked && ground.delete('sword')) bag.add('sword'); });
        const done = new Promise(res => { written = res; });
        E.events.on('save:written', slot => written(slot));
        let worst = 0, last = performance.now(), frozenFrames = 0, frozenMs = 0;
        let was = false;   // the frames of the pause and the one after it (the write is queued there): the frames the save can make long
        const fr = E.onFrame(() => { const now = performance.now(), f = E.time.frozen; if (f || was) worst = Math.max(worst, now - last); if (f) { frozenFrames++; frozenMs += now - last; } was = f; last = now; });
        E._tools.resume();   // live loop: real frames
        const ok = await Promise.race([done.then(() => true), new Promise(res => setTimeout(() => res(false), 20000))]);
        E.saves.autosave(60).remove();
        await new Promise(res => setTimeout(res, 200));
        fr.remove();
        await E.saves.flush();
        const text = await E.saves._text('auto'), d = JSON.parse(text);
        const out = { len, ok, worstMs: worst, frozenFrames, frozenMs, ground: d.parts.spGround.items, bag: d.parts.spBag?.items ?? [], moved: bag.has('sword') };
        E.dispose();
        return out;
      }, BIG);
      console.log('LIVE', JSON.stringify(r));
      check('the live save of a ~20 MB world completes', r.ok && r.len > 15e6, JSON.stringify(r));
      check('the sword is in exactly one place in the autosave (on the ground: the tick the save started)', r.ground.join() === 'sword' && r.bag.length === 0 && r.moved, JSON.stringify(r));
      // alone about 20-25 ms (the store takes the text as a Blob, so no 20 MB string is cloned on a frame); 50 leaves room for 6 test pages sharing the CPU. Before: one 89 ms frame (master) or a save stitched over 22 steps (b/fx2)
      check(`no frame is a long hitch while saving (worst ${r.worstMs?.toFixed(1)} ms, gameplay frozen ${r.frozenMs?.toFixed(0)} ms over ${r.frozenFrames} frames)`, r.worstMs < 50 && r.frozenFrames >= 2, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a load asked from a frozen menu while an autosave is half taken never stitches two playthroughs into one save',
    url: PAGE,
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-stitch', ui: { title: { title: 'T' } } });
        const mk = (0, eval)(mkBig), parts = Array.from({ length: 30 }, () => mk(6500));
        let who = 'new';
        E.saves.define('spWhoA', { save: () => ({ who }), load: d => { who = d.who; } });
        parts.forEach((d, i) => E.saves.define('spFill' + i, { save: () => d, load() {} }));
        E.saves.define('spWhoZ', { save: () => ({ who }), load: d => { who = d.who; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        await E.saves.save('other');   // the playthrough the player loads from the menu
        who = 'old';
        let started = false, loaded = null, written = null;
        E.saves.autosave(0.5 / 60);
        { const f = E.saves._ask.bind(E.saves); E.saves._ask = (...a) => { started = true; return f(...a); }; }
        // the frame after the autosave began: Esc menu (a freeze), Load
        const fr = E.onFrame(() => { if (started && !loaded) { const menu = E.time.freeze('menu'); loaded = E.session.load('other').finally(() => menu.remove()); } });
        const done = new Promise(res => { written = res; });
        E.events.on('save:written', slot => { if (slot === 'auto') written(); });
        E._tools.resume();
        const ok = await Promise.race([done.then(() => true), new Promise(res => setTimeout(() => res(false), 20000))]);
        E.saves.autosave(60).remove(); fr.remove();
        const loadOk = await loaded;
        await E.saves.flush();
        const d = JSON.parse(await E.saves._text('auto'));
        const out = { ok, loadOk, a: d.parts.spWhoA.who, z: d.parts.spWhoZ.who, now: who };
        E.dispose();
        return out;
      }, BIG);
      check('the autosave holds one playthrough (first and last part agree)', r.ok && r.a === r.z, JSON.stringify(r));
      check('the load still happens, after the save', r.loadOk === true && r.now === 'new', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: the saved content does not depend on machine speed (the frame share), and an op between two parts makes the walk start again',
    url: PAGE,
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-speed', ui: { title: { title: 'T' } } });
        let gold = 0, chest = 'shut';
        const big = Array.from({ length: 20000 }, (_, i) => ({ i, s: 'x' + i }));
        E.saves.define('spChest', { save: () => ({ chest }), load() {} });
        for (let i = 0; i < 12; i++) E.saves.define('spFill' + i, { save: () => big, load() {} });
        E.saves.define('spGold', { save: () => ({ gold }), load() {} });
        E.ops.define('chest.open', { run() { chest = 'open'; gold += 10; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.onFixed(() => { gold++; });   // the simulation keeps changing gold every tick
        E._tools.resume();
        await new Promise(res => setTimeout(res, 200));
        // what is saved is the state of the tick save() was asked on, however many frames taking it lasts
        const got = [];
        for (const share of [0.001, 1]) {
          E.jobs.budgetShare = share; E.jobs.loadingShare = share;
          const want = gold;
          await E.saves.save('s' + share);
          got.push([want, JSON.parse(await E.saves._text('s' + share)).parts.spGold.gold]);
        }
        // a UI op on a frame while the save is half taken: the save is still one state (chest open with its gold, or shut without)
        E.jobs.budgetShare = E.jobs.loadingShare = 0.001;
        let fired = false;
        const fr = E.onFrame(() => { if (!fired && E.time.frozen) { fired = true; E.ops.run('chest.open'); } });
        const want = gold;
        await E.saves.save('op');
        fr.remove();
        const d = JSON.parse(await E.saves._text('op'));
        const out = { got, fired, chest: d.parts.spChest.chest, gold: d.parts.spGold.gold, want };
        E.dispose();
        return out;
      });
      check('at a tiny and at a whole frame share the save holds the state of the tick it was asked on', r.got.every(([w, g]) => w === g), JSON.stringify(r));
      check('an op fired between two parts is in every part or in none (chest open and its +10 gold together)', r.fired && r.chest === 'open' && r.gold === r.want + 10, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: autosave(min, { keep }) rotates auto-1..n, overwrites the oldest first, and Continue takes the newest readable one',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-rot', ui: { title: { title: 'T' } } });
        let n = 0, got = -1;
        E.saves.define('spRot', { save: () => ({ n: ++n }), load: d => { got = d.n; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        n = 0;
        const realNow = Date.now; let clock = realNow(); Date.now = () => clock += 1000;   // saves made within one millisecond would tie for "newest"
        let bad = ''; try { E.saves.autosave(1, { keep: 0 }); } catch (e) { bad = e.code; }
        E.saves.autosave(0.01, { keep: 3 });
        // each autosave is one write of the state at that moment: n counts them. _commit runs once per save, before its async write
        const writes = [], end = E.saves._commit.bind(E.saves);
        E.saves._commit = (slot, r) => { writes.push({ slot, n }); return end(slot, r); };
        for (let i = 0; i < 400 && writes.length < 5; i++) E.dev.step(1 / 60);   // asks pile up in one synchronous batch (nothing is written until it ends): each must still get its own slot in turn
        await E.saves.flush();
        // the newest autosave is damaged: the title's Continue loads the one before it
        const newest = writes.at(-1).slot; await E.saves._put(newest, '{broken', Date.now());
        E.saves._commit = end;
        E.saves.autosave(60).remove();   // stop the rotation
        await E.session.quit();
        E.dev.step(0.1); await new Promise(res => setTimeout(res, 100));
        got = -1;   // quit loaded the new-game state
        const btn = [...document.querySelectorAll('button')].find(b => /^(Continue|继续)$/.test(b.textContent.trim()));
        btn?.click();
        for (let i = 0; i < 50 && got < 0; i++) await new Promise(res => setTimeout(res, 20));
        Date.now = realNow;
        E.dispose();
        return { bad, writes, newest, got, hasBtn: !!btn };
      });
      check('keep: 0 is refused with save-autosave', r.bad === 'save-autosave', JSON.stringify(r));
      check('keep 3 fills auto-1..3, then overwrites the oldest each time', r.writes.length >= 5 && r.writes.every((w, i) => w.slot === `auto-${i % 3 + 1}`), JSON.stringify(r));
      check('Continue skips a damaged newest autosave and loads the one before it', r.hasBtn && r.got === r.writes.at(-2).n, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: every autosave writer shares one slot rule (time.skip({ save: true }) joins the keep-3 rotation); a save, load, check or export without a slot name is refused',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-one', ui: { title: { title: 'T' } } });
        E.saves.define('spOne', { save: () => ({ n: 1 }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.saves.autosave(60, { keep: 3 });
        const next = E.saves.autoSlot();
        await E.time.skip({ seconds: 5, save: true }); await E.saves.flush();
        const slots = E.saves.list().map(s => s.slot);
        const refused = {};
        for (const fn of ['save', 'load', 'check', 'export', 'exportFile']) { try { await E.saves[fn](); refused[fn] = 'accepted'; } catch (e) { refused[fn] = e.code; } }
        E.dispose();
        return { next, slots, refused };
      });
      check('the next autosave slot is auto-1 with keep 3', r.next === 'auto-1', JSON.stringify(r));
      check('time.skip({ save: true }) wrote the rotation slot, not a stray "auto"', r.slots.join() === 'auto-1', JSON.stringify(r));
      check('a slot-less save / load / check / export is refused with module-params', Object.values(r.refused).every(c => c === 'module-params'), JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a live save freezes gameplay before it waits for the data readback (no fixed step runs in between)',
    url: PAGE,
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-frz', ui: { title: { title: 'T' } } });
        let tickAtPart = -1;
        E.saves.define('spFrz', { save: () => { if (tickAtPart < 0) tickAtPart = E.time.tick; return { t: 1 }; }, load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E._tools.resume();   // the real-time loop: fixed steps run between frames
        await new Promise(res => setTimeout(res, 150));
        // a readback in flight (native GPU columns, an async host step): the read waits for it before it takes the parts
        const wait = E.saves._replace, real = wait._beforeAccess.bind(wait);
        wait._beforeAccess = () => new Promise(res => setTimeout(() => res(), 300));
        const asked = E.time.tick; tickAtPart = -1;
        const ok = await E.saves.save('frz');
        wait._beforeAccess = real;
        const out = { ok, ticksWaiting: tickAtPart - asked, frozenName: [...E.mod.get('freeze').names()].join() };
        E.dispose();
        return out;
      });
      check('the save finished', r.ok === true, JSON.stringify(r));
      check('no fixed step ran while the read waited for the readback', r.ticksWaiting === 0, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a part whose save() runs an op does not hang the live save (the last walk is not compared with ops._seq)',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-opsave', ui: { title: { title: 'T' } } });
        let opsRun = 0;
        E.ops.define('sp.noop', { run() { opsRun++; } });
        E.saves.define('spOp', { save: () => { E.ops.run('sp.noop'); return { n: opsRun }; }, load() {} });   // a part that runs an op each time it is taken
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E._tools.resume();
        await new Promise(res => setTimeout(res, 100));
        const base = opsRun;
        const ok = await E.saves.save('opsave');
        const out = { ok, walks: opsRun - base };
        E.dispose();
        return out;
      });
      check('the save finished', r.ok === true, JSON.stringify(r));
      check('it started over at most RETAKES (3) times, then took the parts once more: 4 walks', r.walks === 4, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: with an autosave running, a tab that goes to the background saves once into the autosave slot (a visible blur does not)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-hide', ui: { title: { title: 'T' } } });
        E.saves.define('spHide', { save: () => ({ n: 1 }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        const slots = async () => { await E.saves.flush(); return E.saves.list().map(s => s.slot).join(); };
        const out = {};
        E.events.emit('page:blur', { focused: false, visible: true });
        out.noAutosave = await slots();   // no autosave running: nothing happens
        const h = E.saves.autosave(60);
        E.events.emit('page:blur', { focused: false, visible: true });
        out.visibleBlur = await slots();
        E.page._set('visible', false);   // the tab is hidden (the page module calls this from visibilitychange)
        out.hidden = await slots();
        h.remove(); E.page._set('visible', true);
        E.dispose();
        return out;
      });
      check('no autosave running: a hidden tab saves nothing', r.noAutosave === '', JSON.stringify(r));
      check('a blur of a visible tab saves nothing', r.visibleBlur === '', JSON.stringify(r));
      check('a hidden tab saves into the autosave slot', r.hidden === 'auto', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a tab hidden after the window lost focus still finishes a live save in the same round and writes the background autosave',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const mk = (0, eval)(mkBig);
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-blur-hide', ui: { title: { title: 'T' } } });
        Array.from({ length: 12 }, () => mk(3000)).forEach((d, i) => E.saves.define('bh' + i, { save: () => d, load() {} }));
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.jobs.budgetShare = E.jobs.loadingShare = 0.001;   // one part a frame: the save spans many frames
        E._tools.resume();
        E.saves.autosave(60);
        const timeout = (p, ms = 5000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        const a = E.saves.save('a');
        const live = !!E.saves._live;
        E.page._set('focused', false);   // blur first: away flips here
        E.page._set('visible', false);   // then hidden: away does not flip again
        const out = { live, a: await timeout(a), flushed: await timeout(E.saves.flush().then(() => 'ok')), slots: E.saves.list().map(s => s.slot).sort().join() };
        E.page._set('visible', true); E.page._set('focused', true);
        E.dispose();
        return out;
      }, BIG);
      check('the save was live when the tab hid', r.live === true, JSON.stringify(r));
      check('the live save was settled and written', r.a === true && r.flushed === 'ok', JSON.stringify(r));
      check('the background autosave was written as well', r.slots === 'a,auto', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a save waiting in line when the tab hides takes its parts at once in its turn (the way is chosen when the turn comes, not when asked)',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const mk = (0, eval)(mkBig);
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-late-way', ui: { title: { title: 'T' } } });
        Array.from({ length: 12 }, () => mk(3000)).forEach((d, i) => E.saves.define('lw' + i, { save: () => d, load() {} }));
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.jobs.budgetShare = E.jobs.loadingShare = 0.001;
        E._tools.resume();
        let live = 0; const take = E.saves._takeLive;
        E.saves._takeLive = function (...a) { live++; return take.apply(this, a); };
        const timeout = (p, ms = 5000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        const a = E.saves.save('a'), b = E.saves.save('b');   // b waits behind a
        E.page._set('visible', false);
        const out = { ab: [await timeout(a), await timeout(b)], live };
        E.page._set('visible', true);
        E.dispose();
        return out;
      }, BIG);
      check('both saves finish', r.ab.join() === 'true,true', JSON.stringify(r));
      check('only the first one was taken live; the one in line met the hidden tab and was taken at once', r.live === 1, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: an autosave that waited behind a quit writes nothing (stepped and live), a manual save still does',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const out = {};
        for (const live of [false, true]) {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-stale-' + live, ui: { title: { title: 'T' } } });
          E.saves.define('stale', { save: () => ({ n: 1 }), load() {} });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          if (live) E._tools.resume();
          const q = E.session.quit();
          const a = E.saves._ask('auto', true);   // asked while the game was still playing, its turn comes after the quit
          const m = E.saves.save('manual');
          await q;
          out[live ? 'live' : 'stepped'] = { auto: await a, manual: await m, slots: (await E.saves.flush(), E.saves.list().map(s => s.slot).join()) };
          E.dispose();
        }
        return out;
      });
      for (const k of ['stepped', 'live']) check(`${k}: the autosave is refused after the quit, the manual save is written`, r[k].auto === false && r[k].manual === true && r[k].slots === 'manual', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: session.load reads the slot once, and the old playthrough is frozen from session:end until the load is applied',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-load-once', ui: { title: { title: 'T' } } });
        let at = null, steps = 0;
        E.saves.define('lo', { save: () => ({ n: 1 }), load() { if (at) at.inLoad = { frozen: E.time.frozen, steps }; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E._tools.resume();
        E.onFixed(() => { steps++; });
        await E.saves.save('s'); await E.saves.flush();
        at = {};
        E.events.on('session:end', () => { at.end = { frozen: E.time.frozen, steps }; });
        let reads = 0; const get = E.saves.store.getSlot.bind(E.saves.store);
        E.saves.store.getSlot = (...a) => { reads++; return get(...a); };
        const ok = await E.session.load('s');
        const out = { ok, reads, at, after: E.time.frozen };
        E.dispose();
        return out;
      });
      check('the load went through', r.ok === true, JSON.stringify(r));
      check('the slot was read from the store once', r.reads === 1, JSON.stringify(r));
      check('gameplay was frozen at session:end and stayed so until the parts loaded: no fixed step between', r.at.end?.frozen === true && r.at.inLoad?.frozen === true && r.at.inLoad.steps === r.at.end.steps, JSON.stringify(r));
      check('gameplay runs again after the load', r.after === false, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a load that fails removes the handles its parts made, and keeps the old playthrough\'s',
    url: PAGE,
    expectErrors: /handle test boom/,   // the provoked part failure
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-load-handles', ui: { title: { title: 'T' } } });
        const made = { old: 0, fresh: 0 }; let boom = false, loading = false;
        const handle = k => ({ remove() { made[k]++; } });
        E.saves.define('lhA', { save: () => ({ n: 1 }), load() { if (loading) E.session.track(handle('fresh')); } });
        E.saves.define('lhB', { save: () => ({ n: 1 }), load() { if (boom) throw new Error('handle test boom'); } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.session.track(handle('old'));
        await E.saves.save('s'); await E.saves.flush();
        boom = loading = true;
        const ok = await E.saves.load('s');
        const out = { ok, made: { ...made } };
        E.dev.error = null; E.dispose();
        return out;
      });
      check('the load failed', r.ok === false, JSON.stringify(r));
      check('the handle a part made during it was removed', r.made.fresh === 1, JSON.stringify(r));
      check('the old playthrough\'s handle stays', r.made.old === 0, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a part whose save() threw is not put back as its new-game state on a failed load: rollback-incomplete names it, and the load still runs',
    url: PAGE,
    expectErrors: /rbY boom|rbX|rollback-incomplete|threw/,   // the provoked part failures
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-rollback', ui: { title: { title: 'T' } } });
        let xThrows = false, yBoom = false; const xLoads = [];
        E.saves.define('rbX', { save: () => { if (xThrows) throw new Error('rbX save boom'); return { n: 1 }; }, load: d => { xLoads.push(d); } });
        E.saves.define('rbY', { save: () => ({ n: 1 }), load() { if (yBoom) throw new Error('rbY boom'); } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        await E.saves.save('s'); await E.saves.flush();
        const good = await E.saves.load('s');   // a working load is not refused because a part may break later
        xLoads.length = 0; xThrows = yBoom = true;
        // the load's own failure is the first gameplay error (the one engine:error carries); the one for the part that cannot go back is logged after it
        const logged = []; const real = console.error; console.error = (...a) => { logged.push(a.map(String).join(' ')); };
        const ok = await E.saves.load('s');
        console.error = real;
        const inc = logged.find(m => m.includes('[rollback-incomplete]'));
        const out = { good, ok, xLoads: xLoads.length, code: inc ? 'rollback-incomplete' : null, msg: inc ?? '', frozen: !!E.dev.error };
        E.dev.error = null; E.dispose();
        return out;
      });
      check('the load itself is attempted and fails', r.good === true && r.ok === false, JSON.stringify(r));
      check('the part whose save() threw got no new-game state in the rollback (it loaded once, from the save)', r.xLoads === 1, JSON.stringify(r));
      check('the failure names it as not restorable and puts the game in the error state', /rbX/.test(r.msg) && r.code === 'rollback-incomplete' && r.frozen, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: an imported file stores its slot and attachments in one write: a refused slot leaves the stored attachments as they were',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-import-atomic', ui: { title: { title: 'T' } } });
        E.saves.define('iaP', { save: () => ({ n: 1 }), load() {} });
        await E.start();
        const S = E.saves;
        await S.store.putBlob('photo', 'p', new Blob(['old']), null, 1);
        const file = text => new File([JSON.stringify({ threedog: 'save', format: 1, data: S.collect(), files: [{ group: 'photo', id: 'p', type: 'text/plain', url: 'data:text/plain;base64,' + btoa(text) }] })], 'f.json');
        const photo = async () => { const b = (await S.store.blobs('photo')).find(x => x.id === 'p'); return b ? b.blob.text() : null; };
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const put = S.store.putSlot;
        S.store.putSlot = (slot, at, json, rev, expect, summary, blobs) => { if (!blobs?.length) throw new Error('blobs must travel with the slot'); return Promise.reject(new Error('disk full')); };
        const refused = await S.importFile(file('new'));
        const afterRefused = await photo();
        S.store.putSlot = put;
        const ok = await S.importFile(file('new'), 'ia-ok');
        await S.flush();
        console.error = quiet[0]; console.warn = quiet[1];
        const out = { refused, afterRefused, ok, afterOk: await photo(), listed: S.list().map(s => s.slot).join() };
        E.dispose();
        return out;
      });
      check('the refused import returns null', r.refused === null, JSON.stringify(r));
      check('the stored attachment was not overwritten by the refused import', r.afterRefused === 'old', JSON.stringify(r));
      check('an accepted import stores both', r.ok === 'ia-ok' && r.afterOk === 'new' && r.listed === 'ia-ok', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: typed arrays are written as base64, read back as the same class and values (also through session.load, export / import and a part without them stays plain)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-typed', ui: { title: { title: 'T' } } });
        const heights = new Float32Array(512 * 512); for (let i = 0; i < heights.length; i++) heights[i] = Math.sin(i) * 100;
        heights[7] = NaN;
        let state = { heights, ids: new Uint16Array([1, 2, 65535]), nested: { deep: [new Int8Array([-1, 5])] }, plain: [1, 2] }, loaded = null;
        E.saves.define('spTyped', { save: () => state, load: d => { loaded = d; } });
        await E.start();
        await E.saves.save('t1'); await E.saves.flush();
        const text = await E.saves._text('t1');
        state = { heights: new Float32Array(1), ids: new Uint16Array(1), nested: { deep: [] }, plain: [] };
        await E.session.load('t1');
        const exported = await E.saves.export('t1'); await E.saves.import(exported, 't2');
        loaded = null; await E.saves.load('t2');
        const same = (a, b) => a.length === b.length && a.every((x, i) => Object.is(x, b[i]));
        const out = {
          bytes: text.length, plainWouldBe: JSON.stringify({ a: [...heights.slice(0, 1000)] }).length * 262,
          classes: [loaded.heights.constructor.name, loaded.ids.constructor.name, loaded.nested.deep[0].constructor.name, Array.isArray(loaded.plain)],
          same: same(loaded.heights, heights) && same(loaded.ids, [1, 2, 65535]) && same(loaded.nested.deep[0], [-1, 5]),
          length: loaded.heights.length,
        };
        E.dispose();
        return out;
      });
      check('a Float32Array / Uint16Array / nested Int8Array come back as the same class', r.classes.join() === 'Float32Array,Uint16Array,Int8Array,true', JSON.stringify(r));
      check('values (a NaN among them) and length are exact', r.same && r.length === 512 * 512, JSON.stringify(r));
      check('the 1 MB array is stored as base64 (about 1.4 MB), not as an object per element', r.bytes < 1.6e6, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: unattached (foreign) part data keeps its typed arrays in the next save',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-foreign', ui: { title: { title: 'T' } } });
        const h = E.saves.define('spForeign', { save: () => ({ a: new Float32Array([1.5, 2]) }), load() {} });
        await E.start();
        h.remove();   // its data now rides along unattached
        await E.saves.save('f1'); await E.saves.flush();
        let got = null;
        E.saves.define('spForeign', { save: () => null, load: d => { got = d; } });
        await E.saves.load('f1');
        const out = { cls: got?.a?.constructor?.name, vals: got?.a ? [...got.a] : null };
        E.dispose();
        return out;
      });
      check('a typed array in an unattached part comes back as the same class and values', r.cls === 'Float32Array' && r.vals?.join() === '1.5,2', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a NaN inside what toJSON returns is refused, not stored as null',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-tojson', ui: { title: { title: 'T' } } });
        class P { #x; #y; constructor(x, y) { this.#x = x; this.#y = y; } toJSON() { return [this.#x, this.#y]; } }   // private fields: only toJSON shows them
        let part = { p: new P(1, 2) };
        E.saves.define('spToJson', { save: () => part, load() {} });
        await E.start();
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const good = await E.saves.save('j1');
        part = { p: new P(NaN, 2) };
        const bad = await E.saves.save('j2');
        [console.error, console.warn] = quiet;
        const out = { good, bad, dev: E.dev.error?.message ?? '' };
        E.dev.error = null; E.dispose();
        return out;
      });
      check('a finite toJSON value saves', r.good === true, JSON.stringify(r));
      check('a NaN inside toJSON output is refused, naming the path', r.bad === false && /p\[0\]/.test(r.dev), JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: typed array subclasses, Float16Array and empty typed arrays come back as their built-in class; a DataView is refused',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-typed2', ui: { title: { title: 'T' } } });
        class MyF extends Float32Array {}
        // shaped like Node's Buffer: a Uint8Array subclass whose toJSON gives a plain object
        class Buf extends Uint8Array { toJSON() { return { type: 'Buffer', data: [...this] }; } }
        const F16 = globalThis.Float16Array;
        let part = { sub: new MyF([1, 2]), buf: new Buf([7, 8]), empty: new Float32Array(0), f16: F16 ? new F16([0.5]) : null }, got = null;
        E.saves.define('spTyped2', { save: () => part, load: d => { got = d; } });
        await E.start();
        await E.saves.save('s1');
        await E.saves.load('s1');
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        part = { v: new DataView(new ArrayBuffer(4)) };
        const dv = await E.saves.save('s2');
        [console.error, console.warn] = quiet;
        const out = { sub: got.sub?.constructor?.name, subV: [...got.sub].join(), buf: got.buf?.constructor?.name, bufV: got.buf?.length ? [...got.buf].join() : '', empty: got.empty?.constructor?.name, emptyLen: got.empty?.length, f16: F16 ? got.f16?.constructor?.name : 'Float16Array', dv };
        E.dev.error = null; E.dispose();
        return out;
      });
      check('a Float32Array subclass comes back as Float32Array', r.sub === 'Float32Array' && r.subV === '1,2', JSON.stringify(r));
      check('a Uint8Array with a Buffer-like toJSON comes back as Uint8Array', r.buf === 'Uint8Array' && r.bufV === '7,8', JSON.stringify(r));
      check('an empty Float32Array comes back as an empty Float32Array, not {}', r.empty === 'Float32Array' && r.emptyLen === 0, JSON.stringify(r));
      check('Float16Array (where the host has it) comes back as Float16Array', r.f16 === 'Float16Array', JSON.stringify(r));
      check('a DataView is refused at save time', r.dv === false, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a halt or a dispose under a live save (or in the fixed step that asked a save) does not keep the turn; a write through ops.allow and a gameplay error between two parts are not saved half',
    url: PAGE,
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const mk = (0, eval)(mkBig);
        const make = async (key) => {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: key, ui: { title: { title: 'T' } } });
          let x = 0;
          const fill = Array.from({ length: 12 }, () => mk(3000));
          E.saves.define('mwA', { save: () => ({ x }), load() {} });
          fill.forEach((d, i) => E.saves.define('mwF' + i, { save: () => d, load() {} }));
          E.saves.define('mwZ', { save: () => ({ x }), load() {} });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          E.jobs.budgetShare = E.jobs.loadingShare = 0.001;   // one part a frame: the save spans many frames
          E._tools.resume();
          return { E, bump: () => x++, get x() { return x; } };
        };
        const timeout = (p, ms = 5000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        const out = {};
        { // halt under a live save: it finishes, and a save queued behind it too
          const { E } = await make('mw-halt');
          const a = E.saves.save('a'); const h = E.dev.halt('mw');
          const b = E.saves.save('b');
          out.halt = [await timeout(a), await timeout(b)];
          h.remove(); E.dispose();
        }
        { // dispose under a live save: the promise settles (false), nothing hangs
          const { E } = await make('mw-dispose');
          const a = E.saves.save('a'); E.dispose();
          out.dispose = await timeout(a);
        }
        { // dispose inside the fixed step that asked a save: the save settles as not written, and flush() returns
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'mw-fixed-dispose', ui: { title: { title: 'T' } } });
          E.saves.define('mwA', { save: () => ({ x: 1 }), load() {} });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          let p = null;
          E.onFixed(() => { if (p) return; p = E.saves.save('a'); E.dispose(); });
          E.dev.step(1);
          out.fixedDispose = [await timeout(p), await timeout(E.saves.flush().then(() => 'flushed'))];
        }
        { // an ops.allow write on a frame between two parts: both parts see it or neither
          const { E, bump } = await make('mw-allow');
          let fired = false;
          const fr = E.onFrame(() => { if (!fired && E.time.frozen) { fired = true; E.ops.allow(bump); } });
          await timeout(E.saves.save('a'));
          fr.remove();
          const d = JSON.parse(await E.saves._text('a'));
          out.allow = { fired, a: d.parts.mwA.x, z: d.parts.mwZ.x };
          E.dispose();
        }
        { // a gameplay error surfaced while the autosave's parts were taken: the slot is not written
          const { E } = await make('mw-error');
          let fired = false;
          const fr = E.onFrame(() => { if (!fired && E.time.frozen) { fired = true; E.dev.error = { message: 'half a state' }; } });
          out.err = await timeout(E.saves._ask('auto', true));
          fr.remove();
          out.errListed = E.saves.list().map(s => s.slot);
          E.dev.error = null; E.dispose();
        }
        return out;
      }, BIG);
      check('a halt under a live save: it and the save behind it both finish', r.halt.join() === 'true,true', JSON.stringify(r));
      check('a dispose under a live save settles the save as not written', r.dispose === false, JSON.stringify(r));
      check('a dispose inside the fixed step that asked a save settles it as not written; flush returns', r.fixedDispose.join() === 'false,flushed', JSON.stringify(r));
      check('an ops.allow write between two parts is in both parts', r.allow.fired && r.allow.a === r.allow.z, JSON.stringify(r));
      check('an autosave that met a gameplay error writes nothing', r.err === false && !r.errListed.includes('auto'), JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: saves.flush() awaited inside an async part load does not wait for a save lined up behind that load',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-flush-load', ui: { title: { title: 'T' } } });
        let v = 1, flushed = null;
        E.saves.define('spFl', { save: () => ({ v }), load: async d => { if (flushed === 'arm') { await E.saves.flush(); flushed = 'done'; } v = d.v; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        await E.saves.save('a');
        v = 2; flushed = 'arm';
        const timeout = (p, ms = 5000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        const load = E.saves.load('a'), behind = E.saves.save('b');   // 'b' waits in line behind the load
        const out = { load: await timeout(load), flushed, v };
        out.behind = await timeout(behind);
        out.b = JSON.parse(await E.saves._text('b')).parts.spFl.v;   // taken after the load: the loaded value
        E.dispose();
        return out;
      });
      check('the load finishes and its flush returned', r.load === true && r.flushed === 'done' && r.v === 1, JSON.stringify(r));
      check('the save behind the load is written after it, with the loaded state', r.behind === true && r.b === 1, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a tab hidden under a live save takes the rest of its parts at once; the save and the hide autosave both reach storage',
    url: PAGE,
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const mk = (0, eval)(mkBig);
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-hide-live', ui: { title: { title: 'T' } } });
        const fill = Array.from({ length: 12 }, () => mk(3000));
        fill.forEach((d, i) => E.saves.define('hlF' + i, { save: () => d, load() {} }));
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E.jobs.budgetShare = E.jobs.loadingShare = 0.001;   // one part a frame: the save spans many frames
        E._tools.resume();
        const h = E.saves.autosave(600);
        const a = E.saves.save('a');
        await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
        const out = { midway: !!E.saves._live };
        E.page._set('visible', false);   // what visibilitychange does; the real tab stays visible, so frames would finish the save anyway in a few dozen of them
        await new Promise(res => setTimeout(res, 0));   // no frame in between: only what the hide itself settled is done
        out.live = !!E.saves._live;
        out.rows = E.saves.list().map(s => s.slot).sort().join();
        out.a = await Promise.race([a, new Promise(res => setTimeout(() => res('timeout'), 5000))]);
        await E.saves.flush();
        out.stored = [await E.saves._text('a') != null, await E.saves._text('auto') != null];
        h.remove(); E.page._set('visible', true); E.dispose();
        return out;
      }, BIG);
      check('the save was still taking parts when the tab was hidden', r.midway, JSON.stringify(r));
      check('hiding the tab took the rest of the parts in the same turn, and the hide autosave right after', !r.live && r.rows === 'a,auto', JSON.stringify(r));
      check('both the save and the hide autosave are written', r.a === true && r.stored.join() === 'true,true', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a stepped save asked inside a fixed step holds the state at the end of that tick, as a live one does',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-endtick', ui: { title: { title: 'T' } } });
        let n = 0;
        E.saves.define('etN', { save: () => ({ n }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        let asked = -1;
        E.onFixed(() => { if (asked < 0 && E.time.tick >= 3) { asked = E.time.tick; E.saves.save('t'); } });
        let end = -1;
        E.onFixed(() => { n++; if (E.time.tick === asked) end = n; });   // registered after the request: still part of the tick
        E.dev.step(0.2);
        await E.saves.flush();
        const d = JSON.parse(await E.saves._text('t'));
        const out = { asked, n: d.parts.etN.n, end };
        E.dispose();
        return out;
      });
      check('the save holds the count including the later onFixed of the asking tick', r.asked >= 0 && r.end > 0 && r.n === r.end, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a save asked while a replacement in the turn waits for a fixed step does not freeze that step away (both finish)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-turnwait', ui: { title: { title: 'T' } } });
        E.saves.define('twA', { save: () => ({ a: 1 }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        E._tools.resume();
        const timeout = (p, ms = 4000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        // a replacement holding the turn until the next fixed step (a door trip that waits a tick): the save goes in line behind it
        const rep = E.saves._replace.run(null, () => new Promise(res => E.nextFixed(() => res('rep'))));
        const sv = E.saves.save('a');
        const out = { rep: await timeout(rep), save: await timeout(sv) };
        E.dispose();
        return out;
      });
      check('the replacement in the turn gets its fixed step while the save waits in line', r.rep === 'rep', JSON.stringify(r));
      check('the save behind it finishes', r.save === true, JSON.stringify(r));
    },
  },
  {
    name: "Save pipeline: every save (the autosave included) fires 'save:begin' { slot, done }, done settling with the save's result",
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-begin', ui: { title: { title: 'T' } } });
        let bad = false;
        E.saves.define('sbA', { save: () => (bad ? { v: NaN } : { v: 1 }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        const seen = [];
        E.events.on('save:begin', ({ slot, done }) => { const row = { slot, frozen: E.time.frozen }; seen.push(row); done.then(ok => { row.ok = ok; }); });
        const a = await E.saves.save('m');
        const h = E.saves.autosave(1 / 600);
        E.dev.step(0.5); h.remove();
        await E.saves.flush();
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        bad = true; const b = await E.saves.save('x');
        [console.error, console.warn] = quiet; E.dev.error = null;
        await new Promise(res => setTimeout(res, 0));
        E.dispose();
        return { a, b, seen };
      });
      const [m, auto] = r.seen, x = r.seen.at(-1);
      check('saves.save fires save:begin with its slot; done resolves true after the write', m?.slot === 'm' && m.ok === true && r.a === true, JSON.stringify(r));
      check('the autosave fires it too, with its rotation slot', auto?.slot === 'auto' && auto.ok === true, JSON.stringify(r));
      check('a save that fails settles done with false', x?.slot === 'x' && x.ok === false && r.b === false, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a stepped save started inside a fixed step does not freeze the rest of that dev.step batch',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-stepfreeze', ui: { title: { title: 'T' } } });
        E.saves.define('sfA', { save: () => ({ v: 1 }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        const out = {};
        { // the autosave hook fires inside a fixed step, a few steps in
          const h = E.saves.autosave(3 / 60);
          const t0 = E.time.tick; E.dev.step(20 / 60); h.remove();
          out.auto = E.time.tick - t0;
          await E.saves.flush();
        }
        { // a save asked from onFixed
          let asked = false;
          const f = E.onFixed(() => { if (!asked) { asked = true; E.saves.save('fx'); } });
          const t0 = E.time.tick; E.dev.step(20 / 60); f.remove();
          out.fixed = E.time.tick - t0;
          await E.saves.flush();
          out.slots = E.saves.list().map(s => s.slot).sort().join();
        }
        E.dispose();
        return out;
      });
      check('dev.step across an autosave advances every step', r.auto === 20, JSON.stringify(r));
      check('dev.step across a save asked in onFixed advances every step and the save is written', r.fixed === 20 && /fx/.test(r.slots), JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: an autosave asked during a newGame or a session.load, whose turn comes after it, does not write the new playthrough over the rotation (stepped and live)',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const out = {};
        for (const live of [false, true]) for (const door of ['newGame', 'load']) {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: `sp-gen-${live}-${door}`, ui: { title: { title: 'T' } } });
          let cur = 0;
          E.saves.define('gen', { save: () => ({ n: cur }), load(d) { cur = d.n; } });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          if (live) E._tools.resume();
          cur = 7; await E.saves.save('m');
          cur = 5; await E.saves.save('auto');
          const q = door === 'newGame' ? E.session.newGame() : E.session.load('m');
          const a = E.saves._ask('auto', true);   // asked while the replacement is under way: its turn comes after the new playthrough began
          await q;
          out[`${door}-${live}`] = { a: await a, auto: JSON.parse(await E.saves._text('auto')).parts.gen.n };
          E.dispose();
        }
        return out;
      });
      for (const [k, v] of Object.entries(r)) check(`${k}: the autosave is refused and the auto slot keeps its content`, v.a === false && v.auto === 5, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: session.load parses a big save once (no stringify + parse copy after merging the new-game parts)',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-parse1', ui: { title: { title: 'T' } } });
        let cur = [];   // small at start: the new-game base stays small, so a big parse is the save's own
        E.saves.define('bigP', { save: () => cur, load(d) { cur = d; } });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        cur = (0, eval)(mkBig)(4000);
        await E.saves.save('big');
        const len = (await E.saves._text('big')).length;
        const real = JSON.parse; let bigParses = 0;
        JSON.parse = (t, ...rest) => { if (typeof t === 'string' && t.length > len / 2) bigParses++; return real(t, ...rest); };
        let ok; try { ok = await E.session.load('big'); } finally { JSON.parse = real; }
        const out = { ok, bigParses, n: cur.length };
        E.dispose();
        return out;
      }, BIG);
      check('session.load applies the save', r.ok === true && r.n === 4000, JSON.stringify(r));
      check('the big save text is parsed exactly once', r.bigParses === 1, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a halt, a gameplay error or a dispose while a save is half taken or its storage write is in flight never leaves saving stuck or a slot torn; a new engine on the same storage loads the last whole save',
    url: PAGE,
    timeout: 180000,
    async run({ check, ev }) {
      const r = await ev(async (mkBig) => {
        const { createEngine } = threedogThreads;
        const mk = (0, eval)(mkBig);
        const fill = Array.from({ length: 12 }, () => mk(3000));
        const uid = Date.now().toString(36);   // a fresh database per run: a browser profile kept between runs must not hand this run an older save
        const make = async (key, live = true) => {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: key + uid, ui: { title: { title: 'T' } } });
          const w = { x: 1 };
          E.saves.define('swA', { save: () => ({ x: w.x }), load(d) { w.x = d.x; } });
          fill.forEach((d, i) => E.saves.define('swF' + i, { save: () => d, load() {} }));
          E.saves.define('swZ', { save: () => ({ x: w.x }), load(d) { w.x = d.x; } });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          E.jobs.budgetShare = E.jobs.loadingShare = 0.001;   // one part a frame: a live save spans many frames
          if (live) E._tools.resume();
          return { E, w };
        };
        // the store's slot write waits until open(): the moment between "parts taken" and "write landed" made as long as a slow disk's
        const gate = E => {
          const st = E.saves.store, put = st.putSlot.bind(st);
          let open, wait = new Promise(res => { open = res; }), held = 0;
          st.putSlot = async (...a) => { held++; await wait; return put(...a); };
          return { open: () => open(), get held() { return held; } };
        };
        const frames = n => new Promise(res => { const f = () => (n-- > 0 ? requestAnimationFrame(f) : res()); f(); });
        const until = async (cond, ms = 5000) => { const t0 = performance.now(); while (!cond()) { if (performance.now() - t0 > ms) return false; await new Promise(res => setTimeout(res, 0)); } return true; };   // measure: a wall-clock limit on the wait
        const timeout = (p, ms = 8000) => Promise.race([p, new Promise(res => setTimeout(() => res('timeout'), ms))]);
        const stored = async (E, slot) => { const t = await E.saves._text(slot); return t == null ? null : JSON.parse(t).parts.swA.x; };
        const quiet = [console.error, console.warn];
        // a stop under a save at one of the two moments ('take': parts half taken; 'write': parts taken, storage write in flight), then a new save and a load
        const stopUnder = async (kind, when) => {
          const { E, w } = await make(`sw-${kind}-${when}-`);
          const g = gate(E);
          w.x = 2;
          const a = E.saves.save('a');
          const at = when === 'take' ? await until(() => !!E.saves._live) && (await frames(2), !!E.saves._live) : await until(() => g.held === 1);
          let undo = () => {};
          if (kind === 'halt') { const h = E.dev.halt('sw'); undo = () => h.remove(); }
          else {   // a real gameplay error: a frame hook that throws (dev / tests freeze gameplay for it, freeze('error'))
            console.error = console.warn = () => {};
            const f = E.onFrame(() => { f.remove(); throw new Error('sw boom'); });
            await frames(2);
            undo = () => { [console.error, console.warn] = quiet; };
          }
          const b = E.saves.save('b');   // asked while stopped (halt: the stepped way), queued behind 'a'
          g.open();
          const out = { at, a: await timeout(a), b: await timeout(b), err: !!E.dev.error };
          undo();
          out.stuck = E.mod.get('freeze').has('saves:saving');
          w.x = 7;
          out.c = await timeout(E.saves.save('c'));
          w.x = 0;
          out.load = await timeout(E.saves.load('c'));
          out.x = w.x;
          out.stored = [await stored(E, 'a'), await stored(E, 'b'), await stored(E, 'c')];
          E.dev.error = null; E.dispose();
          return out;
        };
        const out = {};
        for (const kind of ['halt', 'error']) for (const when of ['take', 'write']) out[kind + '-' + when] = await stopUnder(kind, when);
        // dispose under a save: a second engine on the same storage while the write is still held, a third once it is let go
        for (const when of ['take', 'write']) {
          const key = `sw-dispose-${when}-`;
          const { E, w } = await make(key);
          await E.saves.save('a');   // x 1: the last whole save
          const g = gate(E);
          w.x = 2;
          const a = E.saves.save('a');
          const at = when === 'take' ? await until(() => !!E.saves._live) && (await frames(2), !!E.saves._live) : await until(() => g.held === 1);
          E.dispose();
          const o = { at };
          const E2 = (await make(key, false)).E;
          o.during = await stored(E2, 'a');
          g.open();
          o.a = await timeout(a);
          E2.dispose();
          const m3 = await make(key, false), E3 = m3.E;
          o.after = await stored(E3, 'a');
          m3.w.x = 0;
          o.load = await timeout(E3.saves.load('a'));
          o.x = m3.w.x;
          m3.w.x = 5;
          o.again = await timeout(E3.saves.save('a'));
          o.again5 = await stored(E3, 'a');
          E3.dispose();
          out['dispose-' + when] = o;
        }
        return out;
      }, BIG);
      for (const kind of ['halt', 'error']) for (const when of ['take', 'write']) {
        const o = r[kind + '-' + when], s = JSON.stringify(o);
        check(`${kind} while the save is ${when === 'take' ? 'half taken' : 'being written'}: it and the save asked meanwhile both finish and are written whole`, o.at === true && o.a === true && o.b === true && o.stored[0] === 2 && o.stored[1] === 2, s);
        if (kind === 'error') check('the frame hook\'s throw was a real gameplay error', o.err, s);
        check(`${kind} while the save is ${when === 'take' ? 'half taken' : 'being written'}: no save freeze is left held; a new save completes and loads back equal`, !o.stuck && o.c === true && o.stored[2] === 7 && o.load === true && o.x === 7, s);
      }
      const t = r['dispose-take'], wr = r['dispose-write'];
      check('a dispose while the save is half taken: the save settles as not written; the next engine on that storage loads the last whole save', t.at === true && t.a === false && t.during === 1 && t.after === 1 && t.load === true && t.x === 1, JSON.stringify(t));
      check('a dispose while the save is being written: the write still lands (the store closes after its queue); the next engine sees the old save until then, the new one after, never part of one', wr.at === true && wr.a === true && wr.during === 1 && wr.after === 2 && wr.load === true && wr.x === 2, JSON.stringify(wr));
      check('after a dispose under a save the next engine saves into that slot again', t.again === true && t.again5 === 5 && wr.again === true && wr.again5 === 5, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: a save asked inside a fixed step holds the same tick stepped (dev.step) and live (real frames): the state at the end of that tick, and the later ticks are not in it',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const out = {};
        for (const live of [false, true]) {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-sametick-' + live, ui: { title: { title: 'T' } } });
          let n = 0;
          E.saves.define('stN', { save: () => ({ n, tick: E.time.tick }), load() {} });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          let asked = -1, askedAt = -1, end = -1, p = null, way = '';
          // asked a few ticks after the request was armed, by the first fixed hook; the second hook of that same tick still runs before the save holds the state
          const t0 = E.time.tick;
          E.onFixed(() => { if (!p && E.time.tick >= t0 + 3) { asked = E.time.tick; askedAt = n; way = E.saves._stepped() ? 'stepped' : 'live'; p = E.saves.save('t'); } });
          E.onFixed(() => { n++; if (E.time.tick === asked) end = n; });
          if (live) { E._tools.resume(); await new Promise(res => { const f = () => (p ? res() : requestAnimationFrame(f)); f(); }); }
          else E.dev.step(10 / 60);
          const ok = await p;
          const d = JSON.parse(await E.saves._text('t')).parts.stN;
          out[live ? 'live' : 'stepped'] = { way, ok, asked, askedAt, end, n: d.n, tick: d.tick };
          E.dispose();
        }
        return out;
      });
      const { stepped: s, live: l } = r;
      check('each run took its parts the way it names', s.way === 'stepped' && l.way === 'live', JSON.stringify(r));
      check('stepped: the save holds the state at the end of the asking tick', s.ok === true && s.end === s.askedAt + 1 && s.n === s.end, JSON.stringify(r));
      check('live: the save holds the state at the end of the asking tick (no later tick ran before the parts were taken)', l.ok === true && l.end === l.askedAt + 1 && l.n === l.end, JSON.stringify(r));
      check('stepped and live save the same tick boundary (the tick saved is the asking tick in both)', s.tick - s.asked === l.tick - l.asked, JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: storage writes started outside an op (saves, an import, an erase, an attachment, the page-hide autosave) run one at a time through the one write queue; memory and storage agree on each slot after',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-oneq-' + Date.now().toString(36), ui: { title: { title: 'T' } } });   // a fresh database per run
        let x = 1;
        E.saves.define('oqA', { save: () => ({ x }), load() {} });
        await E.start(); await E.session.newGame(); E.ui.close('title');
        await E.saves.save('b');
        const text = await E.saves.export('b');   // an exported save with x 1, imported over 'a' below
        // every store write and read is slow and counted: two at once would show as more than one in flight
        const st = E.saves.store, order = [];
        let busy = 0, most = 0;
        for (const m of ['putSlot', 'deleteSlot', 'putBlobIf', 'deleteBlobIf', 'putSummary', 'getSlot']) {
          const f = st[m].bind(st);
          st[m] = async (...a) => { busy++; most = Math.max(most, busy); order.push(m + ':' + (typeof a[0] === 'string' ? a[0] : a[0]?.id)); try { await new Promise(res => setTimeout(res, 5)); return await f(...a); } finally { busy--; } };
        }
        const h = E.saves.autosave(600);
        E._tools.resume();   // live: the first save takes its parts over frames while the rest are asked
        x = 2; const s1 = E.saves.save('a');
        const imp = E.saves.import(text, 'a');   // asked while s1 still takes its parts over frames
        const att = E.saves.writeAttachment('photo', 'p1', new Blob(['px']));
        const er = E.saves.erase('b');
        E.page._set('visible', false);   // the page-hide autosave (what visibilitychange does)
        x = 3; const s2 = E.saves.save('a');
        const res = await Promise.all([s1, imp, att.then(() => true), er.then(() => true), s2]);
        E.page._set('visible', true);
        await E.saves.flush();
        h.remove();
        const rec = await st.getSlot('a');
        const out = { res, most, order, a: JSON.parse(rec.json).parts.oqA.x, revAgree: rec.rev === E.saves._rev.get('a'), tipAgree: E.saves._tip.get('a') === rec.rev,
          slots: E.saves.list().map(s => s.slot).sort().join(), b: await st.getSlot('b') };
        E.dispose();
        return out;
      });
      check('every write was done', r.res.every(v => v === true), JSON.stringify(r));
      check('never two storage calls in flight at once', r.most === 1, JSON.stringify(r));
      check("the slot holds the last save asked (x 3), and memory names the stored record", r.a === 3 && r.revAgree && r.tipAgree, JSON.stringify(r));
      check('the erased slot is gone from memory and storage; the autosave is there', r.b === null && r.slots === 'a,auto', JSON.stringify(r));
    },
  },
  {
    name: 'Save pipeline: after a gameplay error no autosave writes (the timer, the page-hide save, one already waiting in line; stepped and live), and a manual save still does',
    url: PAGE,
    timeout: 60000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        const out = {};
        const quiet = [console.error, console.warn];
        for (const live of [false, true]) {
          const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'sp-auto-err-' + live, ui: { title: { title: 'T' } } });
          E.saves.define('aeA', { save: () => ({ v: 1 }), load() {} });
          await E.start(); await E.session.newGame(); E.ui.close('title');
          if (live) E._tools.resume();
          // an autosave waits in line behind a replacement; a listener throws (a real gameplay error) before its turn comes
          let release;
          const rep = E.saves._replace.run(null, () => new Promise(res => { release = res; }));
          const queued = E.saves._ask(E.saves.autoSlot(), true);
          console.error = console.warn = () => {};
          E.events.on('ae:boom', () => { throw new Error('ae boom'); });
          E.events.emit('ae:boom');
          [console.error, console.warn] = quiet;
          const o = { err: !!E.dev.error };
          release(); await rep;
          o.queued = await queued;
          // a release build keeps playing after the error (no freeze): the timer and the page-hide save must still not write
          E.mod.get('freeze').release('error');
          const h = E.saves.autosave(2 / 60), t0 = E.time.tick;
          if (live) await new Promise(res => setTimeout(res, 300)); else E.dev.step(20 / 60);
          o.ticks = E.time.tick - t0;   // gameplay ran: without the error the timer would have saved several times
          E.page._set('visible', false); await new Promise(res => setTimeout(res, 0)); E.page._set('visible', true);
          o.manual = await E.saves.save('m');
          await E.saves.flush();
          h.remove();
          o.slots = E.saves.list().map(s => s.slot).sort().join();
          E.dev.error = null; E.dispose();
          out[live ? 'live' : 'stepped'] = o;
        }
        return out;
      });
      for (const k of ['stepped', 'live']) {
        const o = r[k], s = JSON.stringify(o);
        check(`${k}: the listener's throw was a gameplay error`, o.err, s);
        check(`${k}: an autosave asked before the error, whose turn came after it, writes nothing`, o.queued === false, s);
        check(`${k}: after the error neither the autosave timer nor the page-hide save writes; a manual save does`, o.ticks >= 6 && o.manual === true && o.slots === 'm', s);
      }
    },
  },
];
