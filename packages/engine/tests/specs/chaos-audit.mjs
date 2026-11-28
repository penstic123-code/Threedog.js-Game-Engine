// [guard] Destructive chaos audit tests reproducing real defects across core, assets/audio/input/scene/stream, render/ui/post-effects, and modules.
const PAGE = '/tests/threads/';
const J = JSON.stringify;

export const specs = [
  {
    name: '[guard] chaos audit A: state replace preemption, session.load order, hostile timers, events dispose, jobs rollback, stacks clock',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine } = threedogThreads, out = {};
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};
        const save = parts => ({ format: 1, savedAt: 0, versions: {}, parts });

        // 1. Preempting a paused saves.apply with a failing session.load must not drop afterLoad or save:loaded
        const A = mk(createEngine, 'ch-preempt');
        let afterA = 0, loadedA = 0, replacedA = 0, vA = 0;
        A.use({
          name: 'preM', type: 'rules',
          afterLoad() { afterA++; },
          install(e, ctx) { ctx.saves.define('preP', { save: () => ({ v: vA }), load: d => { vA = d.v; } }); },
        });
        await A.start();
        A.events.on('save:loaded', () => loadedA++);
        A.events.on('state:replaced', () => replacedA++);
        const p1 = A.saves.apply(save({ preP: { v: 42 } }));
        const p2 = A.session.load('nonexistent-slot');
        await Promise.all([p1, p2]);
        out.preempt = { vA, afterA, loadedA, replacedA };
        A.dispose();

        // 2. session.load must tear down old session handles and bump session.id before emitting save:loaded
        const B = mk(createEngine, 'ch-sess');
        await B.start();
        await B.saves.save('ch-s1');
        let oldHeard = 0, idAtLoaded = -1, playingAtLoaded = null;
        const idBefore = B.session.id;
        B.session.track(B.events.on('save:loaded', () => { oldHeard++; }));
        B.events.on('save:loaded', () => { idAtLoaded = B.session.id; playingAtLoaded = B.session.playing; });
        await B.session.load('ch-s1');
        await B.saves.remove('ch-s1');
        out.sessionLoad = { oldHeard, idBumped: idAtLoaded === idBefore + 1, playingAtLoaded };
        B.dispose();

        // 3. Hostile timer every / due values in saves and Clock.every options validation
        const C = mk(createEngine, 'ch-time');
        await C.start();
        let badEveryCode = null, badOptCode = null;
        try { C.clock.every(1e-12, () => {}); } catch (e) { badEveryCode = e.code ?? e.message; }
        try { C.clock.every(1, () => {}, { bogusOpt: true }); } catch (e) { badOptCode = e.code ?? e.message; }
        let hostileFires = 0;
        C.events.on('ch:hostile', () => hostileFires++);
        const baseC = C.saves.collect();
        baseC.parts.time.timers = [
          { channel: 'calendar', due: 0, event: 'ch:hostile', every: 1e-12 },
          { channel: 'calendar', due: -1e6, event: 'ch:hostile', every: 1 },
        ];
        await C.saves.apply(baseC);
        const keptTimers = C.time.size;
        C.step(0.1, { describe: false, render: false });
        out.hostileTime = { badEveryCode, badOptCode, keptTimers, hostileFires };
        C.dispose();

        // 4. Events.dispose() inside listener stops remaining listeners; double handle.remove() does not remove newer listener
        const D = mk(createEngine, 'ch-ev');
        await D.start();
        let secondRan = false, sharedCalls = 0;
        const sharedFn = () => sharedCalls++;
        const h1 = D.events.on('ch:dup', sharedFn);
        h1.remove();
        const h2 = D.events.on('ch:dup', sharedFn);
        h1.remove();
        D.events.emit('ch:dup');
        h2.remove();
        D.events.on('ch:kill', () => D.dispose());
        D.events.on('ch:kill', () => { secondRan = true; });
        D.events.emit('ch:kill');
        out.events = { secondRan, sharedCalls };

        // 5. In-flight Jobs.add survives a failing async saves.apply rollback
        const E = mk(createEngine, 'ch-job');
        let releaseFail, jobApplied = false;
        E.saves.define('chSlow', { save: () => ({ ok: 1 }), load: d => d.fail ? new Promise((_, rej) => { releaseFail = () => rej(new Error('slow fail')); }) : undefined });
        await E.start();
        const jobP = E.jobs.add(function* () { yield; return 77; }, { apply: v => { jobApplied = v === 77; } });
        const badE = E.saves.collect();
        badE.parts.chSlow = { fail: true };
        const loadP = E.saves.apply(badE);
        E.jobs.run();
        releaseFail();
        await loadP;
        E.error = null; E.stacks.get('freeze').release('error');
        for (let i = 0; i < 60; i++) { E.jobs.run(); E.step(1 / 60, { describe: false, render: false }); }
        await jobP;
        out.jobRollback = { jobApplied };
        E.dispose();

        // 6. Saved timed mod with unknown clock refuses cleanly without wiping live mods
        const F = mk(createEngine, 'ch-stack');
        await F.start();
        F.mod('time.world', { owner: 'live', mul: 0.5 });
        const badF = F.saves.collect();
        badF.parts.stacks = { 'time.world': [{ owner: 'bad', op: 'mul', value: 0.25, clock: 'noSuchClock', left: 5 }] };
        const stackOk = await F.saves.apply(badF);
        out.stackClock = { stackOk, keptLive: F.time.scale('world') === 0.5, noErr: F.error === null };
        F.dispose();

        [console.error, console.warn] = quiet;
        return out;
      });
      check('preempted paused apply still runs afterLoad and emits save:loaded', r.preempt.vA === 42 && r.preempt.afterA === 1 && r.preempt.loadedA === 1 && r.preempt.replacedA === 1, J(r.preempt));
      check('session.load removes old tracked listeners and bumps session.id before save:loaded', r.sessionLoad.oldHeard === 0 && r.sessionLoad.idBumped, J(r.sessionLoad));
      check('hostile timers are rejected/bounded and Clock.every validates options', r.hostileTime.badEveryCode !== null && r.hostileTime.badOptCode !== null && r.hostileTime.hostileFires <= 2, J(r.hostileTime));
      check('Events.dispose stops remaining listeners and handle.remove is idempotent', r.events.secondRan === false && r.events.sharedCalls === 1, J(r.events));
      check('in-flight job survives failing async load rollback', r.jobRollback.jobApplied === true, J(r.jobRollback));
      check('unknown clock in saved stacks is refused cleanly without wiping live entries', r.stackClock.stackOk === false && r.stackClock.keptLive && r.stackClock.noErr, J(r.stackClock));
    },
  },
  {
    name: '[guard] chaos audit B: audio spatial forget & dispose, animator re-entrancy & 0-dur clip, input blur drag reset, rays re-entrancy/frozen/swap, things forget gone',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};

        // 1. Audio spatial forget on engine.remove and post-dispose setPosition safety
        const A = mk(createEngine, 'ch-audio');
        await A.start();
        A.audio._init();
        A.assets.manifest({ name: 'ch-aud', sounds: { chHum: () => ({ stop() {} }) } });
        const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        A.add(box);
        const h = A.audio.sfx('chHum', { at: box, loop: true });
        const beforeSpatial = A.audio._spatial.size;
        A.remove(box);
        const afterSpatial = A.audio._spatial.size;
        A.dispose();
        let setPosThrew = false;
        try { h.setPosition([1, 2, 3]); } catch { setPosThrew = true; }
        out.audio = { beforeSpatial, afterSpatial, setPosThrew };

        // 2. Animator anim:end re-entrancy + 0-duration looping clip sync
        const B = mk(createEngine, 'ch-anim');
        await B.start();
        const root = new THREE.Group();
        const bone = new THREE.Object3D(); bone.name = 'b'; root.add(bone);
        const c1 = new THREE.AnimationClip('a1', 0.1, [new THREE.NumberKeyframeTrack('b.position[x]', [0, 0.1], [0, 1])]);
        const c2 = new THREE.AnimationClip('a2', 0.2, [new THREE.NumberKeyframeTrack('b.position[x]', [0, 0.2], [1, 2])]);
        const c0 = new THREE.AnimationClip('zero', 0, [new THREE.NumberKeyframeTrack('b.position[x]', [0], [0])]);
        root.animations = [c1, c2, c0];
        const anim = B.assets.animate(root, {
          states: {
            a1: { clip: 'a1', loop: false, then: 'zero' },
            a2: { clip: 'a2', loop: true },
            zero: { clip: 'zero', loop: true },
          },
        });
        anim.go('a1');
        B.events.on('anim:end', ({ state }) => { if (state === 'a1') anim.go('a2'); });
        anim.update(0.2);
        const stateAfterReenter = anim.state;
        anim.sync('zero', 0.5);
        anim.update(0.016);
        const finitePos = Number.isFinite(bone.position.x);
        anim.dispose();
        out.anim = { stateAfterReenter, finitePos };
        B.dispose();

        // 3. Input page:blur clears pointer.down and drag-look
        const C = mk(createEngine, 'ch-input');
        await C.start();
        C.input.pointer.down = true;
        C.events.emit('page:blur');
        out.input = { downAfterBlur: C.input.pointer.down };
        C.dispose();

        // 4. Rays re-entrancy inside filter + frozen matrix refresh + geometry swap
        const D = mk(createEngine, 'ch-rays');
        await D.start();
        const m1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        m1.position.set(0, 0, -5);
        const m2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        m2.position.set(0, 0, 5);
        D.add(m1); D.add(m2);
        D.rays.addStatic(m1); D.rays.addStatic(m2);
        let innerHit = null;
        const outerHit = D.raycast([0, 0, 0], [0, 0, -1], {
          filter: hit => {
            if (!innerHit) innerHit = D.raycast([0, 0, 0], [0, 0, 1]);
            return true;
          },
        });
        const fz = D.freeze('test');
        m1.position.set(10, 0, -5);
        D.step(1 / 60, { render: false });
        const hitOldPos = D.raycast([0, 0, 0], [0, 0, -1]);
        const hitNewPos = D.raycast([10, 0, 0], [0, 0, -1]);
        fz.remove();
        // Swap geometry without disposing old geometry
        const bigGeo = new THREE.BoxGeometry(10, 10, 10);
        m1.geometry = bigGeo;
        const hitSwapped = D.raycast([14, 0, 0], [0, 0, -1]);
        out.rays = {
          outerOk: outerHit?.object === m1,
          innerOk: innerHit?.object === m2,
          frozenMoved: hitOldPos === null && hitNewPos?.object === m1,
          swappedOk: hitSwapped?.object === m1,
        };
        D.dispose();

        // 5. Things.forget clears gone so undo cannot resurrect a removed object
        const E = mk(createEngine, 'ch-things');
        await E.start();
        const crate = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        E.add(crate, { id: 'ch-crate' });
        const rmRes = E.ops.run('thing.remove', { id: 'ch-crate' });
        E.remove(crate);
        E.ops.undo('thing.remove', { id: 'ch-crate' }, rmRes.value);
        out.things = { resurrected: crate.parent === E.scene };
        E.dispose();

        [console.error, console.warn] = quiet;
        return out;
      });
      check('audio forgets removed spatial object and setPosition is safe after dispose', r.audio.beforeSpatial === 1 && r.audio.afterSpatial === 0 && !r.audio.setPosThrew, J(r.audio));
      check('animator anim:end re-entrancy preserves listener state and 0-dur sync stays finite', r.anim.stateAfterReenter === 'a2' && r.anim.finitePos, J(r.anim));
      check('input page:blur resets pointer.down', r.input.downAfterBlur === false, J(r.input));
      check('rays handles nested re-entrancy, frozen moves, and geometry swaps', r.rays.outerOk && r.rays.innerOk && r.rays.frozenMoved && r.rays.swappedOk, J(r.rays));
      check('Things.forget clears gone so undo does not resurrect disposed objects', r.things.resurrected === false, J(r.things));
    },
  },
  {
    name: '[guard] chaos audit C: WebGL alphaTest shadow material, 0x0 post resize, makeWindow focusId, LoadingScreen dispose, applyEffects rollback',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, THREE, all, bloom } = threedogThreads, out = {};
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};

        // 1. Alpha-tested wind material preserves alphaTest/map/side on customDepthMaterial
        const A = mk(createEngine, 'ch-render');
        await A.start();
        const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
        const leaf = new THREE.MeshStandardMaterial({ map: tex, alphaTest: 0.5, side: THREE.DoubleSide });
        all.applyEffects(leaf, { wind: 0.05, engine: A });
        const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), leaf);
        const depthMat = mesh.customDepthMaterial;
        out.shadow = {
          alphaTest: depthMat?.alphaTest,
          hasMap: depthMat?.map === tex,
          side: depthMat?.side === THREE.DoubleSide,
        };

        // 2. 0x0 resize clamps post size >= 1 and survives rapid tier switches without throwing
        A.post.add(bloom({ strength: 0.4 }));
        let resizeThrew = false;
        try {
          A.renderer.setSize(0, 0, false);
          A.tier = 'low';
          A.step(1 / 60);
          A.tier = 'high';
          A.renderer.setSize(320, 240, false);
          A.step(1 / 60);
        } catch { resizeThrew = true; }
        const sz = A.post._size();
        out.post = { resizeThrew, minSizeOk: sz.x >= 1 && sz.y >= 1 };

        // 3. applyEffects rolls back on strict patch failure
        const basic = new THREE.MeshBasicMaterial();
        let strictThrew = false;
        try { all.applyEffects(basic, { clouds: true, lighting: { wrap: 0.4 }, engine: A }); } catch { strictThrew = true; }
        out.rollback = { strictThrew, cleanPatches: !(basic.userData?.threedog?.patches?.length) };
        A.dispose();

        // 4. makeWindow exposes focusId so toggleOnKey respects higher focus entries
        const B = mk(createEngine, 'ch-ui');
        await B.start();
        const win = all.makeWindow(B, { id: 'chWin', title: 'Test', body: document.createElement('div') });
        out.ui = { hasFocusId: typeof win.focusId === 'string' && win.focusId.length > 0 };
        B.dispose();

        // 5. LoadingScreen.dispose() removes fading DOM node immediately during hide()
        const C = mk(createEngine, 'ch-load', { ui: { loading: true } });
        await C.start();
        const beforeNodes = C.uiRoot.querySelectorAll('.threedog-loading').length;
        C.dispose();
        const afterNodes = C.uiRoot.querySelectorAll('.threedog-loading').length;
        out.loading = { beforeNodes, afterNodes };

        [console.error, console.warn] = quiet;
        return out;
      });
      check('vertex-moving shadowMaterial preserves alphaTest, map, and side', r.shadow.alphaTest === 0.5 && r.shadow.hasMap && r.shadow.side, J(r.shadow));
      check('0x0 resize + rapid tier switch does not throw and clamps size >= 1', !r.post.resizeThrew && r.post.minSizeOk, J(r.post));
      check('applyEffects leaves no partial patches on strict failure', r.rollback.strictThrew && r.rollback.cleanPatches, J(r.rollback));
      check('makeWindow exposes focusId for toggleOnKey isolation', r.ui.hasFocusId, J(r.ui));
      check('LoadingScreen.dispose removes fading DOM node immediately', r.loading.afterNodes === 0, J(r.loading));
    },
  },
  {
    name: '[guard] chaos audit D: settings camera tab, grid/inventory peer validation, net host NaN & control leak, timeline NaN/coincident path',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, world, THREE, all } = threedogThreads, out = {};
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};

        // 1. Settings camera tab must not throw on camera:change
        const A = mk(createEngine, 'ch-set');
        A.use(all.settings({ sections: ['graphics', 'camera'] }));
        await A.start();
        let camErr = null;
        const prevOnErr = A.events.onError;
        A.events.onError = (n, e) => { camErr = e.message; };
        A.events.emit('camera:change', { kind: 'follow' });
        A.events.onError = prevOnErr;
        out.settings = { camErr };
        A.dispose();

        // 2. Grid & Inventory peer-callable ops validate NaN/float/null/negative inputs cleanly
        const B = mk(createEngine, 'ch-ops');
        B.use(world(), all.grids(), all.inventory());
        await B.start();
        B.grids.add('main', { cell: 1 });
        B.grids.define('crate', { size: [1, 1] });
        B.inventory.define('apple', { name: 'Apple', stack: 5 });
        let stackZeroCode = null;
        try { B.inventory.define('zero', { name: 'Zero', stack: 0 }); } catch (e) { stackZeroCode = e.code ?? e.message; }
        const runSafe = (op, args) => { try { return B.ops.run(op, args).ok; } catch { return false; } };
        const placeNan = runSafe('grid.place', { grid: 'main', item: 'crate', cell: [NaN, 0] });
        const placeFloat = runSafe('grid.place', { grid: 'main', item: 'crate', cell: [1.5, 2] });
        const placeNull = runSafe('grid.place', { grid: 'main', item: 'crate', cell: null });
        const placeUnknown = runSafe('grid.place', { grid: 'main', item: 'noSuch', cell: [0, 0] });
        const dropNeg = runSafe('inventory.drop', { item: 'apple', n: -5 });
        out.ops = {
          stackZeroRejected: stackZeroCode !== null,
          placeNan,
          placeFloat,
          placeNull,
          placeUnknown,
          dropNeg,
        };
        B.dispose();

        // 3. Timeline tween(duration: NaN) and coincident path points stay finite and do not leak
        const C = mk(createEngine, 'ch-tl');
        C.use(all.timeline());
        await C.start();
        const obj = new THREE.Object3D();
        obj.position.set(1, 2, 3);
        C.timeline.tween(obj, { 'position.y': 5 }, { duration: NaN });
        C.step(0.1, { render: false });
        const posAfterNanTween = obj.position.y;
        const tweenCountAfter = C.timeline._tweener ? C.timeline._tweener.list.length : 0;
        const pathP = C.timeline.play([{ path: { object: obj, points: [[1, 2, 3], [1, 2, 3]], duration: 0.05 } }]);
        C.step(0.2, { render: false });
        await pathP;
        out.timeline = {
          finiteTween: Number.isFinite(posAfterNanTween),
          noTweenLeak: tweenCountAfter === 0,
          finitePath: Number.isFinite(obj.position.x) && Number.isFinite(obj.position.y) && Number.isFinite(obj.position.z),
        };
        C.dispose();

        [console.error, console.warn] = quiet;
        return out;
      });
      check('settings camera tab handles camera:change without TypeError', r.settings.camErr === null, J(r.settings));
      check('grid/inventory peer ops refuse NaN/float/null/unknown/negative inputs and stack:0', r.ops.stackZeroRejected && !r.ops.placeNan && !r.ops.placeFloat && !r.ops.placeNull && !r.ops.placeUnknown && !r.ops.dropNeg, J(r.ops));
      check('timeline tween(duration: NaN) and coincident path stay finite without leaking', r.timeline.finiteTween && r.timeline.noTweenLeak && r.timeline.finitePath, J(r.timeline));
    },
  },
];
