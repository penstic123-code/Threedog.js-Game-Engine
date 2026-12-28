// A1 scoped capability context & zero-residue module lifecycle regression suite.
// Covers: ctx.{input,cameras,assets,events,ui} scoped tracking, F-016 (settings),
// F-017 (photo camera + sessionEnd), F-018 (builtInSounds cleanup),
// F-019 (ui.Parts runtime set/open guard), F-001 (rigid _removeVehicle opsGuard), F-021 (browserHost.memoryGB).
const THREADS = '/tests/threads/';
const VEHICLE = '/tests/vehicle/index.html';

export const specs = [
  {
    name: 'A1: scoped ctx capabilities clean up in reverse order and reject closed installs',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads;
        const { shotRig } = all;
        const E = mk(createEngine, 'a1-ctx-scope');
        E.input.touch = true;
        const order = [];
        let savedCtx = null;
        let eventHits = 0;

        E.use({
          name: 'a1Probe',
          install(e, ctx) {
            savedCtx = ctx;
            ctx.track({ remove: () => order.push('first') });
            ctx.input.define('a1Act', { label: 'a1.act', optional: true });
            ctx.input.bind('a1Act', ['KeyY'], { layer: 'settings' });
            ctx.input.addTouchButton('a1Act', 'a1.act');
            ctx.cameras.add(shotRig({ position: [0, 1, 2], lookAt: [0, 0, 0] }), { priority: 40, name: 'a1CamAdd' });
            ctx.cameras.addOwn(shotRig({ position: [1, 2, 3], lookAt: [0, 0, 0] }), { priority: 50, name: 'a1Cam' });
            ctx.assets.builtInSounds({ a1Beep: () => 0.1 });
            ctx.events.on('a1:ping', () => { eventHits++; });
            ctx.ui.addTitleItem('a1Title', { label: 'A1', run() {} });
            ctx.track({ remove: () => order.push('last') });
          },
        });

        await E.start();
        E.events.emit('a1:ping');
        const before = {
          rebound: E.input.rebound().a1Act ?? null,
          touch: E.input._touch.some(t => t.action === 'a1Act'),
          cam: E.cameras.list().some(c => c.name === 'a1Cam') && E.cameras.list().some(c => c.name === 'a1CamAdd'),
          sound: E.assets.entries.has('a1Beep'),
          title: E.ui.titleItems.has('a1Title'),
          eventHits,
        };

        E.unuse('a1Probe');
        E.events.emit('a1:ping');
        const afterUnuse = {
          order: [...order],
          rebound: Object.keys(E.input.rebound()),
          touch: E.input._touch.some(t => t.action === 'a1Act'),
          cam: E.cameras.list().some(c => c.name === 'a1Cam' || c.name === 'a1CamAdd'),
          sound: E.assets.entries.has('a1Beep'),
          title: E.ui.titleItems.has('a1Title'),
          eventHits,
          tracked: E._modTracked.has('a1Probe'),
        };

        // Closed install: calling every scoped ctx helper must register nothing
        const origWarn = console.warn;
        console.warn = () => {};
        try {
          savedCtx.input.bind('a1Act', ['KeyZ'], { layer: 'settings' });
          savedCtx.input.addTouchButton('a1Act', 'a1.act');
          savedCtx.cameras.addOwn(shotRig({ position: [0, 1, 2], lookAt: [0, 0, 0] }), { priority: 60, name: 'a1Stale' });
          savedCtx.assets.builtInSounds({ a1StaleBeep: () => 0.1 });
          savedCtx.events.on('a1:ping', () => { eventHits += 100; });
          savedCtx.ui.addTitleItem('a1StaleTitle', { label: 'Stale', run() {} });
        } finally {
          console.warn = origWarn;
        }
        E.events.emit('a1:ping');
        const afterClosed = {
          rebound: Object.keys(E.input.rebound()),
          touch: E.input._touch.some(t => t.action === 'a1Act'),
          cam: E.cameras.list().some(c => c.name === 'a1Stale'),
          sound: E.assets.entries.has('a1StaleBeep'),
          title: E.ui.titleItems.has('a1StaleTitle'),
          eventHits,
        };

        E.dispose();
        return { before, afterUnuse, afterClosed };
      });

      check('all scoped ctx capabilities registered while module is active',
        JSON.stringify(r.before.rebound) === '["KeyY"]' && r.before.touch && r.before.cam && r.before.sound && r.before.title && r.before.eventHits === 1,
        JSON.stringify(r.before));
      check('unuse cleans up all scoped capabilities in reverse order with zero tracked residue',
        r.afterUnuse.order.join(',') === 'last,first' && r.afterUnuse.rebound.length === 0 && !r.afterUnuse.touch && !r.afterUnuse.cam && !r.afterUnuse.sound && !r.afterUnuse.title && r.afterUnuse.eventHits === 1 && !r.afterUnuse.tracked,
        JSON.stringify(r.afterUnuse));
      check('closed install ctx helpers register nothing',
        r.afterClosed.rebound.length === 0 && !r.afterClosed.touch && !r.afterClosed.cam && !r.afterClosed.sound && !r.afterClosed.title && r.afterClosed.eventHits === 1,
        JSON.stringify(r.afterClosed));
    },
  },
  {
    name: 'A1 (F-016): settings unuse clears settings-layer bindings and restores locale without clobbering storage',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all } = threedogThreads;
        const { settings } = all;
        const key = 'a1-settings-lifecycle-test';
        localStorage.removeItem(key);
        localStorage.setItem(key, JSON.stringify({
          v: 2,
          values: {},
          bindings: { jump: ['KeyJ'] },
          locale: 'zh-CN',
        }));

        const E = mk(createEngine, 'a1-f016', { locale: 'en', bindings: { jump: ['Space'] } });
        const origLocale = E.i18n.locale;
        E.use(settings({ storageKey: key }));
        await E.start();

        const installed = {
          rebound: E.input.rebound(),
          keys: [...E.input.keysOf('jump')],
          locale: E.i18n.locale,
          tracked0: E._modTracked.get('settings')?.size ?? 0,
        };

        // Rebind same action repeatedly: handles must replace, not pile up
        E.settings._rebind('jump', 'KeyK');
        const tracked1 = E._modTracked.get('settings')?.size ?? 0;
        E.settings._rebind('jump', 'KeyL');
        const tracked2 = E._modTracked.get('settings')?.size ?? 0;
        const afterRebind = {
          rebound: E.input.rebound(),
          keys: [...E.input.keysOf('jump')],
          tracked1,
          tracked2,
        };

        // Unload settings: bindings & locale restored, localStorage intact
        E.unuse('settings');
        const storedAfterUnuse = JSON.parse(localStorage.getItem(key) || '{}');
        const afterUnuse = {
          rebound: E.input.rebound(),
          keys: [...E.input.keysOf('jump')],
          locale: E.i18n.locale,
          storedLocale: storedAfterUnuse.locale,
          storedJump: storedAfterUnuse.bindings?.jump ?? null,
        };

        // Reinstall settings: player bindings & locale restore from storage
        E.use(settings({ storageKey: key }));
        const afterReinstall = {
          rebound: E.input.rebound(),
          keys: [...E.input.keysOf('jump')],
          locale: E.i18n.locale,
        };

        // External locale change before unuse must NOT be overwritten back to prevLocale
        E.i18n.set({ fr: { 'common.close': 'Fermer' } });
        E.i18n.setLocale('fr');
        E.unuse('settings');
        const localeExternal = E.i18n.locale;

        localStorage.removeItem(key);
        E.dispose();
        return { origLocale, installed, afterRebind, afterUnuse, afterReinstall, localeExternal };
      });

      check('stored bindings and locale applied on settings install',
        r.origLocale === 'en' && JSON.stringify(r.installed.rebound.jump) === '["KeyJ"]' && r.installed.locale === 'zh-CN',
        JSON.stringify(r.installed));
      check('repeated _rebind updates binding without handle pile-up',
        JSON.stringify(r.afterRebind.rebound.jump) === '["KeyL"]' && r.afterRebind.tracked2 === r.afterRebind.tracked1,
        JSON.stringify(r.afterRebind));
      check('unuse clears settings-layer bindings, restores pre-install locale, and preserves localStorage',
        Object.keys(r.afterUnuse.rebound).length === 0 && JSON.stringify(r.afterUnuse.keys) === '["Space"]' && r.afterUnuse.locale === 'en' && r.afterUnuse.storedLocale === 'zh-CN' && JSON.stringify(r.afterUnuse.storedJump) === '["KeyL"]',
        JSON.stringify(r.afterUnuse));
      check('reinstalling settings restores saved bindings and locale',
        JSON.stringify(r.afterReinstall.rebound.jump) === '["KeyL"]' && r.afterReinstall.locale === 'zh-CN',
        JSON.stringify(r.afterReinstall));
      check('external locale change before unuse is preserved on unload',
        r.localeExternal === 'fr',
        JSON.stringify(r.localeExternal));
    },
  },
  {
    name: 'A1 (F-017 & F-018): photo addCamera releases on sessionEnd/unuse and builtInSounds respect game overrides',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, world, characters, all } = threedogThreads;
        const { photo, ambience, shotRig } = all;

        const E = mk(createEngine, 'a1-f017-f018');
        E.cameras.add(shotRig({ position: [0, 3, 8], lookAt: [0, 0, 0] }), { priority: 0, name: 'gameCam' });
        E.use(world(), characters({ npcs: false }), photo(), ambience());
        await E.start();
        E.dev.step(0.1, { render: false });

        // Photo camera replace & sessionEnd (newGame + quit)
        E.photo.addCamera({ position: [2, 3, 4], lookAt: [0, 0, 0] });
        E.photo.addCamera({ position: [5, 6, 7], lookAt: [0, 0, 0] });
        const photoActive = {
          live: E.cameras.live()?.name,
          photoCount: E.cameras.list().filter(c => c.name === 'photo').length,
        };
        await E.session.newGame();
        const afterNewGame = {
          live: E.cameras.live()?.name,
          photoCount: E.cameras.list().filter(c => c.name === 'photo').length,
        };
        E.photo.addCamera({ position: [3, 3, 3], lookAt: [0, 0, 0] });
        await E.session.quit();
        const afterQuit = {
          live: E.cameras.live()?.name,
          photoCount: E.cameras.list().filter(c => c.name === 'photo').length,
        };

        // Photo unuse cleans up camera & shutter built-in sound
        const stalePhoto = E.photo;
        E.photo.addCamera({ position: [4, 4, 4], lookAt: [0, 0, 0] });
        const hasShutterBefore = E.assets.entries.has('shutter');
        E.unuse('photo');
        // Calling addCamera on a stale unloaded Photo returns distinct no-op handles without registering or mutating a shared spent object
        const origWarn = console.warn;
        console.warn = () => {};
        let staleH1, staleH2;
        try {
          staleH1 = stalePhoto.addCamera({ position: [9, 9, 9], lookAt: [0, 0, 0] });
          staleH2 = stalePhoto.addCamera({ position: [8, 8, 8], lookAt: [0, 0, 0] });
        } finally {
          console.warn = origWarn;
        }
        const stalePhotoClean = staleH1 !== staleH2 && staleH1?.active === false && staleH2?.active === false && stalePhoto._cam === null;
        const afterPhotoUnuse = {
          live: E.cameras.live()?.name,
          photoCount: E.cameras.list().filter(c => c.name === 'photo').length,
          hasShutter: E.assets.entries.has('shutter'),
          stalePhotoClean,
        };
        // Reinstall photo restores shutter
        E.use(photo());
        const afterPhotoReinstall = E.assets.entries.has('shutter');

        // Game manifest overriding shutter AFTER install must survive unuse('photo')
        const customAfter = () => 0.2;
        E.assets.manifest({ name: 'game-override', sounds: { shutter: customAfter } });
        E.unuse('photo');
        const shutterAfterOverride = E.assets.entries.get('shutter')?.opts?.build === customAfter;

        // Ambience & characters builtInSounds cleanup + reinstall
        const ambNames = ['wind', 'rain', 'water', 'birds', 'crickets'];
        const ambBefore = ambNames.every(n => E.assets.entries.has(n));
        E.unuse('ambience');
        const ambAfterUnuse = ambNames.some(n => E.assets.entries.has(n));
        E.use(ambience());
        const ambAfterReinstall = ambNames.every(n => E.assets.entries.has(n));

        const charBefore = E.assets.entries.has('footstep');
        E.unuse('characters');
        const charAfterUnuse = E.assets.entries.has('footstep');
        E.use(characters({ npcs: false }));
        const charAfterReinstall = E.assets.entries.has('footstep');

        E.dispose();

        // Game manifest registering shutter BEFORE photo() install must survive unuse('photo')
        const E2 = mk(createEngine, 'a1-f018-pre');
        const customBefore = () => 0.3;
        E2.assets.manifest({ name: 'game-pre', sounds: { shutter: customBefore } });
        E2.use(photo());
        await E2.start();
        E2.unuse('photo');
        const shutterPreOverride = E2.assets.entries.get('shutter')?.opts?.build === customBefore;
        E2.dispose();

        return {
          photoActive, afterNewGame, afterQuit, hasShutterBefore, afterPhotoUnuse, afterPhotoReinstall,
          shutterAfterOverride, shutterPreOverride,
          ambBefore, ambAfterUnuse, ambAfterReinstall,
          charBefore, charAfterUnuse, charAfterReinstall,
        };
      });

      check('photo.addCamera replaces prior camera and takes PRIORITY.photo',
        r.photoActive.live === 'photo' && r.photoActive.photoCount === 1, JSON.stringify(r.photoActive));
      check('session.newGame and session.quit release photo camera and restore gameCam',
        r.afterNewGame.live === 'gameCam' && r.afterNewGame.photoCount === 0 && r.afterQuit.live === 'gameCam' && r.afterQuit.photoCount === 0,
        JSON.stringify({ afterNewGame: r.afterNewGame, afterQuit: r.afterQuit }));
      check('unuse(photo) removes camera and built-in shutter, stale addCamera is a fresh no-op, reinstall restores it',
        r.hasShutterBefore && r.afterPhotoUnuse.live === 'gameCam' && r.afterPhotoUnuse.photoCount === 0 && !r.afterPhotoUnuse.hasShutter && r.afterPhotoUnuse.stalePhotoClean && r.afterPhotoReinstall,
        JSON.stringify(r));
      check('game-registered shutter sound survives unuse(photo) whether registered before or after install',
        r.shutterPreOverride && r.shutterAfterOverride,
        JSON.stringify({ pre: r.shutterPreOverride, post: r.shutterAfterOverride }));
      check('ambience and characters builtInSounds clean up on unuse and restore on reinstall',
        r.ambBefore && !r.ambAfterUnuse && r.ambAfterReinstall && r.charBefore && !r.charAfterUnuse && r.charAfterReinstall,
        JSON.stringify(r));
    },
  },
  {
    name: 'A1 (F-019): ui.Parts runtime set(name, false) closes modal, clears live, and open() returns false without TypeError',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads;
        const E = mk(createEngine, 'a1-f019');
        let created = 0, hidden = 0, disposed = 0;
        E.ui.define('a1Modal', () => {
          created++;
          return {
            show() {},
            hide() { hidden++; },
            dispose() { disposed++; },
          };
        }, { modal: { data: (_e, opts) => ({ opts }) } });
        await E.start();

        const opened1 = E.ui.open('a1Modal');
        const liveBefore = E.ui.live.has('a1Modal');
        const isOpenBefore = E.ui.isOpen('a1Modal');

        // Disable at runtime while open
        E.ui.set('a1Modal', false);
        const afterDisable = {
          isOpen: E.ui.isOpen('a1Modal'),
          live: E.ui.live.has('a1Modal'),
          hidden,
          disposed,
        };

        // Re-opening while disabled must return false with zero TypeError
        let reopenErr = null, openedOff = null;
        try { openedOff = E.ui.open('a1Modal'); } catch (err) { reopenErr = String(err); }

        // Re-enabling at runtime must construct fresh part and open cleanly
        E.ui.set('a1Modal', true);
        const openedAgain = E.ui.open('a1Modal');
        const isOpenAgain = E.ui.isOpen('a1Modal');
        E.ui.close('a1Modal');

        // Also test closing first, then disabling at runtime, then attempting open()
        E.ui.set('a1Modal', false);
        let closedOffErr = null, openedAfterCloseOff = null;
        try { openedAfterCloseOff = E.ui.open('a1Modal'); } catch (err) { closedOffErr = String(err); }
        E.dispose();

        return { opened1, liveBefore, isOpenBefore, afterDisable, openedOff, reopenErr, openedAgain, isOpenAgain, created, openedAfterCloseOff, closedOffErr };
      });

      check('modal opens and caches in live',
        r.opened1 === true && r.liveBefore === true && r.isOpenBefore === true, JSON.stringify(r));
      check('runtime ui.set(name, false) closes open modal, disposes part, and clears live cache',
        r.afterDisable.isOpen === false && r.afterDisable.live === false && r.afterDisable.hidden === 1 && r.afterDisable.disposed === 1,
        JSON.stringify(r.afterDisable));
      check('ui.open(name) while disabled returns false without throwing (both after open and after close)',
        r.openedOff === false && r.reopenErr === null && r.openedAfterCloseOff === false && r.closedOffErr === null, JSON.stringify(r));
      check('runtime ui.set(name, true) allows reopening cleanly',
        r.openedAgain === true && r.isOpenAgain === true && r.created === 2, JSON.stringify(r));
    },
  },
  {
    name: 'A1 (F-001): rigid _removeVehicle and unuse(rigid) with seated driver emit zero ops-guard warnings',
    url: VEHICLE,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const p = engine.players.local.character, car = window.car;
        engine.dev.step(0.5, { render: false });
        engine.ops.allow(() => p.placeAt({ x: car.object.position.x + 2.5, z: car.object.position.z }));
        engine.dev.step(0.1, { render: false });

        // Seat driver inside the vehicle
        engine.ops.allow(() => p.enter(car));
        engine.dev.step(0.1, { render: false });
        const seated = p.vehicle === car && car.driver === p;

        // Capture ops-guard warnings during car.remove() outside fixed step / op
        const warns = [];
        const origWarn = console.warn;
        console.warn = (...a) => { warns.push(a.join(' ')); origWarn.apply(console, a); };
        try {
          car.remove();
        } finally {
          console.warn = origWarn;
        }
        const afterRemove = {
          exited: p.vehicle === null,
          opsGuardWarns: warns.filter(w => /ops-guard|world\.move/.test(w)),
        };

        // Also verify unuse('rigid') with a driver seated in a newly spawned car
        const mesh = new THREE.Group();
        const body = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.6, 3.6), new THREE.MeshLambertMaterial({ color: 0x666666 }));
        body.position.y = 0.3;
        mesh.add(body);
        const wheels = [[-0.85, 1.2, true, false], [0.85, 1.2, true, false], [-0.85, -1.2, false, true], [0.85, -1.2, false, true]].map(([x, z, steer, drive]) => {
          const w = new THREE.Mesh(new THREE.CylinderGeometry(0.35, 0.35, 0.25, 10).rotateZ(Math.PI / 2), new THREE.MeshLambertMaterial({ color: 0x333333 }));
          w.position.set(x, 0, z); mesh.add(w);
          return { position: [x, 0, z], radius: 0.35, steer, drive, object: w };
        });
        mesh.position.set(5, 1.5, 5);
        const car2 = engine.rigid.addWheeled(mesh, { wheels, mass: 600, engineForce: 1200 });
        engine.dev.step(0.2, { render: false });
        engine.ops.allow(() => p.enter(car2));
        engine.dev.step(0.1, { render: false });
        const seated2 = p.vehicle === car2;

        const warns2 = [];
        console.warn = (...a) => { warns2.push(a.join(' ')); origWarn.apply(console, a); };
        try {
          engine.unuse('rigid');
        } finally {
          console.warn = origWarn;
        }
        const afterUnuse = {
          exited: p.vehicle === null,
          hasRigid: engine.has('rigid'),
          opsGuardWarns: warns2.filter(w => /ops-guard|world\.move/.test(w)),
        };

        return { seated, afterRemove, seated2, afterUnuse };
      });

      check('driver seated and car.remove() exits cleanly with zero ops-guard world.move warnings',
        r.seated && r.afterRemove.exited && r.afterRemove.opsGuardWarns.length === 0, JSON.stringify(r.afterRemove));
      check('unuse(rigid) with seated driver exits cleanly with zero ops-guard world.move warnings',
        r.seated2 && r.afterUnuse.exited && !r.afterUnuse.hasRigid && r.afterUnuse.opsGuardWarns.length === 0, JSON.stringify(r.afterUnuse));
    },
  },
  {
    name: 'A1 (F-021): browserHost.memoryGB clamps values above 8 and defaults to 4 when missing',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(() => {
        const desc = Object.getOwnPropertyDescriptor(navigator, 'deviceMemory')
          ?? Object.getOwnPropertyDescriptor(Object.getPrototypeOf(navigator), 'deviceMemory');
        const hasOwn = Object.hasOwn(navigator, 'deviceMemory');
        const setMem = val => Object.defineProperty(navigator, 'deviceMemory', { value: val, configurable: true });
        try {
          setMem(32);
          const high = engine.host.memoryGB();
          setMem(undefined);
          const missing = engine.host.memoryGB();
          setMem(2);
          const low = engine.host.memoryGB();
          return { high, missing, low };
        } finally {
          if (hasOwn && desc) Object.defineProperty(navigator, 'deviceMemory', desc);
          else delete navigator.deviceMemory;
        }
      });

      check('browserHost.memoryGB() clamps 32 -> 8, defaults undefined -> 4, preserves 2 -> 2',
        r.high === 8 && r.missing === 4 && r.low === 2, JSON.stringify(r));
    },
  },
];
