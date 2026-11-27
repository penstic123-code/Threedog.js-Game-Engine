// Guard specs for net host authority / DoS hardening, client disconnect cleanup, camera override switches, and peripheral module fixes.

export const specs = [
  {
    name: '[guard] net: host coalesces multi-position packets, rate-limits resync flood, syncs avatarFields via world.set, clears client pending on close, cleans guest records on unload',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { fakeNetwork, makeCoop } = threedogCoop;
        const wire = fakeNetwork({ manual: true, latency: 0 });
        const H = await makeCoop('host', wire.host());
        const ta = wire.connect();
        const A = await makeCoop('client', ta);
        const step = (n = 1) => {
          for (let i = 0; i < n; i++) {
            wire.advance(1000 / 60);
            H.step(1 / 60 + 1e-6, { render: false });
            A.step(1 / 60 + 1e-6, { render: false });
          }
        };
        step(10);

        const changes = [];
        H.events.on('world:change', ev => { if (ev.id === 'guest-1') changes.push([...ev.keys]); });

        // Anchor posTick on one clean step, then burst 20 position packets in a single tick
        A.net._side.send({ t: 'p', p: [0.1, 0, 0], f: { facing: 1.25 } });
        step(1);
        const xAfterAnchor = H.world.get('guest-1').position.x;
        const facingAfterFirst = H.world.get('guest-1').facing;
        const changeCountAfterFirst = changes.length;
        for (let i = 0; i < 20; i++) {
          A.net._side.send({ t: 'p', p: [xAfterAnchor + 100, 0, 0], f: { facing: 1.25 } });
        }
        step(1);
        const xAfterBurst = H.world.get('guest-1').position.x;
        const burstDelta = xAfterBurst - xAfterAnchor;
        const changeCountAfterSameFacing = changes.length;

        // Resync flood: 10 resync packets within cooldown should produce at most 1 snapshot until cooldown elapses
        const snaps0 = H.net.stats.snapshots;
        for (let i = 0; i < 10; i++) A.net._side.send({ t: 'resync' });
        step(5);
        const snapsAfterBurst = H.net.stats.snapshots - snaps0;
        for (let i = 0; i < 10; i++) A.net._side.send({ t: 'resync' });
        step(10);
        const snapsDuringCooldown = H.net.stats.snapshots - snaps0;
        step(25);
        const snapsAfterCooldown = H.net.stats.snapshots - snaps0;

        // Client disconnect while an op is pending: clears pending and emits offline net:result
        wire.latency = 100;
        const droppedResults = [];
        A.events.on('net:result', x => droppedResults.push(x));
        const sent = A.ops.run('shop.buy', { item: 'apple' });
        const pendingBeforeDrop = A.net.pending.size;
        ta.drop();
        const pendingAfterDrop = A.net.pending.size;

        // Host unload of net removes connected guest-* records
        wire.latency = 0;
        const tb = wire.connect();
        const B = await makeCoop('client', tb);
        for (let i = 0; i < 10; i++) {
          wire.advance(1000 / 60);
          H.step(1 / 60, { render: false });
          B.step(1 / 60, { render: false });
        }
        const hadGuestB = !!H.world.get(B.net.actor);
        const guestActor = B.net.actor;
        H.unuse('net');
        const guestAfterUnload = !!H.world.get(guestActor);

        H.dispose(); A.dispose(); B.dispose();
        return {
          burstDelta,
          firstFacingChanged: changeCountAfterFirst === 1 && changes[0].includes('facing') && facingAfterFirst === 1.25,
          sameFacingSilent: changeCountAfterSameFacing === changeCountAfterFirst,
          snapsAfterBurst,
          snapsDuringCooldown,
          snapsAfterCooldown,
          sentPending: !!sent.pending,
          pendingBeforeDrop,
          pendingAfterDrop,
          droppedOffline: droppedResults.some(x => x.seq === sent.seq && x.ok === false && x.code === 'offline'),
          hadGuestB,
          guestAfterUnload,
        };
      });
      check('multi-packet position burst in one tick is clamped to a single tick budget', r.burstDelta > 0 && r.burstDelta <= 15 / 60 + 0.5 + 1e-6, JSON.stringify(r));
      check('avatarFields changes emit world:change once and skip unchanged repeats', r.firstFacingChanged && r.sameFacingSilent, JSON.stringify(r));
      check('resync flood is coalesced and rate-limited by cooldown', r.snapsAfterBurst === 1 && r.snapsDuringCooldown === 1 && r.snapsAfterCooldown === 2, JSON.stringify(r));
      check('client close clears pending ops and emits offline result', r.sentPending && r.pendingBeforeDrop === 1 && r.pendingAfterDrop === 0 && r.droppedOffline, JSON.stringify(r));
      check('unloading host net removes connected guest records', r.hadGuestB && !r.guestAfterUnload, JSON.stringify(r));
    },
  },
  {
    name: '[guard] peripheral fixes: weather null snow/cover error code, Settings custom preset union, lightPool dispose cleanup, setCamera during override',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const errCode = async fn => {
          try { await fn(); return null; } catch (err) { return err?.code ?? String(err); }
        };

        // 1. weather({ snow: null }) and weather({ snow: { cover: null } }) throw weather-option
        const snowNullCode = await errCode(async () => {
          const E = mk(T.createEngine, 'wx-null-snow');
          try { E.use(T.weather({ snow: null })); await E.start(); } finally { E.dispose(); }
        });
        const coverNullCode = await errCode(async () => {
          const E = mk(T.createEngine, 'wx-null-cover');
          try { E.use(T.weather({ snow: { cover: null } })); await E.start(); } finally { E.dispose(); }
        });

        // 2. Settings custom preset union (set quality matching + reset('quality'))
        const S = mk(T.createEngine, 'set-custom-preset');
        S.use(T.settings({ presets: { ultra: { shadows: false, antialias: true, customFlag: true } } }));
        let appliedFlag = null;
        S.settings.define('customFlag', false, v => { appliedFlag = v; });
        await S.start();
        S.settings.preset('ultra');
        const qAfterPreset = S.settings.get('quality');
        const flagAfterPreset = S.settings.get('customFlag');
        S.settings.set('customFlag', false);
        const qAfterToggle = S.settings.get('quality');
        S.settings.preset('ultra');
        S.settings.reset('quality');
        const flagAfterReset = S.settings.get('customFlag');
        S.dispose();

        // 3. lightPool dispose clears slot references and collections
        const L = mk(T.createEngine, 'lp-dispose');
        L.use(T.lightPool({ point: 1 }));
        const pool = L.lightPool;
        const h = pool.add([0, 2, 0], { intensity: 5, distance: 15 });
        await L.start();
        L.step(0.5);
        const litBefore = !!h.light && pool.lights.length === 1 && pool.stats.sources === 1;
        L.unuse('lightPool');
        const cleanAfter = h.light === null && h.weight === 0 && pool.lights.length === 0 && pool.stats.sources === 0;
        L.dispose();

        // 4. setCamera during cameraOverride leaves held camera untouched, applies projection/fov on release
        const C = mk(T.createEngine, 'cam-override-switch');
        C.use(T.followCamera());
        await C.start();
        C.step(0.05);
        const hold = C.takeCamera('cutscene');
        C.step(0.05);
        const camBefore = C.camera;
        const fovBefore = C.camera.fov;
        C.setCamera('follow', { projection: 'orthographic', size: 12 });
        C.step(0.05);
        const untouchedDuringHold = C.camera === camBefore && !C.camera.isOrthographicCamera && C.camera.fov === fovBefore;
        hold.remove();
        C.step(0.05);
        const landedOrtho = !!C.camera.isOrthographicCamera && Math.abs((C.camera.top - C.camera.bottom) - 12) < 1e-4;
        C.dispose();

        return {
          snowNullCode,
          coverNullCode,
          qAfterPreset,
          flagAfterPreset,
          qAfterToggle,
          flagAfterReset,
          appliedFlag,
          litBefore,
          cleanAfter,
          untouchedDuringHold,
          landedOrtho,
        };
      });
      check('weather({ snow: null }) and weather({ snow: { cover: null } }) throw weather-option', r.snowNullCode === 'weather-option' && r.coverNullCode === 'weather-option', JSON.stringify(r));
      check('Settings custom preset keys update quality on set() and reset on reset("quality")', r.qAfterPreset === 'ultra' && r.flagAfterPreset === true && r.qAfterToggle === 'custom' && r.flagAfterReset === false && r.appliedFlag === false, JSON.stringify(r));
      check('lightPool dispose clears src.slot, pool.sources, pool.groups, and api.lights', r.litBefore && r.cleanAfter, JSON.stringify(r));
      check('setCamera during cameraOverride leaves held camera intact and applies projection on release', r.untouchedDuringHold && r.landedOrtho, JSON.stringify(r));
    },
  },
];
