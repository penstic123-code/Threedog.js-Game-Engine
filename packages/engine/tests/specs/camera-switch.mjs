// Cameras added at runtime (engine.cameras.add): the priority decides who is live, the body shows / hides, the facing carries across rigs, the view is saved,
// a bad rig or option is refused without touching the stack. Page: tests/cameras (the follow rig from the page is the one at priority 0).
// Run: node packages/tools/run.mjs "camera switch" (and the other names in this file)

export const specs = [
  {
    // a pixel game wrote engine.cameraRig.shots.main to pan: this is the public way, and recipe 07 section 6 says so
    name: 'followRig at a fixed angle: mouseLook false keeps drag and wheel off, the view pans with any object the game moves',
    url: '/tests/cameras/index.html',
    async run({ page, check, ev, frames }) {
      const iso = { pitch: 0.6, yaw: 0.8, distance: 20, size: 14, ground: 'none' };
      const read = () => ev(() => ({ q: engine.camera.quaternion.toArray(), yaw: engine.cameras.live().rig.yaw, size: engine.cameras.live().rig.size }));
      const drag = async () => {
        await page.mouse.move(300, 300); await page.mouse.down();
        for (let i = 1; i <= 6; i++) { await page.mouse.move(300 + i * 30, 300); await frames(1); }
        await page.mouse.up(); await page.mouse.wheel(0, 400); await frames(3);
      };
      await ev(o => { window.h1 = engine.cameras.add(rigs.followRig(o), { priority: 10, blend: 0 }); }, iso);
      await frames(3);
      const before = await read(); await drag();
      const free = await read();
      check('without mouseLook: false the drag turns the view and the wheel zooms (the test can see it)', free.yaw !== before.yaw && free.size !== before.size, JSON.stringify([before, free]));
      await ev(o => {
        window.h1.remove();
        window.view = new THREE.Group();
        const parent = new THREE.Group();
        parent.position.x = 100;
        parent.add(window.view);
        window.h1 = engine.cameras.add(rigs.followRig({ ...o, mouseLook: false, smoothing: 1000, target: () => window.view }), { priority: 10, blend: 0 });
      }, iso);
      await frames(3);
      const a = await read(), offset = () => ev(() => engine.camera.position.clone().sub(window.view.getWorldPosition(new THREE.Vector3())).toArray());
      const o1 = await offset();
      await drag();
      await ev(() => { window.view.parent.rotation.y = Math.PI / 2; window.view.position.set(30, 0, -12); });
      await frames(5);
      const b = await read(), o2 = await offset();
      const same = (x, y) => x.every((v, i) => Math.abs(v - y[i]) < 1e-4);
      check('drag and wheel leave the view alone', a.yaw === b.yaw && a.size === b.size && same(a.q, b.q), JSON.stringify([a, b]));
      check('the camera moved with the object and kept its offset', same(o1, o2), JSON.stringify([o1, o2]));
      await ev(() => { window.h1.remove(); delete window.view; });
    },
  },
  {
    // rig.follow(obj) used to exist but the next update put the old target back; the only ways to choose the target are the target option and the player's body
    name: 'a rig has no follow(): its target is the target option (read every frame) or the player body, and it moves when the option changes',
    url: '/tests/cameras/index.html',
    async run({ check, ev, frames }) {
      await ev(() => {
        window.a = new engine.scene.constructor(); window.b = new engine.scene.constructor(); window.b.position.set(40, 0, 25); window.pick = window.a;
        window.h1 = engine.cameras.add(rigs.followRig({ ground: 'none', smoothing: 1000, target: () => window.pick }), { priority: 10, blend: 0 });
      });
      await frames(3);
      const r1 = await ev(() => ({ onA: window.h1.rig.target === window.a, noFollow: typeof window.h1.rig.follow !== 'function' }));   // rig.follow is the followRig axes option (data); no follow() method may come back
      await ev(() => { window.pick = window.b; });
      await frames(3);
      const r2 = await ev(() => ({ onB: window.h1.rig.target === window.b, x: window.h1.rig.focus(new engine.scene.position.constructor()).x }));
      check('the rig follows the object its target option returns', r1.onA && r2.onB, JSON.stringify([r1, r2]));
      check('no public follow() is left on a rig (it was undone next frame)', r1.noFollow, JSON.stringify(r1));
      check('the view focus went to the new target', Math.abs(r2.x - 40) < 1, JSON.stringify(r2));
      await ev(() => { window.h1.remove(); delete window.a; delete window.b; delete window.pick; });
    },
  },
  {
    // shot --play showed the defaults of followRig(): the first session:start rebuilt the rig from the factory's options
    name: '[guard] a camera added before play keeps its options when play starts; a new game rebuilds it from the same options',
    url: '/tests/cameras/index.html?cam=first&preset=1',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const read = () => { const rig = engine.cameras.live().rig; return { kind: rig.kind, distance: rig.distance, pitch: rig.pitch, size: rig.size, ortho: !!engine.camera.isOrthographicCamera }; };
        await engine.session.newGame();
        engine.dev.step(0.1);
        const out = { play: read() };
        engine.cameras.live().rig.distance = 30;   // a change of the running rig is not the factory's options
        await engine.session.newGame();
        engine.dev.step(0.1);
        out.again = read();
        return out;
      });
      const want = o => o.kind === 'follow' && o.distance === 22 && o.pitch === 0.7 && o.size === 14 && o.ortho;
      check('play starts on the camera added before it', want(r.play), JSON.stringify(r));
      check('a new game builds the rig again from the same options', want(r.again), JSON.stringify(r));
    },
  },
  {
    // A first-person game's Continue came back facing the installed direction, silently, and a rig kept at boot pointed at a dead object after the load
    name: '[guard] Continue restores the first-person view of a named camera, on the same handle',
    url: '/tests/cameras/index.html?cam=first',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        engine.dev.step(0.1);
        const h = engine.cameras.live();
        const out = {}, rig = () => h.rig, view = () => [+rig().yaw.toFixed(3), +rig().pitch.toFixed(3)];
        rig().height = 2.5;   // not save data: starts over as installed
        rig().yaw = 1.2; rig().pitch = -0.4;
        engine.saves.save('view'); await engine.saves.flush();
        rig().yaw = -2; rig().pitch = 0.5;
        out.ok = await engine.session.load('view');
        engine.dev.step(0.1);
        out.live = engine.cameras.live() === h; out.view = view(); out.height = rig().height;
        const eul = new THREE.Euler().setFromQuaternion(engine.camera.quaternion, 'YXZ');   // the output camera is written by quaternion
        out.camYaw = +eul.y.toFixed(3); out.camPitch = +eul.x.toFixed(3);
        rig().yaw = 2;
        rig().pitch = 0.1;
        await engine.saves.load('view');   // quick load: session:start { kind: 'quick' } only announces; the camera rig is not rebuilt
        out.quick = view();
        await engine.session.newGame();
        out.fresh = view();
        // a save from before the view was saved: loads, no error
        const old = engine.saves.collect(); delete old.parts.cameras; delete old.versions.cameras;
        rig().yaw = 1;
        out.oldSave = await engine.saves.apply(old, 'old'); out.oldYaw = view()[0];
        // a game part writing the rig in its own load() keeps its write
        engine.saves.define('facing', { initial: { yaw: 0 }, save: () => ({ yaw: 0.7 }), load: d => { rig().yaw = d.yaw; } });
        engine.saves.save('view2'); await engine.saves.flush();
        await engine.session.load('view2');
        engine.dev.step(0.1);
        out.partWrite = view()[0];
        return out;
      });
      check('session.load: the handle stays the live camera', r.ok && r.live, JSON.stringify(r));
      check('session.load: yaw and pitch are the saved ones, on the rig and on the drawn camera', r.view[0] === 1.2 && r.view[1] === -0.4 && r.camYaw === 1.2 && r.camPitch === -0.4, JSON.stringify(r));
      check('session.load: the rest of the rig starts over as installed', r.height === 1.6, JSON.stringify(r));
      check('saves.load (quick load) restores the view too', r.quick[0] === 1.2 && r.quick[1] === -0.4, JSON.stringify(r));
      check("a save part's load() that writes the rig is not undone by the new playthrough", r.partWrite === 0.7, JSON.stringify(r));
      check('newGame goes back to the view right after the factory built it', r.fresh[0] === 0 && r.fresh[1] === 0, JSON.stringify(r));
      check('a save without the part loads and leaves the view alone', r.oldSave === true && r.oldYaw === 1, JSON.stringify(r));
    },
  },
  {
    name: 'camera switch: follow, first person and top-down by priority: the body shows or hides, the facing carries on, going back keeps the follow options, a bad rig is refused',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const P = engine.players.local.character, meshes = [];
        P.root.traverse(o => { if (o.isMesh) meshes.push(o); });
        const visible = () => meshes.length > 0 && meshes.every(m => engine.camera.layers.test(m.layers));
        const live = () => engine.cameras.live().rig, fov0 = engine.camera.fov;
        engine.dev.step(0.3);
        live().distance = 20; live().yaw = 1.1;
        const out = { kind0: live().kind, vis0: visible() };
        const fp = engine.cameras.add(rigs.firstPersonRig({ fov: 80, height: 1.7 }), { priority: 10, blend: 0 });
        engine.dev.step(0.3);
        out.kind1 = live().kind; out.vis1 = visible(); out.fov1 = engine.camera.fov;
        out.target1 = live().target === P.root; out.yaw1 = +live().yaw.toFixed(3);
        out.desc1 = engine.describe().camera.type;
        out.eye = +(engine.camera.position.y - P.position.y).toFixed(1);
        const td = engine.cameras.add(rigs.topDownRig(), { priority: 20, blend: 0 });
        engine.dev.step(0.3);
        out.kind2 = live().kind; out.vis2 = visible(); out.fov2 = engine.camera.fov === fov0;
        td.remove(); fp.remove();
        engine.dev.step(0.3);
        out.kind3 = live().kind; out.vis3 = visible(); out.fov3 = engine.camera.fov === fov0;
        out.distance3 = live().distance;
        out.yaw3 = +live().yaw.toFixed(3); out.fwdOk = Math.abs(engine.cameras.forward().x + Math.sin(1.1)) < 0.05;   // the follow camera eases toward its yaw
        const n = engine.cameras.list().length, was = engine.cameras.live();
        try { engine.cameras.add({ update() {} }); out.err = ''; } catch (e) { out.err = e.code; }
        out.stackKept = engine.cameras.list().length === n && engine.cameras.live() === was;
        return out;
      });
      check('start: follow, body visible', r.kind0 === 'follow' && r.vis0, JSON.stringify(r));
      check('first person on top: its target, the facing carried on, the new fov, the body hidden from the camera', r.kind1 === 'firstPerson' && r.target1 && r.yaw1 === 1.1 && r.fov1 === 80 && !r.vis1 && r.desc1 === 'firstPerson', JSON.stringify(r));
      check('eye height from the new options, 1.7', Math.abs(r.eye - 1.7) < 0.2, JSON.stringify(r));
      check('top-down on top: the body shows again, the base fov is back', r.kind2 === 'topDown' && r.vis2 && r.fov2, JSON.stringify(r));
      check('removing both: follow is live again, body visible, fov back, zoom distance still 20, facing carried on', r.kind3 === 'follow' && r.vis3 && r.fov3 && r.distance3 === 20 && r.yaw3 === 1.1 && r.fwdOk, JSON.stringify(r));
      check('a rig without a three camera is refused (camera-option) and the stack is unchanged', r.err === 'camera-option' && r.stackKept, JSON.stringify(r));
    },
  },
  {
    name: 'topDownRig start beyond the island (surface is -Infinity): no crash, the focus y falls back to 0',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        engine.ground.set({ height: x => x > 1000 ? -Infinity : 0, has: x => x <= 1000 });
        let err = null; try { engine.cameras.add(rigs.topDownRig({ start: { x: 2000, z: 0 } }), { priority: 10, blend: 0 }); engine.dev.step(0.1); } catch (e) { err = e.message; }
        const f = engine.camera.position;
        return { err, finite: [f.x, f.y, f.z].every(Number.isFinite) };
      });
      check('top-down start off the island: no error, the camera position is finite', r.err === null && r.finite, JSON.stringify(r));
    },
  },
  {
    name: 'orthographic fixed rig (size): a world point lands where expected on screen, removing it brings the perspective camera back',
    url: '/tests/cameras/index.html?cam=follow',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const errs = []; const oe = console.error; console.error = (...a) => { errs.push(a.join(' ')); oe(...a); };
        const home = engine.camera, V = home.position.constructor, out = {};
        let cam = home;
        const ndc = (x, y, z) => { cam.updateMatrixWorld(); return new V(x, y, z).applyMatrix4(cam.matrixWorldInverse).applyMatrix4(cam.projectionMatrix); };
        const h = engine.cameras.add(rigs.fixedRig({ position: [0, 10, 10], lookAt: [0, 0, 0], size: 10 }), { priority: 10, blend: 0 });
        engine.dev.step(0.1);
        cam = engine.camera;
        out.ortho = cam.isOrthographicCamera === true && cam !== home;
        const a = (cam.right - cam.left) / (cam.top - cam.bottom), p = ndc(2, 0, 0), up = ndc(0, 0, -3);
        out.x = +p.x.toFixed(3); out.wantX = +(2 / (5 * a)).toFixed(3);
        out.centre = Math.abs(ndc(0, 0, 0).x) < 1e-6 && Math.abs(ndc(0, 0, 0).y) < 1e-6;
        out.upY = +up.y.toFixed(3);   // 3 m farther from the camera along the ground is 3 * sin(45deg) up the screen: 2.12 / 5
        out.parallel = Math.abs(ndc(0, 0, 0).x - ndc(0, 0, 5).x) < 1e-6;   // no perspective: depth does not change the x position
        engine.dev.step(0.1);
        out.desc = engine.describe().camera.type;
        const custom = cam.clone();
        custom.position.x = 8; custom.zoom = 1.5;
        const cut = engine.cameras.add({ camera: custom }, { priority: 20, blend: .2 });
        engine.dev.step(.1);
        out.mid = engine.camera.position.x;
        engine.dev.step(.1);
        out.end = [engine.camera.position.x, engine.camera.zoom];
        cut.remove(); h.remove();
        engine.dev.step(0.1);
        out.back = engine.camera === home && home.isPerspectiveCamera === true;
        console.error = oe; out.errs = errs.length;
        return out;
      });
      check('a static orthographic shot keeps its target pose and zoom throughout a blend', Math.abs(r.mid - 4) < 1e-4 && r.end[0] === 8 && r.end[1] === 1.5, JSON.stringify(r));
      check('the orthographic camera is the output, the screen centre is on target', r.ortho && r.centre, JSON.stringify(r));
      check('world x=2 lands at ndc.x = 2/(size/2*aspect); 3 m farther along the ground moves 2.12/5 up the screen', Math.abs(r.x - r.wantX) < 2e-3 && Math.abs(r.upY - 0.424) < 2e-3, JSON.stringify(r));
      check('no perspective: depth does not change x; no console.error while rendering; removing it restores perspective', r.parallel && r.errs === 0 && r.back, JSON.stringify(r));
    },
  },
  {
    // the old cameraRig.set let go of the old rig before it knew the new one could be built: a caught typo left a first-person rig with no target and no mouse
    name: '[guard] cameras.add with a bad option keeps the live camera on its target; an auto cut shows the new shot at once; removing a fixed rig ends its blend',
    url: '/tests/cameras/index.html?cam=first',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        engine.dev.step(0.1);
        const out = {}, h0 = engine.cameras.live(), rig = h0.rig, had = rig.target, V = engine.camera.position.constructor;
        const code = f => { try { f(); return null; } catch (x) { return x.code; } };
        out.option = code(() => engine.cameras.add(rigs.followRig({ ground: 'sideways' }), { priority: 5 }));
        out.kept = engine.cameras.live() === h0 && h0.rig === rig && rig.target === had && !!had && engine.cameras.list().length === 1;
        const h = engine.cameras.add(rigs.fixedRig({ start: 'a', auto: 'nearest', hysteresis: 0, target: { position: new V(500, 0, 0) }, shots: {
          a: { position: [0, 5, 5], lookAt: [0, 0, 0] }, b: { position: [500, 5, 5], lookAt: [500, 0, 0] } } }), { priority: 10, blend: 0 });
        engine.dev.step(0.1);
        const fixed = h.rig;
        fixed.update(1, { input: engine.input, player: 'player', engine });
        out.shot = fixed.current;
        engine.dev.step(0.1);
        out.camX = Math.round(engine.camera.position.x);
        let done = false;
        fixed.blend('a', { seconds: 5 }).then(() => { done = true; });
        h.remove();
        engine.dev.step(0.05);   // the rig's exit() is the service's, on the frame after remove()
        await Promise.resolve(); await Promise.resolve();
        out.blendDone = done;
        return out;
      });
      check('the bad options are refused (camera-option), and the live camera still follows and listens', r.option === 'camera-option' && r.kept, JSON.stringify(r));
      check('the frame of an auto cut draws the new shot\'s projection', r.shot === 'b' && r.camX === 500, JSON.stringify(r));
      check('await blend() ends when the camera is removed', r.blendDone, JSON.stringify(r));
    },
  },
  {
    name: '[guard] firstPersonRig headBob defaults to 0 (off), pauses while airborne or swimming, and decays to 0 when turned off',
    url: '/tests/cameras/index.html?cam=first',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        engine.dev.step(0.1);
        const rig = engine.cameras.live().rig, P = engine.players.local.character, out = { defBob: rig.headBob, defFreq: rig.bobFrequency };
        const ctx = { input: engine.input, player: 'player', engine };
        const stepMove = n => { for (let i = 0; i < n; i++) { P.root.position.z -= 0.1; rig.update(1 / 60, ctx); } };
        stepMove(15);
        out.offAmp = rig._bobAmp;
        rig.headBob = 0.04; P.state = 'walk';
        stepMove(20);
        out.walkAmp = rig._bobAmp;
        P.state = 'jump';
        stepMove(30);
        out.airAmp = rig._bobAmp;
        P.state = 'walk';
        stepMove(20);
        rig.headBob = 0;
        stepMove(30);
        out.zeroedAmp = rig._bobAmp;
        // pointerdown with buttons=0 (window activation click) must not throw InvalidStateError even without stubbing setPointerCapture
        let ptrErr = null;
        try { engine.renderer.domElement.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'mouse', button: 0, buttons: 0 })); }
        catch (e) { ptrErr = String(e); }
        out.ptrErr = ptrErr;
        return out;
      });
      check('headBob defaults to 0 and bobFrequency to 0.4', r.defBob === 0 && r.defFreq === 0.4 && r.offAmp === 0, JSON.stringify(r));
      check('walking with headBob > 0 builds amplitude, airborne decays it, and setting headBob = 0 decays it back', r.walkAmp > 0.02 && r.airAmp < 0.003 && r.zeroedAmp < 0.003, JSON.stringify(r));
      check('pointerdown with buttons=0 never throws InvalidStateError', r.ptrErr === null, JSON.stringify(r));
    },
  },
  {
    // the engine tells the rig when its body is placed: a game that teleports the player never has to say anything to the camera
    name: 'a teleported player: the follow rig is at the new place on the next frame',
    url: '/tests/city/index.html',
    async run({ check, ev, frames }) {
      await frames(10);
      const r = await ev(() => {
        const P = engine.players.local.character, cam = () => engine.camera.position, home = cam().clone();
        const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
        const far = { x: P.root.position.x + 120, z: P.root.position.z };
        engine.ops.allow(() => P.placeAt(far)); engine.dev.step(1 / 60);
        const after = cam().clone();
        return { moved: dist(home, after), toPlayer: dist(after, P.root.position) };
      });
      check('one frame after placeAt the camera is near the player, not 120 m away', r.moved > 100 && r.toPlayer < 25, JSON.stringify(r));
    },
  },
];
