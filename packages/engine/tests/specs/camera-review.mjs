// Camera service review guards: the display centre of a manual camera, a non-local player's own forward, what set({ blend }) and a rig's own placing do to the stack,
// one exit() per leave, and photo mode's camera. Run: node packages/tools/run.mjs "<name>" for each name in this file

export const specs = [
  {
    name: 'camera review: hidden bodies follow nested equipment and orthographic zoom survives a reload',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const { THREE: T, rigs } = window;
        const frame = (rig, zoom = 0) => rig.update(1 / 60, { input: { enabled: !!zoom, look: { dx: 0, dy: 0, zoom } } });
        const masks = [rigs.firstPersonRig, rigs.followRig].map(make => {
          const body = new T.Group(), hand = new T.Group(), mesh = new T.Mesh();
          body.add(hand);
          mesh.layers.enable(2);
          const rig = make({ target: () => body, pointerLock: false, ...(make === rigs.followRig ? { ground: 'none', hideTargetNear: 20 } : {}) }).make(engine);
          rig.avoidOcclusion = false;
          frame(rig);
          hand.add(mesh);
          const result = [mesh.layers.mask];
          body.remove(hand); result.push(mesh.layers.mask);
          body.add(hand); result.push(mesh.layers.mask);
          rig.exit(); result.push(mesh.layers.mask);
          mesh.geometry.dispose(); mesh.material.dispose();
          return result;
        });
        const make = () => rigs.followRig({ size: 20 }).make(engine), a = make(), b = make();
        frame(a, 1);
        b.load(JSON.parse(JSON.stringify(a.save())));
        const c = b.camera;
        return { masks, size: a.size, restored: b.size, height: c.top - c.bottom, width: c.right - c.left, aspect: engine.camera.aspect };
      });
      check('each rig hides attached equipment and releases detached and final layers', r.masks.every(m => m.join() === [1 << 30, 5, 1 << 30, 5].join()), JSON.stringify(r));
      check('zoom restores the lens at the current aspect', r.size > 20 && r.restored === r.size && r.height === r.size && Math.abs(r.width - r.size * r.aspect) < 1e-5, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: a manual camera moves the world centre with it, every frame',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        engine.dev.step(0.2);
        const at = (x, z) => { engine.camera.position.set(x, 30, z); engine.camera.lookAt(x, 0, z - 20); engine.camera.updateMatrixWorld(); engine.dev.step(0.1); return engine.view.focus.toArray(); };
        const a = at(40, 40), taken = !engine.cameras.live()?.rig;   // the first write is the takeover
        const b = at(-40, -30), c = at(10, 60);
        return { a, b, c, taken };
      });
      check('the write took the camera', r.taken, JSON.stringify(r));
      check('the centre follows the first write', Math.abs(r.a[0] - 40) < 2 && Math.abs(r.a[2] - 20) < 2, JSON.stringify(r));
      check('and every later move, not the first one only', Math.abs(r.b[0] + 40) < 2 && Math.abs(r.b[2] + 50) < 2 && Math.abs(r.c[0] - 10) < 2 && Math.abs(r.c[2] - 40) < 2, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: another player\'s forward and ground point come from their own camera',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const h = engine.cameras.add(rigs.shotRig({ position: [0, 5, 0], lookAt: [30, 5, 0] }), { player: 'p2', priority: 5 });   // looks along +x
        engine.dev.step(0.2);
        const f2 = engine.cameras.forward('p2'), f1 = engine.cameras.forward(), down = engine.cameras.add(rigs.shotRig({ position: [20, 10, 0], lookAt: [20, 0, 0.01] }), { player: 'p3' });
        engine.dev.step(0.2);
        const g = engine.cameras.screenToGround(0, 0, 'p3');
        h.remove(); down.remove();
        return { f2, f1, g: g && g.toArray() };
      });
      check('p2 forward is +x, its own rig', r.f2.x > 0.99 && Math.abs(r.f2.z) < 0.05, JSON.stringify(r));
      check('the local player is not turned by it', Math.abs(r.f1.x - r.f2.x) > 0.1, JSON.stringify(r));
      check('p3 ground point is under its own camera', r.g && Math.abs(r.g[0] - 20) < 1, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: set({ blend }) does not reorder equal priorities; set({ priority }) does',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine, THREE } = threedogThreads, E = mk(createEngine, 'cr-blend');
        const rig = () => ({ camera: new THREE.PerspectiveCamera(), update() {} });
        const a = E.cameras.add(rig(), { priority: 5 }), b = E.cameras.add(rig(), { priority: 5 });
        a.set({ blend: 1 });
        const kept = E.cameras.live() === b;
        a.set({ priority: 5 });
        return { kept, moved: E.cameras.live() === a, blend: a.blend };
      });
      check('a blend change keeps the newest live', r.kept === true, JSON.stringify(r));
      check('a priority set still takes the newest place', r.moved === true && r.blend === 1, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: a rig that is not live placing itself does not swallow the game\'s own write',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        engine.dev.step(0.3);
        const fx = engine.cameras.add(rigs.fixedRig({ shots: { a: { position: [0, 8, 22], lookAt: [0, 0, 0] }, b: { position: [0, 10, -24], lookAt: [0, 0, 0] } }, start: 'a' }), { priority: -5 });
        engine.dev.step(0.1);
        engine.camera.position.x += 7;   // the game writes the camera ...
        fx.rig.cut('b');                 // ... and a rig below places itself in the same frame
        engine.dev.step(0.1);
        return { took: !engine.cameras.live()?.rig };
      });
      check('the game\'s write still takes the camera', r.took === true, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: a blended switch calls exit() once',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        engine.dev.step(0.3);
        const calls = { enter: 0, exit: 0 }, base = engine.cameras.live();
        const top = engine.cameras.add({ camera: new engine.camera.constructor(), update() {}, enter() { calls.enter++; }, exit() { calls.exit++; } }, { priority: 10, blend: 0.5 });
        engine.dev.step(0.2);
        top.remove();   // live: the rig leaves while a blend is running
        engine.dev.step(0.2); engine.dev.step(0.6);
        return { calls, live: engine.cameras.live() === base };
      });
      check('exit ran once, enter once, the base camera is back', r.calls.exit === 1 && r.calls.enter === 1 && r.live, JSON.stringify(r));
    },
  },
  {
    name: 'camera review: photo mode takes the camera at priority 200 and gives it back',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        const was = engine.cameras.live(), start = engine.camera.position.toArray();
        const h = engine.photo.addCamera();
        const out = { prio: h.priority, live: engine.cameras.live() === h, name: h.name };
        h.rig.set({ position: [start[0] + 3, start[1], start[2]] });
        const h2 = engine.photo.addCamera({ position: [0, 20, 0], lookAt: [0, 0, 0], fov: 30 });   // a second call replaces the first
        out.replaced = !engine.cameras.list().some(c => c.name === 'photo' && c.live && c.priority === 200 && engine.cameras.live() !== h2) && engine.cameras.live() === h2;
        out.listed = engine.cameras.list().filter(c => c.name === 'photo').length;
        h2.remove();
        out.back = engine.cameras.live() === was;
        return out;
      });
      check('photo mode is a camera at priority 200, live at once', r.prio === 200 && r.live && r.name === 'photo', JSON.stringify(r));
      check('a second view replaces the first', r.replaced && r.listed === 1, JSON.stringify(r));
      check('remove() gives the previous camera back', r.back, JSON.stringify(r));
    },
  },
];
