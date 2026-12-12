// Group HC-C (docs/plans/done/research/2026-11-10-health-check-c.md 1, 2, 3): who owns what, one test item each so one throw stops no other.
// Known, not fixed: a game write that equals the diagnostic's own value cannot be told apart from the diagnostic and is lost on release (Dev._value).
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: '[guard] group HC-C 1: one object has one physics owner; a stale handle cannot delete a newer owner',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T, THREE } = threedogThreads, E = mk(T.createEngine, 'hcc-own'), out = {};
        E.use(T.world(), T.colliders(), T.rigid(), T.characters());
        await E.start(); E.dev.halt();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
        const a = E.rigid.add(mesh, { id: 'a' });
        let err = null; try { E.rigid.add(mesh, { shape: 'ball', id: 'b' }); } catch (e) { err = e; }
        out.code = err?.code ?? err?.message?.slice(0, 40); out.names = /rigid body 'a'/.test(err?.message ?? '');
        out.bodies = E.rigid._bodies.length;   // the refused add left no Rapier body behind
        const p = E.players.add({ body: {} }).character;
        let err2 = null; try { E.rigid.add(p.root, { id: 'on-root' }); } catch (e) { err2 = e; }
        out.chr = /character/.test(err2?.message ?? '');
        a.remove();
        const b = E.rigid.add(mesh, { shape: 'ball', id: 'b' });   // after the first owner left, the mesh is free
        out.again = !!b && E._poses.map.has(mesh);
        // the old owner's handle (taken before) does nothing to the newer entry
        const o = new THREE.Group(), h1 = E._poses.add(o); h1.remove(); const h2 = E._poses.add(o); h1.remove();
        out.stale = E._poses.map.has(o); h2.remove(); out.gone = !E._poses.map.has(o);
        E.dispose();
        return out;
      });
      check('a second owner throws and names the first; nothing leaks', r.code === 'rigid-misuse' && r.names && r.bodies === 1 && r.chr, JSON.stringify(r));
      check('after remove the mesh is free again; a stale handle leaves the newer entry', r.again && r.stale && r.gone, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group HC-C 2: a diagnostic override hands back the game\'s latest write, not the value from before it',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'hcc-dbg'), out = {};
        E.use(T.debug());
        await E.start(); E.dev.halt();
        const o = { x: 1, ref: { n: 'old' } }, newer = { n: 'new' };
        const h = E.dev.override('t', o, 'x', 3), g = E.dev.override('t', o, 'ref', null);
        o.x = 0.5; o.ref = newer;                 // the game writes while the diagnostic is on
        E.dev.step(1 / 30);                          // a frame: the diagnostic wins while it is active
        out.during = [o.x, o.ref];
        o.x = 0.25;                               // a write after the last frame, before the release
        h.remove(); g.remove();
        out.after = [o.x, o.ref === newer];
        const k = E.dev.override('t', o, 'x', 9); k.remove();   // no game write at all: the value from before comes back
        out.untouched = o.x;
        E.dispose();
        return out;
      });
      check('the diagnostic wins while active', r.during[0] === 3 && r.during[1] === null, JSON.stringify(r));
      check('on release the game\'s latest write comes back (scalar and reference)', r.after[0] === 0.25 && r.after[1] === true && r.untouched === 0.25, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group HC-C 3: a pose stays above a cutscene shot (priority 1000 over 100); when the pose is removed the shot is what shows, and the base lens is back when no camera is left',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'hcc-view'), out = {};
        E.use(T.world(), T.colliders(), T.characters(), T.timeline());
        await E.start(); E.dev.halt();
        const run = async s => { for (let t = 0; t < s - 1e-6; t += 0.05) { E.dev.step(0.05, { render: false, describe: false }); await new Promise(q => setTimeout(q, 0)); } };
        const r3 = n => Math.round(n * 1000) / 1000, lens = () => [...E.camera.position.toArray().map(r3), r3(E.camera.fov)];
        const fov0 = E.camera.fov;
        const pose = E.dev.pose({ position: [10, 4, 12], target: [0, 1, 0], fov: 50 });
        E.dev.step(0.05, { render: false, describe: false });
        out.shown = lens();
        const shot = E.timeline.play([{ camera: { to: { position: [40, 10, 0], lookAt: [0, 0, 0] }, duration: 0.5, ease: 'linear', fov: 30 } }], { actors: [] });
        let done = false; shot.then(() => { done = true; });
        await run(0.3);
        out.mid = lens(); out.claim = E.cameras.live()?.priority;
        pose.remove();
        await run(0.1);
        out.shot = lens(); out.shotClaim = E.cameras.live()?.priority;
        for (let i = 0; i < 40 && !done; i++) await run(0.05);
        await run(0.1);
        out.end = E.cameras.live(); out.fov = E.camera.fov === fov0;
        E.dispose();
        return out;
      });
      check('the pose is shown, and the cutscene below it does not move the view', r.shown.join() === '10,4,12,50' && r.mid.join() === r.shown.join() && r.claim === 1000, JSON.stringify(r));
      check('with the pose removed the cutscene shot shows, at its own place and lens', r.shotClaim === 100 && r.shot[0] !== 10 && r.shot[3] !== 50, JSON.stringify(r));
      check('with no camera left the base lens is back, not the shot\'s', r.end === null && r.fov, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group HC-C 1b: unuse rigid, use it again, re-add a body on the same mesh',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T, THREE } = threedogThreads, E = mk(T.createEngine, 'hcc-redo'), out = {};
        E.use(T.world(), T.colliders(), T.rigid());
        await E.start(); E.dev.halt();
        const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1));
        E.rigid.add(mesh, { id: 'x' });
        E.unuse('rigid'); E.use(T.rigid()); await new Promise(q => setTimeout(q, 200));
        try { out.again = !!E.rigid.add(mesh, { id: 'x' }); } catch (e) { out.err = e.message.slice(0, 120); }
        E.dispose();
        return out;
      });
      check('after rigid is unused and used again, the same mesh takes a new body', r.again === true, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group HC-C 2b: two diagnostics on one key, cleared in either order, leave the game\'s value',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'hcc-dbg2'), out = {};
        E.use(T.debug());
        await E.start(); E.dev.halt();
        const o = { x: 1 };
        for (const order of ['ab', 'ba']) {
          const a = E.dev.override('t', o, 'x', 3), b = E.dev.override('t', o, 'x', 5);
          E.dev.step(1 / 30);
          ({ a, b })[order[0]].remove(); E.dev.step(1 / 30); ({ a, b })[order[1]].remove();
          out[order] = o.x;
        }
        const a = E.dev.override('t', o, 'x', 3), b = E.dev.override('t', o, 'x', 5);
        o.x = 0.5; E.dev.step(1 / 30); a.remove(); b.remove(); out.game = o.x;
        const c = E.dev.override('t', o, 'x', 2); o.x = 4; const d = E.dev.override('t', o, 'x', 3);   // a game write between two overrides, before any frame
        c.remove(); d.remove(); out.between = o.x;
        E.dispose();
        return out;
      });
      check('a game write made between two overrides, before a frame, comes back', r.between === 4, JSON.stringify(r));
      check('both orders return the game\'s value; a game write under the stack survives', r.ab === 1 && r.ba === 1 && r.game === 0.5, JSON.stringify(r));
    },
  },
  {
    name: '[guard] group HC-C 4: a camera handle removed after dispose does not put the pose back',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads, E = mk(T.createEngine, 'hcc-late'), out = {};
        E.use(T.world(), T.colliders(), T.characters(), T.timeline());
        await E.start(); E.dev.halt();
        E.dev.pose({ position: [10, 4, 12], target: [0, 1, 0], fov: 50 });
        const shot = E.cameras.add(T.shotRig({ position: [1, 2, 3] }), { priority: 5 });
        E.camera.position.set(5, 5, 5);
        E.dispose();
        try { shot.remove(); } catch (e) { out.err = e.message.slice(0, 80); }
        out.pos = E.camera.position.toArray();
        return out;
      });
      check('the camera is left where it was', r.pos.join() === '5,5,5', JSON.stringify(r));
    },
  },
];
