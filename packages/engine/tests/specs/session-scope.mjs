// The playthrough's scope (core/saves/session.js): handles made outside boot end with every successful state replacement, quick load included.
// One judge for "start-up code or play" (session._phase), one place that removes (saveApply.js applyRead). Run: npm test -- scope
const PAGE = '/tests/threads/';
const show = r => JSON.stringify(r).slice(0, 700);

export const specs = [
  {
    name: 'scope boot vs play: code before the first fixed step is boot (title or not), the first step that ran makes play, session:start listeners are setup',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-phase');
        await E.start();
        out.afterStart = E.session._phase();            // `await engine.start()` then game code: still start-up code
        E.time.after(50, () => {});                      // so this one is the game's set-up
        out.bootTracked = E.session.describe().tracked;
        const timers0 = E.dev.counts().timers;
        E.dev.step(0.1, { render: false });
        out.afterStep = E.session._phase();
        E.time.after(50, () => {});
        out.playTracked = E.session.describe().tracked;
        let inListener = null; E.events.on('session:start', () => { inListener = E.session._phase(); });
        await E.session.newGame();
        out.newGame = { inListener, timers: E.dev.counts().timers - timers0, tracked: E.session.describe().tracked };
        E.dispose();
        // a title that is up is boot too, whatever ran before; closing it by a new game and quitting again brings it back
        const T = mk(createEngine, 'sc-title', { ui: { loading: false, title: { title: 'T' } } });
        await T.start();
        T.dev.step(0.1, { render: false });
        out.title = { up: T.ui.isOpen('title'), phase: T.session._phase() };
        await T.session.newGame(); T.dev.step(0.1, { render: false });
        out.titleGone = T.session._phase();
        await T.session.quit();
        out.titleBack = { up: T.ui.isOpen('title'), phase: T.session._phase() };
        T.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('right after start() it is still boot, and a timer made then is not adopted', r.afterStart === 'boot' && r.bootTracked === 0, show(r));
      check('after a fixed step ran it is play, and a function timer made then is adopted', r.afterStep === 'play' && r.playTracked === 1, show(r));
      check('a new game is setup inside its listeners; the play timer is gone, the boot timer is back', r.newGame.inListener === 'setup' && r.newGame.timers === 0 && r.newGame.tracked === 0, show(r));
      check('the title being up is boot; after a new game it is play; after quit the title is back and boot again', r.title.up && r.title.phase === 'boot' && r.titleGone === 'play' && r.titleBack.up && r.titleBack.phase === 'boot', show(r));
    },
  },
  {
    name: 'scope ends on quick load: saves.load removes the handles made in play (function timer, session.track), keeps boot ones, and counts a generation',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-quick');
        const hits = { boot: 0, play: 0, tracked: 0 };
        E.events.on('sc:ping', () => hits.boot++);       // boot-time listener: the game's
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        E.time.after(5, () => hits.play++);
        E.session.track(E.events.on('sc:ping', () => hits.tracked++));
        out.before = E.session.describe().tracked;
        out.ok = await E.saves.load('a');
        out.after = E.session.describe().tracked;
        E.events.emit('sc:ping');
        E.dev.step(6, { render: false });
        out.hits = { ...hits };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('the quick load succeeded and emptied the scope', r.ok === true && r.before === 2 && r.after === 0, show(r));
      check('the play timer never fires, the tracked listener is gone, the boot listener stays', r.hits.play === 0 && r.hits.tracked === 0 && r.hits.boot === 1, show(r));
    },
  },
  {
    name: 'scope kept on failed load: a part whose load throws leaves the handles of the playthrough and the generation as they were (quick and session doors)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-fail');
        let bad = false;
        E.saves.define('scBad', { save: () => ({ v: 1 }), load: () => { if (bad) throw new Error('sc boom'); } });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        let hits = 0;
        E.time.after(5, () => hits++);
        E.session.track(E.events.on('sc:ping', () => hits += 10));
        const was = { tracked: E.session.describe().tracked };
        bad = true;
        out.quick = await E.saves.load('a');
        out.session = await E.session.load('a');
        E.dev.error = null; E.mod.get('freeze').release('error');
        out.same = E.session.describe().tracked === was.tracked;
        E.events.emit('sc:ping');
        E.dev.step(6, { render: false });
        out.hits = hits;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('both doors fail', r.quick === false && r.session === false, show(r));
      check('the scope is as it was, and the handles still work', r.same && r.hits === 11, show(r));
    },
  },
  {
    name: 'ctx track moves to module: a handle a module tracks while it installs in play is the module\'s, a quick load leaves it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-mod');
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        let modHits = 0, ownHits = 0;
        await E.use({ name: 'scMod', type: 'rules', install(e, ctx) { ctx.track(e.time.after(5, () => modHits++)); e.time.after(5, () => ownHits++); } });
        out.tracked = E.session.describe().tracked;     // only the untracked call stays in the scope
        await E.saves.load('a');
        E.dev.step(6, { render: false });
        out.hits = { modHits, ownHits };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('only the handle the module did not track joined the scope', r.tracked === 1, show(r));
      check('the module\'s timer survived the quick load, the other did not', r.hits.modHits === 1 && r.hits.ownHits === 0, show(r));
    },
  },
  {
    name: 'fn timer quick load: a function timer made in play is gone after saves.load and after session.load; a boot one fires once, from its own delay',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-fn');
        const h = { boot: 0, play: 0 };
        E.time.after(5, () => h.boot++);
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const run = async door => {
          h.boot = h.play = 0;
          E.time.after(5, () => h.play++);
          await door();
          E.dev.step(6, { render: false });
          return { ...h };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.load('a'));
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('quick load: the play timer is gone', r.quick.play === 0, show(r));
      check('session.load: the play timer is gone, the boot timer is back with its delay', r.session.play === 0 && r.session.boot === 1, show(r));
    },
  },
  {
    name: 'load-time handle stays: what a part\'s load() or a module\'s afterLoad makes during the load belongs to the new playthrough, on every door',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-late');
        let fromPart = 0, fromHook = 0;
        E.saves.define('scPart', { save: () => ({ v: 1 }), load: () => { E.time.after(5, () => fromPart++); } });
        E.use({ name: 'scHook', type: 'rules', afterLoad(e) { e.time.after(5, () => fromHook++); } });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        fromPart = fromHook = 0;
        await E.saves.load('a');
        out.quick = { tracked: E.session.describe().tracked };
        E.dev.step(6, { render: false });
        out.quickHits = [fromPart, fromHook];
        fromPart = fromHook = 0;
        await E.session.load('a');
        out.session = { tracked: E.session.describe().tracked };
        E.dev.step(6, { render: false });
        out.sessionHits = [fromPart, fromHook];
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('quick load: both handles are in the new scope and fire', r.quick.tracked === 2 && r.quickHits.join() === '1,1', show(r));
      check('session.load: the same', r.session.tracked === 2 && r.sessionHits.join() === '1,1', show(r));
    },
  },
  // ---- T2: windows and input ----
  {
    name: 'game window closed by load: a window opened in play (a game-over screen) closes when its own button loads, and walking reads again; the same through saves.load',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-win');
        E.input.define('step', { keys: ['KeyW'], context: 'walk' });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const win = all.createWindow(E, { id: 'gameover', title: () => 'Game over', render: () => '<button>Retry</button>' });
        const run = async door => {
          win.toggle(true);
          E.dev.step(0.1, { render: false });
          const during = { open: win.open, blocked: E.input.blockedBy('step').join() };
          await door();
          E.dev.step(0.1, { render: false });
          return { during, open: win.open, blocked: E.input.blockedBy('step'), holders: E.input.holders.length };
        };
        out.session = await run(() => E.session.load('a'));
        out.quick = await run(() => E.saves.load('a'));
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['session', 'quick']) check(`${k}: the window blocked walking, then closed, and the walk action reads`, r[k].during.open && r[k].during.blocked === 'win-gameover' && !r[k].open && r[k].blocked.length === 0 && r[k].holders === 0, show(r));
    },
  },
  {
    name: 'game window closed by quick load: a part opened with ui.open in play (the inventory) closes with its freeze and context; one the player closed leaves no stale handle',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-part');
        E.use(all.inventory({ pauseGame: true }));
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        E.ui.open('inventory');
        out.open = { open: E.ui.isOpen('inventory'), tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { open: E.ui.isOpen('inventory'), holders: E.input.holders.length, frozen: E.time.frozen, tracked: E.session.describe().tracked };
        E.ui.open('inventory'); E.ui.close('inventory');
        out.closed = E.session.describe().tracked;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('opened in play it was in the scope', r.open.open && r.open.tracked === 1, show(r));
      check('the quick load closed it: no context, no freeze', !r.after.open && r.after.holders === 0 && !r.after.frozen && r.after.tracked === 0, show(r));
      check('closed by the player, it left the scope', r.closed === 0, show(r));
    },
  },
  {
    name: 'title survives quit: the title is the engine\'s own part, never in the scope, and stands again after quit',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-title2', { ui: { loading: false, title: { title: 'T' } } });
        await E.start();
        out.up = E.ui.isOpen('title');
        await E.session.newGame();
        E.dev.step(0.1, { render: false });
        out.afterNew = { up: E.ui.isOpen('title'), tracked: E.session.describe().tracked };
        await E.session.quit();
        out.afterQuit = { up: E.ui.isOpen('title'), tracked: E.session.describe().tracked, blocked: E.input.blockedBy().join() };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('the title shows at start, closes with a new game, and is back (blocking input) after quit, never tracked', r.up && !r.afterNew.up && r.afterNew.tracked === 0 && r.afterQuit.up && r.afterQuit.tracked === 0 && r.afterQuit.blocked === 'ui-title', show(r));
    },
  },
  {
    name: 'input push dies with playthrough: a context the game pushes in play pops on quick load and on session.load; one pushed in boot stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-push');
        E.input.push('bootctx', { pass: true });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const run = async door => {
          E.input.push('menu');
          E.dev.step(0.1, { render: false });
          const during = E.input.holders.map(h => h.context).join();
          await door();
          E.dev.step(0.1, { render: false });
          return { during, after: E.input.holders.map(h => h.context).join(), tracked: E.session.describe().tracked };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.load('a'));
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'session']) check(`${k}: the play push is gone, the boot one stays`, r[k].during === 'bootctx,menu' && r[k].after === 'bootctx' && r[k].tracked === 0, show(r));
    },
  },
  {
    name: 'boot window stays: a window opened before the first fixed step is the game\'s set-up and survives a quick load and a new game',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-bootwin');
        await E.start();
        const win = all.createWindow(E, { id: 'hud-panel', title: () => 'Panel', render: () => '<p>x</p>' });
        win.toggle(true);
        out.tracked = E.session.describe().tracked;
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        await E.saves.load('a');
        out.quick = win.open;
        await E.session.newGame();
        out.session = win.open;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('opened in boot: not in the scope, still open after both doors', r.tracked === 0 && r.quick && r.session, show(r));
    },
  },
  {
    name: 'dialogue survives own close: the dialogue\'s input context is the module\'s own, not the playthrough\'s; ending it by itself leaves nothing to remove twice',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const errs = []; const quiet = [console.error, console.warn]; console.error = (...a) => errs.push(String(a[0])); console.warn = () => {};
        const E = mk(createEngine, 'sc-dlg');
        E.use(all.dialogue());
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        E.dialogue.say('Hello', { speaker: 'x' });
        E.dev.step(0.1, { render: false });
        out.during = { tracked: E.session.describe().tracked, blocked: E.input.blockedBy().join() };
        E.dialogue.end();
        E.dev.step(0.1, { render: false });
        await E.saves.load('a');
        E.dev.step(0.1, { render: false });
        out.after = { blocked: E.input.blockedBy().length, errs: errs.length };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('while talking nothing was adopted, and after its own end and a load input is free', r.during.tracked === 0 && r.during.blocked.includes('dialog') && r.after.blocked === 0 && r.after.errs === 0, show(r));
    },
  },
  // ---- T3: engine-written properties the game took ----
  {
    name: 'yield in play handed back: a direct write in play makes the engine yield, and every state replacement gives the property back (far here)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-yield');
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const o = E._owned.get('view.far');
        const run = async door => {
          o.mark(); E.camera.far += 111; o.check();
          const during = { mode: o.mode, tracked: E.session.describe().tracked };
          await door();
          return { during, mode: o.mode, tracked: E.session.describe().tracked };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.load('a'));
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'session']) check(`${k}: yielded in play, engine again after`, r[k].during.mode === 'yielded' && r[k].during.tracked === 1 && r[k].mode === 'engine' && r[k].tracked === 0, show(r));
    },
  },
  {
    name: 'boot yield stays: a value the game wrote in boot (before the first fixed step) is its set-up and survives a load; a manual() taken in boot too',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-bootyield');
        await E.start();
        const far = E._owned.get('view.far'), fov = E._owned.get('view.fov');
        far.mark(); E.camera.far = 777; far.check();
        E.view.manual('fov');
        out.before = { far: far.mode, fov: fov.mode, tracked: E.session.describe().tracked };
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        await E.saves.load('a');
        await E.session.load('a');
        out.after = { far: far.mode, fov: fov.mode };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('taken in boot: not in the scope, still the game\'s after both doors', r.before.far === 'yielded' && r.before.fov === 'manual' && r.before.tracked === 0 && r.after.far === 'yielded' && r.after.fov === 'manual', show(r));
    },
  },
  {
    name: 'camera boot yield reset: a pose the game wrote onto the camera in boot (a title backdrop) is handed back to the cameras by a new game and by a quick load',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-camyield');
        await E.start();
        E.dev.step(0.1, { render: false });
        E.cameras._own();
        const o = E._owned.get('camera');
        await E.saves.save('a');
        const run = async (door, boot) => {
          o.mark(); E.camera.position.x += 5; o.check();
          const was = o.mode;
          await door();
          return { was, now: o.mode };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.newGame());
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('both doors handed the camera back', r.quick.was === 'yielded' && r.quick.now === 'engine' && r.session.was === 'yielded' && r.session.now === 'engine', show(r));
    },
  },
  {
    name: 'pixel ratio yield kept: pixel ratio, aspect and tone mapping are display settings: a takeover in play survives every load',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-display');
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const ids = ['view.pixelRatio', 'view.aspect', 'toneMapping'];
        for (const id of ids) E._owned.get(id).manual(true, 'settings menu');
        out.tracked = E.session.describe().tracked;
        await E.saves.load('a');
        await E.session.load('a');
        out.modes = ids.map(id => E._owned.get(id).mode);
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('never adopted, still manual after both doors', r.tracked === 0 && r.modes.every(m => m === 'manual'), show(r));
    },
  },
  {
    name: 'manual in play handed back: engine.view.manual(key) taken in play ends with the playthrough; its handle can still remove it first, without leaving a stale entry',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-manual');
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const far = E._owned.get('view.far');
        E.view.manual('far');
        out.taken = { mode: far.mode, tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { mode: far.mode, tracked: E.session.describe().tracked };
        const h = E.view.manual('far'); h.remove();
        out.removed = { mode: far.mode, tracked: E.session.describe().tracked };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('taken in play it is in the scope; a load hands it back; remove() by the game leaves no entry', r.taken.mode === 'manual' && r.taken.tracked === 1 && r.after.mode === 'engine' && r.after.tracked === 0 && r.removed.mode === 'engine' && r.removed.tracked === 0, show(r));
    },
  },
  // ---- T4: sound, particles, decals, cameras ----
  {
    name: 'loop sfx stops on load: a looping sound the game starts in play stops on a quick load and on session.load; a one-shot never enters the scope; a loop started in boot plays on',
    url: PAGE,
    async run({ check, ev, page }) {
      await page.mouse.click(400, 300);   // browsers unlock audio on the first click
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-loop');
        E.assets.manifest({ name: 'sc-loop-sounds', sounds: { hum: (au, p, o) => { au.playTone({ freq: 200, dur: 5, out: o }); return 5; } } });
        E.audio._init(); await E.audio.ctx.resume();
        const bootLoop = E.audio.playSfx('hum', { loop: true });
        // file loops decode before they play: a stand-in loader holds each file until release(), so a state replacement can land during the wait
        const buf = E.audio.ctx.createBuffer(1, 4410, 44100), waiting = [];
        E.audio.load = () => new Promise((res, rej) => waiting.push(ok => ok ? res(buf) : rej(new Error('decode failed'))));
        const release = (ok = true) => waiting.splice(0).forEach(f => f(ok));
        const bootFile = E.audio.play('/sfx/hum.ogg', { loop: true });
        await E.start();
        E.dev.step(0.1, { render: false });
        release();
        const bootFileH = await bootFile;
        await E.saves.save('a');
        const run = async door => {
          const loop = E.audio.playSfx('hum', { loop: true }), shot = E.audio.playSfx('hum');
          const during = { loop: !!loop, tracked: E.session.describe().tracked };
          await door();
          return { during, stopped: loop._stopped, shotStopped: shot._stopped, tracked: E.session.describe().tracked };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.load('a'));
        out.boot = !bootLoop._stopped;
        // a file loop asked for in play and still decoding when a load ends the playthrough never starts; one whose playthrough goes on joins the scope once decoded
        const fileRun = async door => {
          const p = E.audio.play('/sfx/hum.ogg', { loop: true });
          if (door) await door();
          release();
          const h = await p;
          return { started: !!h && !h._stopped, tracked: E.session.describe().tracked };
        };
        out.fileQuick = await fileRun(() => E.saves.load('a'));
        out.fileSession = await fileRun(() => E.session.newGame());
        out.fileKept = await fileRun(null);
        await E.saves.load('a');
        // a file that fails to decode rejects as before and leaves nothing in the scope
        const failed = E.audio.play('/sfx/hum.ogg', { loop: true });
        release(false);
        out.fileFailed = { err: await failed.then(() => null, err => err.message), tracked: E.session.describe().tracked };
        out.bootFile = !!bootFileH && !bootFileH._stopped;
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'session']) check(`${k}: the loop was adopted alone and stopped; nothing left in the scope`, r[k].during.loop && r[k].during.tracked === 1 && r[k].stopped && r[k].tracked === 0, show(r));
      check('the boot loop keeps playing', r.boot, show(r));
      check('a boot file loop decoded after start plays on through both loads, outside the scope', r.bootFile, show(r));
      for (const k of ['fileQuick', 'fileSession']) check(`${k}: a file loop still decoding when the playthrough ended never starts and leaves nothing in the scope`, !r[k].started && r[k].tracked === 0, show(r));
      check('a file loop whose playthrough goes on starts and joins the scope', r.fileKept.started && r.fileKept.tracked === 1, show(r));
      check('a failed decode rejects and leaves nothing in the scope', r.fileFailed.err === 'decode failed' && r.fileFailed.tracked === 0, show(r));
    },
  },
  {
    name: 'emitter gone after load: an emitter attached in play stops with the playthrough, one attached in boot stays',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-emit');
        E.use(all.particles({ effects: { puff: { rate: 5, lifetime: 1 } } }));
        const o = new THREE.Object3D(); E.scene.add(o);
        const boot = E.gfx.particles.attach('puff', o);
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const play = E.gfx.particles.attach('puff', o);
        out.during = { n: E.gfx.particles.emitters.size, tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { n: E.gfx.particles.emitters.size, play: E.gfx.particles.emitters.has(play), boot: E.gfx.particles.emitters.has(boot), tracked: E.session.describe().tracked };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('the play emitter left, the boot one stays, the scope is empty', r.during.n === 2 && r.during.tracked === 1 && r.after.n === 1 && !r.after.play && r.after.boot && r.after.tracked === 0, show(r));
    },
  },
  {
    name: 'cutscene await timer on load: a do step awaiting a play-time timer that a load removed ends its run at once, gives the autosave turn back, and a late settle runs no later step',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-cut-timer');
        E.use(all.timeline());
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const macro = () => new Promise(res => setTimeout(res, 0));
        // the documented wait-in-code pattern: a function timer made in play, which the load removes with the playthrough (session.js scope)
        const run = async door => {
          const ran = [], ends = [];
          const off = E.events.on('timeline:end', p => ends.push(p.ending));
          const p = E.timeline.play([{ do: async e => { await new Promise(res => e.time.after(5, res)); ran.push('awaited'); } }, { do: () => { ran.push('rest'); } }], { actors: [] });
          E.dev.step(0.1, { render: false });
          const during = { playing: E.timeline.playing, turns: E.saves._replace.turns };
          await door(); await macro();
          let res = null; p.then(v => { res = v; }); await macro();
          off.remove();
          return { during, res, ends, ran, playing: E.timeline.playing, turns: E.saves._replace.turns };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.newGame = await run(() => E.session.newGame());
        // a step that does settle after the drop (the game's own promise): the code after its await is the game's, the steps after it are the run's and do not run
        let late = null; const ran = [], ends = [];
        E.events.on('timeline:end', p => ends.push(p.ending));
        const p = E.timeline.play([{ do: () => new Promise(res => { late = res; }) }, { do: () => { ran.push('rest'); } }], { actors: [] });
        E.dev.step(0.1, { render: false });
        await E.saves.load('a'); await macro();
        late(); await macro(); await p;
        out.late = { ran, ends, turns: E.saves._replace.turns };
        E.saves.autosave(0.001); E.dev.step(0.1, { render: false }); await E.saves.flush();
        out.autosaved = (await E.saves.list()).some(s => s.slot === 'auto');
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'newGame']) {
        check(`${k}: the run held the autosave turn while it played`, r[k].during.playing && r[k].during.turns === 1, show(r[k]));
        check(`${k}: the load ended the run as dropped, once, and gave back the turn`, r[k].res?.ending === 'dropped' && r[k].ends.join() === 'dropped' && !r[k].playing && r[k].turns === 0, show(r[k]));
        check(`${k}: nothing after the removed timer ran`, r[k].ran.length === 0, show(r[k]));
      }
      check('a step that settles after the drop runs no later step and ends the run only once', r.late.ran.length === 0 && r.late.ends.join() === 'dropped' && r.late.turns === 0, show(r.late));
      check('autosave writes again after the dropped runs', r.autosaved, show(r));
    },
  },
  {
    name: 'cutscene load exemption one load: a cutscene a save part starts while loading survives that load only; the next quick load drops it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-cut-load');
        E.use(all.timeline());
        let start = false, p = null;
        E.saves.define('scCut', { save: () => ({}), load: () => { if (start) { start = false; p = E.timeline.play([{ wait: 50 }], { actors: [] }); } } });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        start = true;
        await E.saves.load('a');
        out.kept = E.timeline.playing;
        let res = null; p.then(v => { res = v; });
        await E.saves.load('a'); await new Promise(r => setTimeout(r, 0));
        out.next = { playing: E.timeline.playing, ending: res?.ending ?? null, turns: E.saves._replace.turns };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('the load that started the cutscene keeps it', r.kept, show(r));
      check('a later quick load drops it', !r.next.playing && r.next.ending === 'dropped' && r.next.turns === 0, show(r));
    },
  },
  {
    name: 'particles cleared on load: live particles end with every state replacement, and an emitter that stays starts its path anew where the load put it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-puffs');
        E.use(all.particles({ effects: { puff: { rate: 0, lifetime: 100 }, trail: { rate: 0, ratePerMeter: 2, lifetime: 100 } } }));
        // the emitter's object is put back by the load, as a player is
        const o = new THREE.Object3D(); E.scene.add(o);
        E.saves.define('scSpot', { save: () => ({ x: o.position.x }), load: d => { o.position.x = d.x; } });
        const trail = E.gfx.particles.attach('trail', o);   // boot: the game's set-up, it stays
        await E.start();
        const P = E.gfx.particles;
        E.dev.step(0.1, { render: false }); P.update(0.1);
        await E.saves.save('a');
        for (const [k, door] of [['quick', () => E.saves.load('a')], ['newGame', () => E.session.newGame()]]) {
          P.emit('puff', [0, 0, 0], { count: 10 });
          o.position.x = 10; P.update(0.1);   // played on: the trail walked 10 m
          const during = { puff: P.count('puff'), trail: P.count('trail') };
          await door();
          const after = P.count();
          P.update(0.1);   // the first frame after the load: the object is back at 0, which is no walk
          out[k] = { during, after, next: P.count('trail'), x: o.position.x };
        }
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'newGame']) {
        check(`${k}: particles of the old playthrough were live`, r[k].during.puff === 10 && r[k].during.trail === 20, show(r[k]));
        check(`${k}: none is left after the load`, r[k].after === 0, show(r[k]));
        check(`${k}: the boot emitter sends no trail from where it was to where the load put it`, r[k].x === 0 && r[k].next === 0, show(r[k]));
      }
    },
  },
  {
    name: 'stinger ends with new game: a sounding stinger stops, one still loading never plays, and the music comes back to full level',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        let removed = 0;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-sting');
        E.use(all.music({ tracks: { win: '/w.ogg' } }));
        await E.start();
        E.dev.step(0.1, { render: false });
        const m = E.audio.music, a = E.audio;
        // a stand-in audio graph (as group-t's music test): the bed's gain keeps its schedule, so the level half way through the stinger can be read
        Object.defineProperty(a, 'running', { get: () => true });
        const param = { value: 1, ev: [], setValueAtTime(v, t) { this.ev.push([t, v]); }, linearRampToValueAtTime(v, t) { this.ev.push([t, v]); }, cancelScheduledValues(t) { this.ev = this.ev.filter(x => x[0] < t); } };
        const bed = () => param.ev.filter(x => x[0] <= 0.5).at(-1)?.[1] ?? param.value;   // the stinger lasts 1 s: at 0.5 s it is held at its dip
        m.output = { gain: param, connect() {}, disconnect() {} };
        a.ctx = { currentTime: 0, close: async () => {} };
        const waiting = []; a.play = () => new Promise(res => waiting.push(res));
        const handle = () => ({ source: { buffer: { duration: 1 }, addEventListener() {} }, remove() { removed++; } });
        m.playStinger('win', { duck: 0.3 }); m.playStinger('win', { duck: 0.3 });
        waiting[0](handle()); await new Promise(res => setTimeout(res, 0));   // the first one sounds and dips the bed
        out.during = { stingers: m._stingers.size, bed: bed() };
        const end = m._trackStinger(handle(), 0.1);
        out.overlap = bed();
        end();
        out.restored = bed();
        await E.session.newGame();
        out.after = { removed, stingers: m._stingers.size, bed: bed() };
        waiting[1](handle()); await new Promise(res => setTimeout(res, 0));   // the second finishes loading in the new playthrough
        out.late = { removed, stingers: m._stingers.size, bed: bed() };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('ending a stronger dip restores the other live dip', r.overlap === 0.1 && r.restored === 0.3, show(r));
      check('the stinger sounded and dipped the music', r.during.stingers === 1 && r.during.bed < 1, show(r));
      check('the new game stopped it and gave the music its full level', r.after.removed === 1 && r.after.stingers === 0 && r.after.bed === 1, show(r));
      check('the one still loading is removed when it arrives and dips nothing', r.late.removed === 2 && r.late.stingers === 0 && r.late.bed === 1, show(r));
    },
  },
  {
    name: 'play decal gone after load: a decal made in play is removed by a load and leaves the scope when it expires by itself',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-decal');
        E.use(all.decals());
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const D = E.gfx.decals;
        D.add([0, 0, 0], { size: 1 });
        out.during = { n: D._count(), tracked: E.session.describe().tracked };
        D.add([3, 0, 0], { size: 1, lifetime: 0.2, fade: 0.01 });
        E.dev.step(1, { render: false });
        out.expired = { n: D._count(), tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { n: D._count(), tracked: E.session.describe().tracked };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('made in play it was in the scope; the expired one left it', r.during.n === 1 && r.during.tracked === 1 && r.expired.n === 1 && r.expired.tracked === 1, show(r));
      check('the load removed the rest', r.after.n === 0 && r.after.tracked === 0, show(r));
    },
  },
  {
    name: 'boot decal survives load: a decal made in boot is the game\'s set-up: it stays through a quick load and session.load',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-bootdecal');
        E.use(all.decals());
        await E.start();
        E.gfx.decals.add([0, 0, 0], { size: 1 });
        out.tracked = E.session.describe().tracked;
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        await E.saves.load('a');
        out.quick = E.gfx.decals._count();
        await E.session.load('a');
        out.session = E.gfx.decals._count();
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('not in the scope, still there after both doors', r.tracked === 0 && r.quick === 1 && r.session === 1, show(r));
    },
  },
  {
    name: 'view take dies with playthrough: a camera the game adds in play (the stack entry that holds the view) leaves with a load, the camera the engine adds for its own shots does not',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-cam');
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const rig = () => all.shotRig({ position: [0, 5, 5], lookAt: [0, 0, 0] });
        const mine = E.cameras.add(rig(), { priority: 50 }), own = E.cameras.addOwn(rig(), { priority: 10 });
        out.during = { n: E.cameras.list().length, tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { n: E.cameras.list().length, tracked: E.session.describe().tracked, mine: E.cameras._all.has(mine), own: E.cameras._all.has(own) };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('only the game\'s camera was in the scope and left with the load', r.during.n === 2 && r.during.tracked === 1 && !r.after.mine && r.after.own && r.after.tracked === 0, show(r));
    },
  },
  // ---- T5: objects added in play ----
  {
    name: 'play object removed on load: a root object the game added in play leaves the scene on every state replacement; a boot one stays; one the game removed leaves no entry',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-obj');
        const boot = new THREE.Object3D(); E.scene.add(boot);
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const run = async door => {
          const o = new THREE.Object3D(), gone = new THREE.Object3D();
          E.scene.add(o, gone);
          await new Promise(r => queueMicrotask(r));
          E.scene.remove(gone);
          const during = { tracked: E.session.describe().tracked, in: o.parent === E.scene };
          await door();
          return { during, in: o.parent === E.scene, boot: boot.parent === E.scene, tracked: E.session.describe().tracked, known: E._things.byObj.has(o) };
        };
        out.quick = await run(() => E.saves.load('a'));
        out.session = await run(() => E.session.load('a'));
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      for (const k of ['quick', 'session']) check(`${k}: the play object left the scene and the registry, the boot object stayed`, r[k].during.in && r[k].during.tracked >= 1 && !r[k].in && !r[k].known && r[k].boot && r[k].tracked === 0, show(r));
    },
  },
  {
    name: 'setup object rebuilt once: an object a session:start listener adds is added again at every playthrough, and the old one is gone (no stacked copies), on every door',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-setupobj');
        const made = [];
        E.events.on('session:start', () => { const o = new THREE.Object3D(); o.name = 'sc-flag'; made.push(o); E.scene.add(o); });
        await E.start();
        E.dev.step(0.1, { render: false });
        const count = () => E.scene.children.filter(c => c.name === 'sc-flag').length;
        await E.saves.save('a');
        out.start = count();
        await E.saves.load('a'); out.quick = count();
        await E.session.load('a'); out.session = count();
        await E.session.newGame(); out.newGame = count();
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('one copy after each door (the first playthrough had none: the listener ran only for the new ones)', r.quick === 1 && r.session === 1 && r.newGame === 1, show(r));
    },
  },
  // ---- stream sources ----
  {
    name: 'simulate source gone after load: a stream source with simulate that the game adds in play ends with the playthrough; a plain source and one added in boot stay',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        const E = mk(createEngine, 'sc-src');
        const boot = E.stream.addSource([5, 0, 5], { simulate: true, physics: false });
        await E.start();
        E.dev.step(0.1, { render: false });
        await E.saves.save('a');
        const base = E.stream.addSource([100, 0, 0], { simulate: true, physics: false }), view = E.stream.addSource([200, 0, 0], { physics: false });
        out.during = { tracked: E.session.describe().tracked };
        await E.saves.load('a');
        out.after = { base: E.stream._sources.has(base), view: E.stream._sources.has(view), boot: E.stream._sources.has(boot), tracked: E.session.describe().tracked };
        E.dispose(); [console.error, console.warn] = quiet;
        return out;
      });
      check('only the play simulate source was in the scope and is gone', r.during.tracked === 1 && !r.after.base && r.after.view && r.after.boot && r.after.tracked === 0, show(r));
    },
  },
];
