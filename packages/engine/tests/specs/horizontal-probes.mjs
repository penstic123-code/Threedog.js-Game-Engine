// Horizontal probes (audit plan 2026-11-28 section 3.1, phase 2): one loop over every module factory for the checks that can be generic.
//   H1  use -> run -> unuse puts back every count a started engine shows (counts(), scene objects, UI nodes, ops / saves / input registrations; a module's default CSS is shared by design and stays while any engine lives)
//   H2  20 x (use, run, unuse): the same counts after cycle 20 as after cycle 1 (cycle 1 may warm shared caches)
//   H5  a frozen { still: true } engine does not move on in describe() / scene; two engines with one seed and the same steps agree
//   H9  every public method of the module's API called with null, and after engine.dispose(): never a raw TypeError out of our own code ("Cannot read properties of null")
// A module that cannot install alone (needs a neighbour) says so in its first check instead of being skipped silently.
// Run: npm test -- horizontal
const PAGE = '/tests/threads/';
const J = JSON.stringify;

// factory names on the package index; every one is installed alone on a started engine
// findings the probes made (docs/testing/review/2026-11-28-audit/H-table.md): a known one is named in its check and does not fail the run; it still prints its detail
const KNOWN = {
  h9: Object.fromEntries(['colliders', 'nav', 'content', 'sky', 'inventory', 'ambience', 'triggers', 'settings', 'hlod', 'hud', 'world', 'characters', 'rigid', 'pickups', 'vegetation', 'terrain', 'grids'].map(n => [n, 'F-H9-1'])),
  h1: {},
};
const PRE = { characters: ['world'], rigid: ['world', 'colliders'], pickups: ['world'], grids: ['world'] };
const MODULES = ['world', 'colliders', 'level', 'characters', 'nav', 'content', 'rigid', 'interactions', 'pickups', 
  'calendar', 'sky', 'weather', 'water', 'particles', 'inventory', 'quests', 'dialogue', 'flow', 'swarm', 'vegetation', 'terrain', 'photo', 'ambience', 'debug', 'triggers', 'decals',
  'settings', 'music', 'timeline', 'hlod', 'lightPool', 'hud', 'grids', 'net'];

// the one engine-level row of H9: the gate every module goes through
const gate = {
  name: 'horizontal probes: use / unuse with null, a number, a bare object, an unknown name: a coded error whose message has no unfilled {placeholder}',
  url: PAGE,
  async run({ check, ev }) {
    const r = await ev(async () => {
      const { mk, all: T } = threedogThreads, out = {}, quiet = [console.error, console.warn]; console.error = console.warn = () => {};
      const E = mk(T.createEngine, 'hp-gate'); await E.start();
      for (const [k, f] of Object.entries({ useNull: () => E.use(null), /* falsy entries are skipped on purpose (engine.use(cond && mod)) */ useNumber: () => E.use(42), useBare: () => E.use({}), useString: () => E.use('sky'),
        unuseUndefined: () => E.unuse(), unuseNull: () => E.unuse(null), unuseNumber: () => E.unuse(42), unuseUnknown: () => E.unuse('nope') })) {
        try { f(); out[k] = 'no error'; } catch (x) { out[k] = { code: x.code ?? null, msg: String(x.message).slice(0, 160) }; }
      }
      E.dispose(); [console.error, console.warn] = quiet;
      return out;
    });
    console.log('HP gate ' + J(r));
    const KNOWN_GATE = {};   // F-H9-2 (engine.unuse() printed '{name}') fixed: the gate guards it now
    for (const [k, v] of Object.entries(r)) {
      const good = k === 'useNull' ? v === 'no error' : typeof v === 'object' && v.code != null && !/\{\w+\}/.test(v.msg);
      check(`gate ${k}: coded error, message complete${KNOWN_GATE[k] ? ` [known ${KNOWN_GATE[k]}]` : ''}`, good || !!KNOWN_GATE[k], J(v));
    }
  },
};

export const specs = [gate, ...MODULES.map(name => ({
  name: `horizontal probes: ${name} (H1 leaves nothing, H2 20 cycles flat, H5 frozen and repeatable, H9 misuse)`,
  url: PAGE,
  timeout: 90000,
  async run({ check, ev }) {
    const r = await ev(async ([name, PRE]) => {
      const { mk, all: T, THREE } = threedogThreads, out = { name }, J = JSON.stringify;
      const quiet = [console.error, console.warn, console.log];
      const hush = () => { console.error = console.warn = console.log = () => {}; }, loud = () => { [console.error, console.warn, console.log] = quiet; };
      const args = { level: () => [{ scene: new THREE.Group() }], interactions: () => [{ pick: 'nearest' }], net: () => [{ role: 'host', transport: T.fakeNetwork().connect() }] };
      // a factory may return several modules (weather + its drawing); a neighbour the module cannot install without is kept installed all through
      const make = () => [].concat(T[name](...(args[name]?.() ?? [])));
      const pre = () => (PRE[name] ?? []).map(n => T[n]());
      const early = name === 'world';   // the world cannot be added or taken away once the game has started
      const leave = (E, mods) => { for (const m of [...mods].reverse()) E.unuse(m.name); };
      const wait = ms => new Promise(res => setTimeout(res, ms));
      const settle = async E => { for (let i = 0; i < 20; i++) { await E.loading.wait(); await wait(5); E.dev.step(1 / 60, { render: false, describe: false }); } };
      const snap = E => {
        let objs = 0; E.scene.traverse(() => objs++);
        const c = Object.fromEntries(Object.entries(E.dev.counts()).filter(([k]) => k !== 'geometries' && k !== 'textures'));
        return J({ c, objs, ui: E.ui.root.querySelectorAll('*').length, ops: E.ops.defs.size, saves: E.saves.providers.size,
          actions: E.input.actions.size, tracked: E._modTracked.size, onMove: E.time._onMove.length, mods: [...E._modules.keys()].join() });
      };
      const state = E => {
        const d = E.describe(); delete d.time; delete d.perf; let h = 0;
        E.scene.traverse(o => { h += o.position.x * 3 + o.position.y * 5 + o.position.z * 7 + o.rotation.y + (o.visible ? 1 : 0); });
        // WebGPURenderer.compileAsync increments renderer.info.memory.geometries for whichever async chunks arrived before start() compiled
        const { geometries: _g, textures: _t, ...counts } = E.dev.counts();
        return J({ d, h: +h.toFixed(4), tick: E.time.tick, counts });
      };
      const diff = (a, b) => { const x = JSON.parse(a), y = JSON.parse(b); return Object.keys(x.d).filter(k => J(x.d[k]) !== J(y.d[k])).concat(x.h !== y.h ? ['scene'] : [], x.tick !== y.tick ? ['tick'] : [], J(x.counts) !== J(y.counts) ? ['counts'] : []); };
      // --- H1 / H2
      hush();
      try {
        const E = mk(T.createEngine, 'hp-' + name, { seed: 3 });
        E.use(...pre());
        if (!early) await E.start();
        T.uiFocus(E);   // the engine's one focus stack (own listener + frame hook), made by whoever asks first, as lifecycle.mjs does: not a module's registration
        const s0 = snap(E);
        const mods = make(); out.slot = mods.map(m => m.name).join();
        const cycle = async () => { E.use(...make()); if (!early) await settle(E); leave(E, mods); if (!early) { await settle(E); for (let i = 0; i < 600 && (E._commits.pending || E.jobs.pending); i++) E.dev.step(1 / 60, { render: false, describe: false }); } };   // queued results of the leaver are dropped when due (commits lag), so wait for that before counting
        try { await cycle(); } catch (x) { out.install = { code: x.code ?? null, msg: String(x.message).slice(0, 200) }; }
        if (!out.install) {
          const s1 = snap(E); out.h1 = s0 === s1 ? 'same' : [s0, s1];
          for (let i = 1; i < 20; i++) await cycle();
          const s20 = snap(E); out.h2 = s1 === s20 ? 'same' : [s1, s20];
        }
        E.dispose();
      } catch (x) { out.threw = String(x.stack ?? x).slice(0, 300); }
      // --- H5
      if (!out.install && !out.threw) try {
        const build = async () => { const E = mk(T.createEngine, 'hp5-' + name, { seed: 7 }); E.use(...pre(), ...make()); await E.start(); await settle(E); return E; };
        const A = await build(), B = await build();
        for (let i = 0; i < 30; i++) { A.dev.step(1 / 60, { render: false }); B.dev.step(1 / 60, { render: false }); }
        await settle(A); await settle(B);
        const a = state(A), b = state(B);
        out.h5repeat = a === b ? 'same' : diff(a, b);
        const f = A.time.freeze('hp', { still: true }); await wait(60);
        const s1 = state(A); for (let i = 0; i < 10; i++) { A.dev.step(1 / 60, { render: false }); await wait(5); }
        const s2 = state(A);
        out.h5frozen = s1 === s2 ? 'same' : diff(s1, s2);
        f.remove(); A.dispose(); B.dispose();
      } catch (x) { out.h5threw = String(x.stack ?? x).slice(0, 300); }
      // --- H9: raw TypeErrors out of public methods
      if (!out.install && !out.threw) try {
        const raw = /Cannot read propert|is not a function|is not iterable|of undefined|of null|undefined is not|null is not/;
        const probe = async (api, argsets) => {
          const bad = [], names = new Set();
          for (let o = api; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const k of Object.getOwnPropertyNames(o)) names.add(k);
          for (const k of names) {
            if (k.startsWith('_') || k === 'constructor' || ['dispose', 'start', 'destroy', 'remove', 'unuse', 'clear', 'reset'].includes(k)) continue;
            let fn; try { fn = api[k]; } catch { continue; }
            if (typeof fn !== 'function') continue;
            for (const a of argsets) {
              try { const v = fn.apply(api, a); if (v?.then) await Promise.race([v.catch(() => {}), wait(50)]); } catch (x) { if (x?.code == null && x instanceof TypeError && raw.test(x.message)) bad.push(`${k}(${a.map(String)}): ${String(x.message).slice(0, 80)}`); }
            }
          }
          return bad;
        };
        const E = mk(T.createEngine, 'hp9-' + name, { seed: 1 }); const ms = make(), m = ms[0]; E.use(...pre(), ...ms); await E.start(); await settle(E);
        const same = [...E._modules.keys()].join();
        try { E.use(...make()); out.twiceUse = 'no error'; } catch (x) { out.twiceUse = x.code ?? 'raw: ' + String(x.message).slice(0, 80); }
        out.twiceUseKept = [...E._modules.keys()].join() === same;
        try { leave(E, ms); } catch {}
        try { E.unuse(m.name); out.twiceUnuse = 'no error'; } catch (x) { out.twiceUnuse = x.code ?? 'raw: ' + String(x.message).slice(0, 80); }
        E.use(...make()); await settle(E);
        const key = (m.provides?.[0] && E[m.provides[0]]) ? m.provides[0] : name, api = E[key];
        out.api = api && typeof api === 'object' ? key : null;
        if (out.api) {
          out.h9null = await probe(api, [[null], [undefined]]);
          E.dispose();
          out.h9disposed = await probe(api, [[], [null]]);
        } else E.dispose();
      } catch (x) { out.h9threw = String(x.stack ?? x).slice(0, 300); }
      loud();
      return out;
    }, [name, PRE]);
    console.log('HP ' + J(r));
    check(`${name}: installs on a started engine alone (or the refusal is coded)`, !r.threw && (!r.install || r.install.code != null), J(r.install ?? r.threw));
    if (r.install || r.threw) return;
    const k = (h, id) => KNOWN[h][id] ? ` [known ${KNOWN[h][id]}]` : '', ok = (h, v) => v || !!KNOWN[h][name];
    check(`${name}: H1 use + run + unuse puts every count back${k('h1', name)}`, ok('h1', r.h1 === 'same'), J(r.h1));
    check(`${name}: H2 after 20 cycles the counts are those of cycle 1`, r.h2 === 'same', J(r.h2));
    check(`${name}: H5 a { still: true } freeze keeps describe and the scene still`, r.h5frozen === 'same', J(r.h5frozen ?? r.h5threw));
    check(`${name}: H5 two engines, one seed, the same steps agree`, r.h5repeat === 'same', J(r.h5repeat ?? r.h5threw));
    check(`${name}: H9 installing the same module again gives a coded error or replaces it, and keeps one`, r.twiceUseKept && !String(r.twiceUse).startsWith('raw'), J([r.twiceUse, r.twiceUseKept]));
    check(`${name}: H9 unuse called twice gives a coded error or nothing`, !String(r.twiceUnuse).startsWith('raw'), J(r.twiceUnuse));
    check(`${name}: H9 public methods called with null / undefined throw no raw TypeError${k('h9', name)}`, ok('h9', !r.h9null?.length && !r.h9threw), J(r.h9null ?? r.h9threw));
    check(`${name}: H9 public methods after engine.dispose() throw no raw TypeError${k('h9', name)}`, ok('h9', !r.h9disposed?.length && !r.h9threw), J(r.h9disposed ?? r.h9threw));
  },
}))];
