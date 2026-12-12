// Lifecycle releases: what a handle, a module or a replaced playthrough must give back. Each test builds fresh headless engines. Run: npm test -- "lifecycle releases"
const LOAD = '/tests/loading/index.html';

export const specs = [
  {
    name: 'lifecycle releases: a model copy added in play returns its lease when the playthrough is replaced, and a game-built mesh is not disposed',
    url: LOAD,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = __threedogThree, { make, gltfUrl } = threedogLoad;
        const E = make('lr-copy', { ui: { loading: false } }); await E.start();
        E.assets.manifest({ models: { rock: gltfUrl() } });
        await E.session.newGame(); E.ui.close('title'); E.dev.step(0.5);   // a fixed step makes it play, not boot
        const base = E.assets._users('rock');
        let disposed = 0;
        for (let i = 0; i < 10; i++) {
          E.add(await E.assets.model('rock'));
          const own = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial());
          own.geometry.addEventListener('dispose', () => disposed++);
          E.add(own);
          await E.session.newGame(); E.dev.step(0.5);
        }
        const out = { base, now: E.assets._users('rock'), disposed };
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      check('ten replaced playthroughs leave no model lease behind', r.base === r.now, JSON.stringify(r));
      check('a mesh the game built itself is not disposed by the handle', r.disposed === 0, JSON.stringify(r));
    },
  },
  {
    name: 'lifecycle releases: a model copy taken at boot and added again in every session:start keeps its lease and animator; one taken in play still gives them back',
    url: LOAD,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const T = __threedogThree, { make, gltfUrl } = threedogLoad;
        const E = make('lr-boot', { ui: { loading: false } }); await E.start();
        E.assets.manifest({ models: { rock: gltfUrl() } });
        const hero = await E.assets.model('rock');   // boot: the game keeps this one and adds it again for each playthrough
        const anim = E.assets.animate(hero, { states: {} });
        let disposed = 0, add = true; const dispose = anim.dispose.bind(anim); anim.dispose = () => { disposed++; dispose(); };
        E.events.on('session:start', () => { if (add) E.add(hero); });
        const out = { rounds: [] };
        for (let i = 0; i < 3; i++) { await E.session.newGame(); out.rounds.push({ users: E.assets._users('rock'), animator: E.assets.animatorOf(hero) === anim, parent: !!hero.parent }); }
        out.disposed = disposed;
        // a copy taken in play is still the playthrough's: its lease goes back when the playthrough is replaced
        add = false; E.ui.close('title'); E.dev.step(0.5);
        const before = E.assets._users('rock');
        E.add(await E.assets.model('rock')); const during = E.assets._users('rock');
        await E.session.newGame(); out.play = { before, during, after: E.assets._users('rock') };
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('after three new games the boot copy is on stage with its lease and animator', r.rounds?.every(x => x.users === 1 && x.animator && x.parent) && r.disposed === 0, J);
      check('a copy taken in play gives its lease back with the playthrough', r.play?.during === r.play?.before + 1 && r.play?.after === r.play?.before, J);
    },
  },
  {
    name: 'lifecycle releases: engine.dispose still disposes the second built stream entry when the first one dispose throws, and a later remove does not dispose again',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'lr-endbuilt' });
        await E.start();
        const a = new THREE.Object3D(), b = new THREE.Object3D(), hits = { a: 0, b: 0 };
        const ha = E.stream.add({ position: [0, 0, 0], radius: 6, build: () => a, dispose: () => { hits.a++; throw new Error('boom'); } });
        const hb = E.stream.add({ position: [1, 0, 0], radius: 6, build: () => b, dispose: () => { hits.b++; } });
        for (let i = 0; i < 60 && !(a.parent && b.parent); i++) { E.dev.step(0.1, { describe: false }); E.jobs.run({ deterministic: false }); await new Promise(res => setTimeout(res, 5)); }
        const up = !!(a.parent && b.parent);
        E.dispose();
        const first = { ...hits };
        ha.remove(); hb.remove();
        [console.error, console.warn] = quiet;
        return { up, first, after: { ...hits } };
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('both entries were built', r.up === true, J);
      check('the throwing dispose did not stop the next one: each ran once', r.first?.a === 1 && r.first?.b === 1, J);
      check('removing the handles afterwards disposes nothing again', r.after?.a === 1 && r.after?.b === 1, J);
    },
  },
  {
    name: 'lifecycle releases: a file level loaded with addToScene false gives its lease back on unload, twenty times',
    url: '/tests/a/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const buf = await threedogTest.toGLB(threedogTest.buildTestBlock());
        const url = URL.createObjectURL(new Blob([buf], { type: 'model/gltf-binary' }));
        const held = () => Object.values(engine.describe().assets?.leases ?? {}).reduce((a, b) => a + b, 0);
        const { level } = threedogTest;
        engine.unuse('level'); engine.use(level({ addToScene: false }));
        await engine.level.load(url); engine.level.unload();
        const base = held();
        let rooted = false;
        for (let i = 0; i < 20; i++) { await engine.level.load(url); rooted ||= !engine.level.root.parent; engine.level.unload(); }
        return { base, now: held(), rooted };
      }).catch(err => ({ err: String(err) }));
      check('the root stayed out of the scene', r.rooted === true, JSON.stringify(r));
      check('twenty load/unload rounds leave the lease count at its baseline', r.base === r.now && !r.err, JSON.stringify(r));
    },
  },
  {
    name: 'lifecycle releases: a module timer cancelled by its handle is not revived by a new game; kept and boot timers still are',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'lr-timer');
        let boot = 0; E.time.after(2, () => boot++);   // boot code: comes back at every new game
        await E.start();
        E.dev.step(0.1, { render: false });
        const hits = { cancelled: 0, kept: 0 };
        let cancel;
        await E.use({ name: 'lrMod', type: 'rules', install(e, ctx) { cancel = ctx.track(e.time.after(2, () => hits.cancelled++)); ctx.track(e.time.after(2, () => hits.kept++)); } });
        cancel.remove();
        const out = { fired: [] };
        for (let i = 0; i < 2; i++) { await E.session.newGame(); E.dev.step(3, { render: false }); out.fired.push({ ...hits, boot }); }
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('the cancelled timer never fires again, over two new games', r.fired?.every(f => f.cancelled === 0), J);
      check('the kept module timer and the boot timer come back at each new game', r.fired?.[0].kept === 1 && r.fired[1].kept === 2 && r.fired[0].boot === 1 && r.fired[1].boot === 2, J);
    },
  },
  {
    name: 'lifecycle releases: removing an effect definition or unloading particles ends its emitters through their handles',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'lr-particles');
        E.use(T.particles());
        await E.start(); E.dev.step(0.1, { render: false });
        const P = E.gfx.particles, o = new THREE.Object3D(), out = {};
        const tracked = () => E.session.describe().tracked, base = tracked();
        const c = P.define('c', { max: 10 }), e3 = P.attach('c', o, { rate: 1 });
        P.define('c', { max: 20 });   // same name again: the emitter moves to the new definition
        out.takeover = e3.active === true && P.emitters.size === 1 && e3.fx !== c;
        e3.remove();
        const a = P.define('a', { max: 10 }), e1 = P.attach('a', o, { rate: 1 });
        out.held = tracked() - base;
        a.remove();
        out.afterDef = { active: e1.active, tracked: tracked() - base };
        P.define('b', { max: 10 }); const e2 = P.attach('b', o, { rate: 1 });
        E.unuse('particles');
        out.afterUnload = { active: e2.active, tracked: tracked() - base };
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('a same-name define still takes the emitters over', r.takeover === true, J);
      check('the playthrough scope held the emitter before', r.held === 1, J);
      check('removing the definition ends its emitter and the scope lets go', r.afterDef?.active === false && r.afterDef.tracked === 0, J);
      check('unloading the module ends its emitters and the scope lets go', r.afterUnload?.active === false && r.afterUnload.tracked === 0, J);
    },
  },
  {
    name: 'lifecycle releases: unloading and installing nav ten times leaves one build lane at most, and paths still work',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const g = new THREE.Group(), floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40, 4, 4).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial()); floor.name = 'floor'; g.add(floor);
        const E = mk(T.createEngine, 'lr-nav', { threads: 0 });
        const nav = () => T.nav({ agentRadius: 0.8, sizes: [] });
        E.use(T.world(), T.colliders(), T.characters({ npcs: true }), T.level({ scene: g }), nav());
        await E.start(); E.dev.halt();
        const late = async () => {   // a body size nobody declared: cut in the build lane
          let got = null; E.characters.findPath([-5, 0, -5], [5, 0, 5], (p, st) => { got = st; }, { radius: 0.2 });
          for (let i = 0; i < 400 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 5)); }
          return got;
        };
        const out = { first: await late() }, lanes = [];
        for (let i = 0; i < 10; i++) { E.unuse('nav'); E.use(nav()); lanes.push(E.threads.lanes.size); if (i < 9) await late(); }
        out.lanes = lanes; out.after = await late();
        out.finalLanes = [...E.threads.lanes].filter(l => l.name === 'navbuild').length;
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('the lane count does not grow across unload/install rounds', !r.err && r.lanes?.every(n => n === 0) && r.finalLanes <= 1, J);
      check('a path asked after the rounds still comes back', r.first !== null && r.after !== null && r.first === r.after, J);
    },
  },
  {
    name: 'lifecycle releases: unloading nav while a build is in its lane raises no unhandled rejection and no error, and the page stays usable',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const g = new THREE.Group(), floor = new THREE.Mesh(new THREE.PlaneGeometry(40, 40, 4, 4).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial()); floor.name = 'floor'; g.add(floor);
        const E = mk(T.createEngine, 'lr-nav-inflight', { threads: 0 });
        E.use(T.world(), T.colliders(), T.characters({ npcs: true }), T.level({ scene: g }), T.nav({ agentRadius: 0.8, sizes: [] }));
        await E.start(); E.dev.halt();
        const bad = [], onRej = ev => bad.push(String(ev.reason?.message ?? ev.reason)); addEventListener('unhandledrejection', onRej);
        const errs = [], ce = console.error, cw = console.warn; console.error = (...a) => errs.push(String(a[0])); console.warn = (...a) => errs.push(String(a[0]));
        E.characters.findPath([-5, 0, -5], [5, 0, 5], () => {}, { radius: 0.2 });   // a size nobody declared: cut in the build lane
        E.dev.step(1 / 60, { render: false, describe: false });
        const m = [...(E.nav?.meshes?.values() ?? [])].find(x => x.pending);
        let settled = false; m?.built.then(() => { settled = true; }, () => { settled = true; });
        E.unuse('nav');
        await new Promise(res => setTimeout(res, 300));
        const out = { hadPending: !!m, settled, bad: [...bad], errs: [...errs] };
        removeEventListener('unhandledrejection', onRej); console.error = ce; console.warn = cw;
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('a build was in flight when nav unloaded', r.hadPending === true, J);
      check('no unhandled rejection and no reported error', !r.err && r.bad?.length === 0 && r.errs?.length === 0, J);
    },
  },
  {
    name: 'lifecycle releases: a replaced named boot timer comes back once per new game, and a timer of an unused module does not come back',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'lr-named');
        const hits = { first: 0, second: 0, mod: 0 };
        E.time.after(2, () => hits.first++, { name: 'cd' });
        E.time.after(2, () => hits.second++, { name: 'cd' });   // same name: replaces the first
        await E.start();
        await E.use({ name: 'lrGone', type: 'rules', install(e, ctx) { ctx.track(e.time.after(2, () => hits.mod++)); } });
        E.unuse('lrGone');
        const out = { fired: [] };
        for (let i = 0; i < 2; i++) { await E.session.newGame(); E.dev.step(3, { render: false }); out.fired.push({ ...hits }); }
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('only the replacement fires, once per new game', r.fired?.every((f, i) => f.first === 0 && f.second === i + 1), J);
      check('a timer of a module that was unused never fires again', r.fired?.every(f => f.mod === 0), J);
    },
  },
  {
    name: 'lifecycle releases: a level held in memory with addToScene false keeps its objects whole through unload and can load again',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const g = new THREE.Group(), mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial()); g.add(mesh);
        let disposed = 0; mesh.geometry.addEventListener('dispose', () => disposed++); mesh.material.addEventListener('dispose', () => disposed++);
        const E = mk(T.createEngine, 'lr-memlevel');
        E.use(T.level({ addToScene: false }));
        await E.start();
        const out = { rounds: [] };
        for (let i = 0; i < 3; i++) {
          await E.level.load(g); const loaded = !!E.level.root;
          E.level.unload();
          out.rounds.push({ loaded, kids: g.children.length, disposed, inScene: !!g.parent });
        }
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('three load/unload rounds: the level is there each time, its mesh stays attached and undisposed', !r.err && r.rounds?.length === 3 && r.rounds.every(x => x.loaded && x.kids === 1 && x.disposed === 0 && !x.inScene), J);
    },
  },
  {
    name: 'lifecycle releases: a handle held by both session.track and ctx.track is removed once',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'lr-both');
        await E.start();
        let removed = 0;
        await E.use({ name: 'lrBoth', type: 'rules', install(e, ctx) { const h = { remove() { removed++; } }; e.session.track(h); ctx.track(h); } });
        await E.session.newGame();
        const afterNew = removed;
        E.unuse('lrBoth');
        const out = { afterNew, afterUnuse: removed };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('the handle was removed once in total (new game, then the module unload)', !r.err && r.afterUnuse === 1, J);
    },
  },
  {
    name: 'lifecycle releases: a handle a module removes itself leaves the module\'s tracked set; unloading still removes what is left',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'lr-track');
        E.use(T.world(), T.inventory(), T.content(), T.quests({ notify: false }), T.dialogue());
        await E.start();
        let ctxOf, prev = null, live = 0;
        await E.use({ name: 'lrTrack', type: 'rules', install(e, ctx) { ctxOf = ctx; } });
        const set = () => E._modTracked.get('lrTrack')?.size ?? 0;
        for (let i = 0; i < 100; i++) {   // a module that replaces its quest definition: the old handle is removed, the new one tracked
          prev?.remove();
          prev = ctxOf.track(E.quests.define('lrq', { title: 'q', steps: [{ text: 's', done: () => false }] }));
        }
        const sized = set();
        let kept = 0; ctxOf.track({ remove: () => kept++ }); ctxOf.track({ remove: () => kept++ });
        E.unuse('lrTrack');
        const out = { sized, kept, quest: !!E.quests.defs.get('lrq') };
        E.dispose();
        return out;
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('100 replaced definitions leave one tracked handle', r.sized === 1, J);
      check('unloading removes the handles that are left, the quest included', r.kept === 2 && r.quest === false, J);
    },
  },
  {
    name: 'lifecycle releases: session.track of a fired events.once leaves the scope; engine.dispose removes what the playthrough still holds, once, and returns boot-copy leases',
    url: LOAD,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, gltfUrl } = threedogLoad;
        const E = make('lr-sess', { ui: { loading: false } }); await E.start();
        E.assets.manifest({ models: { rock: gltfUrl() } });
        const hero = await E.assets.model('rock');   // boot copy: only taken out of the scene by its handle
        await E.session.newGame(); E.ui.close('title'); E.dev.step(0.5);
        E.add(hero);
        const base = E.session._tracked.size;
        for (let i = 0; i < 1000; i++) { E.session.track(E.events.once('lr:ping', () => {})); E.events.emit('lr:ping'); }
        const afterOnce = E.session._tracked.size;
        let ticks = 0, cleared = 0;
        const id = setInterval(() => ticks++, 5);
        E.session.track({ remove: () => { cleared++; clearInterval(id); } });
        const held = E.assets._users('rock');
        E.dispose(); E.dispose();
        const t0 = ticks; await new Promise(r => setTimeout(r, 40));
        return { base, afterOnce, cleared, stopped: ticks === t0, held, after: E.assets._users('rock') };
      }).catch(err => ({ err: String(err) }));
      const J = JSON.stringify(r);
      check('1000 fired once-handles leave the scope at its baseline', r.afterOnce === r.base, J);
      check('dispose stops a tracked interval, and a second dispose does not remove again', r.cleared === 1 && r.stopped === true, J);
      check('the boot copy added in play has given its lease back after dispose', r.held === 1 && r.after === 0, J);
    },
  },
];
