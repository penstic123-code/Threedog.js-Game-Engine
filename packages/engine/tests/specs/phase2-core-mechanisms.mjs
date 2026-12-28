// Phase 2 Core Mechanisms spec:
//   1. Lightweight engine.onBeforeDraw(fn) + reused _renderCtx
//   2. Core hot-path Zero-GC invariants (owned read(out), time CoW/timers, stacks _expire, Rays limit/HitResult)
//   3. Deterministic skeletal Root Motion (rootDelta analytical sampling + pinRootBone + control { dx, dz, dy })
//   4. Spatial audio zone low-pass filter (audio.addFilter stacking/validation/info + Ambience combined reverb+filter rules)
const READY = { timeout: 60000 };

export const specs = [
  {
    name: 'Phase 2 Core: onBeforeDraw order and _renderCtx reuse, Zero-GC owned/time/stacks/Rays, Root Motion, audio.addFilter + Ambience zone rules',
    url: '/tests/a/',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.dev.state.applied, null, READY);
      const r = await ev(async () => {
        const T = threedogTest.THREE;
        engine.dev.halt();
        const out = {};

        // 1. onBeforeDraw runs before onRender('before') and reuses _renderCtx
        const order = [], ctxRefs = [];
        const hPre = engine.onBeforeDraw(ctx => { order.push('beforeDraw'); ctxRefs.push(ctx); });
        const hRen = engine.onRender(ctx => { order.push('onRender'); ctxRefs.push(ctx); }, { when: 'before' });
        engine.dev.step(1 / 60, { render: true });
        engine.dev.step(1 / 60, { render: true });
        hPre.remove(); hRen.remove();
        let badPre = null;
        try { engine.onBeforeDraw(123); } catch (e) { badPre = e.code; }
        out.beforeDraw = {
          order: order.join(','),
          reusedCtx: ctxRefs.length === 4 && ctxRefs[0] === ctxRefs[1] && ctxRefs[0] === ctxRefs[2] && ctxRefs[0] === ctxRefs[3],
          badPre,
        };

        // 2. owned.js read(out) zero-GC buffer & yield semantics
        const { defineOwned, allowOwned } = threedogTest;
        const vec = { x: 1, y: 2, z: 3 };
        let sawOut = false;
        const oArr = defineOwned(engine, {
          id: 'p2.owned.vec', part: 'p2test', key: 'vec', objects: [vec],
          read: buf => { if (Array.isArray(buf)) { sawOut = true; buf[0] = vec.x; buf[1] = vec.y; buf[2] = vec.z; buf.length = 3; return buf; } return [vec.x, vec.y, vec.z]; },
          write: v => { vec.x = v[0]; vec.y = v[1]; vec.z = v[2]; },
          levels: { manual: "engine.p2test.manual('vec')" },
        });
        oArr.drive([1, 2, 3]); oArr.drive([1, 2, 3]);
        const modeBefore = oArr.mode;
        vec.x = 9; oArr.drive([1, 2, 3]);
        const modeYielded = oArr.mode, keptX = vec.x;
        oArr.manual(false); oArr.drive([4, 5, 6]);
        const backX = vec.x;
        allowOwned('p2-anim', [vec]); vec.x = 7; oArr.check(); allowOwned('p2-anim', false);
        const modeExempt = oArr.mode;
        engine._owned.delete('p2.owned.vec');
        out.owned = { sawOut, modeBefore, modeYielded, keptX, backX, modeExempt };

        // 3. time.js CoW onMove + zero-alloc _runTimers + stacks _expire
        const fired = [];
        let hM2 = null;
        const hM1 = engine.time.onMove(() => { fired.push('m1'); hM2?.remove(); });
        hM2 = engine.time.onMove(() => { fired.push('m2'); });
        const t1 = engine.time.schedule('real', 0.05, () => fired.push('t1'));
        const t2 = engine.time.schedule('real', 0.02, () => { fired.push('t2'); t1.remove(); });
        const sPt = engine.mod.define('p2.test.speed', { base: 1, save: false }).point;
        const mEnd = [];
        const hEnd = engine.events.on('mod:end', ev => { if (ev.target === 'p2.test.speed') mEnd.push(ev.owner); });
        engine.mod('p2.test.speed', { owner: 'p2-buff', mul: 2, for: 0.05, clock: 'real' });
        const during = sPt.value();
        engine.dev.step(0.1, { render: false });
        const after = sPt.value();
        hM1.remove(); hM2.remove(); t1.remove(); t2.remove(); hEnd.remove();
        const ch = engine.mod.changed();
        out.timeStacks = {
          m2Skipped: fired.includes('m1') && !fired.includes('m2'),
          t2CanceledT1: fired.includes('t2') && !fired.includes('t1'),
          during, after, ended: mEnd.join(','),
          changedClean: ch.every(row => !('far' in row) && !('keep' in row)),
        };

        // 4. Rays: dynamic limit tightening + provider isolation + prototype hit.thing
        const gBox = new T.BoxGeometry(2, 2, 2), mat = new T.MeshBasicMaterial();
        const mNear = new T.Mesh(gBox, mat); mNear.position.set(0, 1, -5); mNear.name = 'p2_near';
        const mFar = new T.Mesh(gBox, mat); mFar.position.set(0, 1, -15); mFar.name = 'p2_far';
        engine.scene.add(mNear, mFar);
        const hs = engine.rays.addStatic([mNear, mFar]);
        let provFar = null;
        const hp = engine.rays.addProvider((o, d, far) => {
          provFar = far;
          o.set(999, 999, 999); d.set(0, 1, 0);   // mutating args must not break caller
          return null;
        });
        const orig = new T.Vector3(0, 1, 0), dir = new T.Vector3(0, 0, -1);
        const hit = engine.rays.cast(orig, dir, { far: 50, targets: 'all' });
        const hasOwnThing = hit ? Object.hasOwn(hit, 'thing') : true;
        const thingRead = hit ? hit.thing : null;
        hs.remove(); hp.remove(); engine.scene.remove(mNear, mFar); gBox.dispose(); mat.dispose();
        out.rays = {
          hitName: hit?.object.name,
          provTightened: provFar != null && provFar < 6,
          origUntouched: orig.x === 0 && orig.z === 0,
          protoThing: !hasOwnThing && thingRead !== undefined,
        };

        // 5. Deterministic Root Motion (Animator + rootMotion.js)
        const rigRoot = new T.Group(), hips = new T.Bone();
        hips.name = 'Hips'; hips.position.set(0, 1, 0);
        rigRoot.add(hips);
        const lungeTrack = new T.VectorKeyframeTrack('Hips.position', [0, 0.5, 1.0], [0, 1, 0, 0, 1.5, 2, 0, 1, 4]);
        const walkTrack = new T.VectorKeyframeTrack('Hips.position', [0, 1.0], [0, 1, 0, 0, 1, 3]);
        const lungeClip = new T.AnimationClip('Lunge', 1.0, [lungeTrack]);
        const walkClip = new T.AnimationClip('Walk', 1.0, [walkTrack]);
        rigRoot.animations = [lungeClip, walkClip];
        const anim = engine.assets.animate(rigRoot, {
          states: {
            lunge: { clip: 'Lunge', loop: false, rootMotion: { bone: 'Hips', y: true } },
            walk: { clip: 'Walk', loop: true, rootMotion: true },
          },
        });
        // Analytical determinism: 60 small steps sum === single span, without ever calling mixer.update
        const reusable = { x: 0, y: 0, z: 0 };
        let sumZ = 0, sumY = 0;
        for (let i = 0; i < 60; i++) {
          const d = anim.rootDelta('lunge', i / 60, (i + 1) / 60, { local: true, out: reusable });
          sumZ += d.z; sumY += d.y;
        }
        const whole = anim.rootDelta('lunge', 0, 1.0, { local: true });
        const clamped = anim.rootDelta('lunge', 1.2, 1.5, { local: true });
        // Looping wrap-around across clip boundary [0.8, 1.3] on 1.0s clip moving +3z/loop -> +1.5z
        const wrapped = anim.rootDelta('walk', 0.8, 1.3, { local: true });
        // World yaw rotation: +90 deg (+PI/2) rotates +Z to +X
        const worldRot = anim.rootDelta('walk', 0, 1.0, { yaw: Math.PI / 2 });
        // Visual pinning: mixer.update moves hips, pinRootBone locks X/Z (and Y when y:true) back to bind (0, 1, 0)
        anim.go('walk', { fade: 0 }); anim.update(0.5);
        const pinnedXZ = { x: hips.position.x, z: hips.position.z };
        anim.go('lunge', { fade: 0 }); anim.update(0.5);
        const pinnedXYZ = { x: hips.position.x, y: hips.position.y, z: hips.position.z };
        anim.dispose();
        out.rootMotion = {
          telescopes: Math.abs(sumZ - whole.z) < 1e-4 && Math.abs(whole.z - 4) < 1e-4 && Math.abs(sumY) < 1e-4,
          clampedZero: clamped.x === 0 && clamped.y === 0 && clamped.z === 0,
          wrappedExact: Math.abs(wrapped.z - 1.5) < 1e-4 && wrapped.y === 0,
          worldYaw: Math.abs(worldRot.x - 3) < 1e-4 && Math.abs(worldRot.z) < 1e-4,
          pinnedXZ: Math.abs(pinnedXZ.x) < 1e-5 && Math.abs(pinnedXZ.z) < 1e-5,
          pinnedXYZ: Math.abs(pinnedXYZ.x) < 1e-5 && Math.abs(pinnedXYZ.y - 1) < 1e-5 && Math.abs(pinnedXYZ.z) < 1e-5,
        };

        // 6. audio.addFilter stacking, validation & audio.info.filters
        const a = engine.audio;
        const fEmpty0 = Object.keys(a.info.filters).length;
        const f1 = a.addFilter(900, { fade: 0.1 });
        const fState1 = { ...a.info.filters };
        const f2 = a.addFilter({ sfx: 400 }, { fade: 0.1 });
        const fState2 = { ...a.info.filters };
        f2.set({ sfx: 500 }, 0);
        const fState3 = { ...a.info.filters };
        f2.remove(0);
        const fState4 = { ...a.info.filters };
        f1.remove(0);
        const fEmpty1 = Object.keys(a.info.filters).length;
        const errCode = fn => { try { fn(); return null; } catch (e) { return e.code; } };
        out.audioFilter = {
          empty: fEmpty0 === 0 && fEmpty1 === 0,
          state1: fState1.sfx === 900 && fState1.ambience === 900 && fState1.music === 900,
          stackMin: fState2.sfx === 400 && fState2.ambience === 900,
          setUpdates: fState3.sfx === 500,
          restoresPrev: fState4.sfx === 900,
          rejectsLow: errCode(() => a.addFilter(20)) === 'audio-option',
          rejectsHigh: errCode(() => a.addFilter(30000)) === 'audio-option',
          rejectsBus: errCode(() => a.addFilter({ master: 800 })) === 'audio-option',
          rejectsFade: errCode(() => a.addFilter(800, { fade: -1 })) === 'audio-option',
        };

        return out;
      });

      check('onBeforeDraw runs before onRender, reuses _renderCtx, rejects non-fn', r.beforeDraw.order === 'beforeDraw,onRender,beforeDraw,onRender' && r.beforeDraw.reusedCtx && r.beforeDraw.badPre === 'engine-misuse', JSON.stringify(r.beforeDraw));
      check('owned.js passes reusable out buffer and preserves yield/manual/allowOwned semantics', r.owned.sawOut && r.owned.modeBefore === 'engine' && r.owned.modeYielded === 'yielded' && r.owned.keptX === 9 && r.owned.backX === 4 && r.owned.modeExempt === 'engine', JSON.stringify(r.owned));
      check('time.js CoW onMove + timer cancellation + stacks _expire & clean changed()', r.timeStacks.m2Skipped && r.timeStacks.t2CanceledT1 && r.timeStacks.during === 2 && r.timeStacks.after === 1 && r.timeStacks.ended === 'p2-buff' && r.timeStacks.changedClean, JSON.stringify(r.timeStacks));
      check('Rays tightens limit for providers, isolates vectors, uses prototype hit.thing', r.rays.hitName === 'p2_near' && r.rays.provTightened && r.rays.origUntouched && r.rays.protoThing, JSON.stringify(r.rays));
      check('Root Motion analytical rootDelta (telescoping, clamp, wrap, yaw) & pinRootBone', r.rootMotion.telescopes && r.rootMotion.clampedZero && r.rootMotion.wrappedExact && r.rootMotion.worldYaw && r.rootMotion.pinnedXZ && r.rootMotion.pinnedXYZ, JSON.stringify(r.rootMotion));
      check('audio.addFilter stacking, set, remove, info.filters, and audio-option validation', Object.values(r.audioFilter).every(Boolean), JSON.stringify(r.audioFilter));
    },
  },
  {
    name: 'Phase 2 Core: Ambience combined reverb + filter zone rules & stop/dispose release',
    url: '/tests/audio/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.dev.state.applied, null, READY);
      const r = await ev(() => {
        const a = engine.audio, amb = engine.audio.ambience;
        a.reverb({ sends: { sfx: 0.5 }, wet: 0.1 });
        const h1 = amb.add({ when: { state: 'cave' }, reverb: 0.65, filter: 800, fade: 0.2 });
        const h2 = amb.add({ when: { state: 'cave' }, filter: { sfx: 450 }, fade: 0.1 });
        let badCombo = null;
        try { amb.add({ when: { state: 'cave' }, filter: 800, sound: 'hum' }); } catch (e) { badCombo = e.code; }
        a.state = 'cave';
        amb.update(1);
        const inCave = { filters: { ...a.info.filters }, reverb: a.info.reverb?.place };
        let atomic = false;
        const before = JSON.stringify(amb.info);
        try { amb.rules([{ sound: 'hum' }, { filter: 3 }]); }
        catch { atomic = before === JSON.stringify(amb.info) && a.info.filters.sfx === 450 && a.info.reverb?.place === 0.65; }
        a.state = null;
        amb.update(1);
        const outCave = { filters: { ...a.info.filters }, reverb: a.info.reverb?.place };
        a.state = 'cave';
        amb.update(1);
        amb._stop(0);
        const afterStop = { filters: { ...a.info.filters }, reverb: a.info.reverb?.place };
        h1.remove(); h2.remove();
        a.reverb(null);
        return { atomic, badCombo, inCave, outCave, afterStop };
      });
      check('filter rule with sound is refused with ambience-rule', r.badCombo === 'ambience-rule', JSON.stringify(r));
      check('a rejected replacement preserves the rules and active room', r.atomic, JSON.stringify(r));
      check('combined cave rule activates reverb and aggregates min filter Hz across rules', r.inCave.reverb === 0.65 && r.inCave.filters.sfx === 450 && r.inCave.filters.ambience === 800 && r.inCave.filters.music === 800, JSON.stringify(r.inCave));
      check('leaving cave clears both filter and reverb place', Object.keys(r.outCave.filters).length === 0 && r.outCave.reverb == null, JSON.stringify(r.outCave));
      check('ambience._stop() releases active filter handle and reverb place immediately', Object.keys(r.afterStop.filters).length === 0 && r.afterStop.reverb == null, JSON.stringify(r.afterStop));
    },
  },
];
