// Batch-3 group B specs (same format as the other files here): vehicle, character controller, navmesh, animation state machine, camera override warning.
export const specs = [
  {
    name: 'Vehicle (Rapier vehicle controller)',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const parked = await ev(() => {
        engine.dev.halt();
        const car = window.car, p = engine.players.local.character, seatId = `${car.id}/seat`;
        const st = { render: false, describe: false };
        engine.dev.step(2, st);
        const c0 = car.body.translation();
        p.placeAt({ x: c0.x, z: c0.z + 2.5 });
        p.velocity.set(0, 0);
        engine.cameras.live().rig.yaw = 0;   // walk toward -Z into the parked car's nose
        engine.dev.step(0.1, st);
        engine.input.autopilot = { x: 0, y: 1, speed: 1 };
        for (let i = 0; i < 60; i++) engine.dev.step(1 / 60, st);
        const cMid = car.body.translation();
        const midDisp = Math.hypot(cMid.x - c0.x, cMid.z - c0.z);
        engine.input.autopilot = null;
        for (let i = 0; i < 240; i++) engine.dev.step(1 / 60, st);
        const c1 = car.body.translation(), lv = car.body.linvel();
        const prompt = engine.interactions.current?.id === seatId;
        p.placeAt({ x: 0, z: 0 });
        p.velocity.set(0, 0);
        return {
          coast: Math.hypot(c1.x - c0.x, c1.z - c0.z) - midDisp,
          endVel: Math.hypot(lv.x, lv.z),
          prompt,
          driver: car.driver,
        };
      });
      // F-005 regression: a freshly spawned parked vehicle must brake when bumped instead of rolling out of boarding range
      check('freshly spawned parked car brakes after bump and keeps seat interaction reachable', parked.driver === null && parked.coast < 0.5 && parked.endVel < 0.05 && parked.prompt, JSON.stringify(parked));

      const r = await ev(() => {
        const car = window.car;
        engine.dev.step(1);
        const y = car.object.position.y, z0 = car.object.position.z, x0 = car.object.position.x;
        car.drive(1, 0, 0); engine.dev.step(3);
        const fwd = car.object.position.z - z0, side = Math.abs(car.object.position.x - x0), speed = car.speed;
        car.drive(0, 0, 1); engine.dev.step(3);
        return { y, fwd, side, speed, stopped: Math.abs(car.speed) < 0.5, native: !!car.controller && !!car.body };
      });
      check('car rests on the ground (y > 0)', r.y > 0, r.y);
      check('throttle for 3 s moves it more than 5 m forward (nose is +Z)', r.fwd > 5 && r.side < 1, JSON.stringify(r));
      check('speed is positive and the car stops after braking', r.speed > 1 && r.stopped, JSON.stringify(r));
      check('exposes native objects controller / body', r.native);

      const t = await ev(() => {
        const p = engine.players.local.character, car = window.car;
        const before = p.position.distanceTo(car.object.position);
        p.placeAt({ x: car.object.position.x + 2.5, z: car.object.position.z });
        engine.dev.step(0.1);
        const prompt = engine.interactions.current?.id === `${car.id}/seat`;   // the get-in interaction is the vehicle's seat record (rigid/Vehicles.js vehicleSeatPart), not the car's object
        p.enter(car);
        engine.dev.step(0.1);
        const inCar = { state: p.state, cam: engine.cameras.live().rig.target === car.object, dist: engine.cameras.live().rig.distance, hidden: !p.root.visible,
          desc: engine.describe().player.vehicle, seat: p.position.distanceTo(car.seatPosition()) };
        engine.input.autopilot = { x: 0.6, y: 1 };    // driving: autopilot stands in for the arrow keys
        const z0 = car.object.position.z, x0 = car.object.position.x; engine.dev.step(2);
        const steered = { dz: car.object.position.z - z0, dx: car.object.position.x - x0 };
        engine.input.autopilot = null;
        engine.dev.step(2);
        p.exit(); engine.dev.step(0.1);
        return { before, prompt, inCar, steered, out: { state: p.state, cam: engine.cameras.live().rig.target === p.root, dist: engine.cameras.live().rig.distance, visible: p.root.visible, driver: car.driver } };
      });
      check('an enter-vehicle interaction appears next to the car', t.prompt);
      check('after enter: camera follows the car, state is drive, character is hidden', t.inCar.state === 'drive' && t.inCar.cam && t.inCar.hidden && t.inCar.dist === 16, JSON.stringify(t.inCar));
      check('while driving the player sits at the seat position and describe reports vehicle speed', t.inCar.seat < 0.5 && t.inCar.desc && 'speed' in t.inCar.desc, JSON.stringify(t.inCar));
      check('driving: moves forward and turns right (right = -X)', t.steered.dz > 1 && t.steered.dx < -0.2, JSON.stringify(t.steered));
      check('after exit: camera returns to the character, distance restored, character visible', t.out.state === 'idle' && t.out.cam && t.out.dist === 13 && t.out.visible && !t.out.driver, JSON.stringify(t.out));
    },
  },
  {
    name: 'Character controller mover: rapier (steps)',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const p = engine.players.local.character;
        engine.cameras.live().rig.yaw = -Math.PI / 2;            // camera forward = +X
        const walk = (x, z) => { p.placeAt({ x, z }); p.velocity.set(0, 0); engine.dev.step(0.2); engine.input.autopilot = { x: 0, y: 1, speed: 3 }; engine.dev.step(2.5); engine.input.autopilot = null; return { x: p.position.x, y: p.position.y }; };
        return { name: p.mover.name, ctl: !!p.mover.controller, low: walk(2, 0), high: walk(2, 10) };
      });
      check('player uses the rapier mover and exposes mover.controller', r.name === 'rapier' && r.ctl, JSON.stringify(r));
      check('can walk up a 0.4 m step', r.low.y > 0.35 && r.low.x > 6.5, JSON.stringify(r.low));
      check('cannot climb a 1 m step', r.high.y < 0.1 && r.high.x < 6.2, JSON.stringify(r.high));
      const j = await ev(() => {
        const p = engine.players.local.character; p.placeAt({ x: 0, z: -6 }); engine.dev.step(0.3);
        const y0 = p.position.y; p.jump(); let top = y0;
        for (let i = 0; i < 30; i++) { engine.dev.step(1 / 30); top = Math.max(top, p.position.y); }
        engine.dev.step(1);
        return { up: top - y0, grounded: p.grounded };
      });
      check('rapier mover can jump and land', j.up > 1 && j.grounded, JSON.stringify(j));
    },
  },
  {
    name: 'Mover simple (default) and steps',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const p = engine.players.local.character;
        engine.cameras.live().rig.yaw = -Math.PI / 2;
        const walk = (x, z) => { p.placeAt({ x, z }); engine.dev.step(0.2); engine.input.autopilot = { x: 0, y: 1, speed: 3 }; engine.dev.step(2.5); engine.input.autopilot = null; return { x: p.position.x, y: p.position.y }; };
        return { name: p.mover.name, low: walk(2, 0), high: walk(2, 10) };
      });
      check('default mover is auto: it names the backend that walks now', r.name === 'simple' || r.name === 'rapier', r.name);
      check('simple: climbs a 0.4 m step, not a 1 m one', r.low.y > 0.35 && r.high.y < 0.1 && r.high.x < 6.2, JSON.stringify(r));
    },
  },
  {
    name: 'Animation state machine Animator',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const model = window.makeRig(); engine.add(model);
        const anim = engine.assets.animate(model, {
          states: { idle: { clip: 'Idle' }, walk: { clip: 'Walk' }, move: { blend: [{ clip: 'Walk', at: 1.5 }, { clip: 'Run', at: 6 }] }, wave: { clip: 'Wave', loop: false, then: 'idle', lock: true } },
        });
        const w = n => anim.actions.get(n)?.getEffectiveWeight() ?? 0;
        anim.go('idle'); engine.dev.step(0.1);
        anim.go('walk'); engine.dev.step(0.1);
        const mid = { idle: w('Idle'), walk: w('Walk') };
        engine.dev.step(0.2);
        const after = { idle: w('Idle'), walk: w('Walk'), sum: w('Idle') + w('Walk') };
        anim.set('speed', 3); anim.go('move'); engine.dev.step(0.4);
        const blend = { walk: w('Walk'), run: w('Run'), sum: w('Walk') + w('Run') };
        const ends = []; const sub = engine.events.on('anim:end', d => ends.push(d.state));
        anim.action('wave'); engine.dev.step(0.1);
        const blocked = (anim.go('idle'), anim.state);
        engine.dev.step(1.2);
        sub.remove();
        const back = anim.state;
        return { mid, after, blend, blocked, back, ends };
      });
      check('go(walk): both actions have weight mid-transition', r.mid.idle > 0 && r.mid.walk > 0, JSON.stringify(r.mid));
      check('go(walk): after 0.25 s weights sum to 1 and only walk remains', Math.abs(r.after.sum - 1) < 1e-6 && r.after.walk > 0.999, JSON.stringify(r.after));
      check('blend tree at speed=3: Walk and Run both have weight', r.blend.walk > 0 && r.blend.run > 0 && Math.abs(r.blend.sum - 1) < 1e-6, JSON.stringify(r.blend));
      check('one-shot action with lock: go() does not interrupt it while playing', r.blocked === 'wave');
      check('a one-shot action emits anim:end when done and returns to then', r.back === 'idle' && r.ends.includes('wave'), JSON.stringify(r));
      const c = await ev(() => {
        const p = engine.players.add({ body: { spawn: { x: 0, z: 4 }, model: window.makeRig(), clips: { walk: 'Walk', run: 'Run' } } }).character;
        engine.dev.step(0.5);
        const idle = p.anim.state;
        p.playAction('Wave'); engine.dev.step(0.1);
        const acting = p.anim.state;
        engine.dev.step(1.5);
        return { idle, acting, back: p.anim.state };
      });
      check('character with model: idle, playAction, back to the previous state', c.idle === 'idle' && c.acting === 'Wave' && c.back === 'idle', JSON.stringify(c));
    },
  },
  {
    name: 'Navmesh (Recast)',
    url: '/tests/nav/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pathNow = async (E, a, b, o = {}) => { let r; E.characters.findPath(a, b, (path, status) => { r = { path, status }; }, o); for (let i = 0; i < 2000 && !r; i++) E.dev.step(1 / 60, { render: false, describe: false }); return o.detailed ? r : r?.path; };
        engine.dev.halt();
        const len = p => p ? p.reduce((s, q, i) => i ? s + Math.hypot(q.x - p[i - 1].x, q.z - p[i - 1].z) : 0, 0) : 0;
        const path = await pathNow(engine, { x: 4, z: -5 }, { x: 4, z: 5 });
        const native = !!(engine.nav.navMesh && engine.nav.query && engine.nav.tileCache && engine.nav.helper) && engine.nav.crowd === null;
        // block the right-hand gap
        const wall = engine.colliders.add({ shape: 'box', position: { x: 16, z: 0 }, size: [9, 3, 2] });
        engine.dev.step(0.1);
        const blocked = await pathNow(engine, { x: 4, z: -5 }, { x: 4, z: 5 });
        wall.remove(); engine.dev.step(0.1);
        const reopened = await pathNow(engine, { x: 4, z: -5 }, { x: 4, z: 5 });
        return { ready: engine.nav.ready, native, path, len: len(path), blocked, reopenedMaxX: reopened && Math.max(...reopened.map(q => q.x)) };
      });
      check('navmesh is built and exposes native objects', r.ready && r.native, JSON.stringify(r));
      check('around the wall: path goes through the right-hand gap', r.path && r.len > 20 && Math.max(...r.path.map(q => q.x)) > 12, JSON.stringify(r.path));
      check('after collision.addBox blocks the right gap the path goes left', r.blocked && Math.min(...r.blocked.map(q => q.x)) < -12, JSON.stringify(r.blocked));
      check('after the obstacle is removed the path goes right again', r.reopenedMaxX > 12, r.reopenedMaxX);
      const n = await ev(() => {
        const npc = engine.characters.npcs.get('信使');
        engine.dev.step(30);
        return { d: Math.hypot(npc.position.x - 4, npc.position.z - 5), side: npc.position.z };
      });
      check('NPC paths through the shared entry point and reaches its schedule spot around the wall within 30 s', n.d < 1.5, JSON.stringify(n));
      const a = await ev(async () => {
        const pathNow = async (E, a, b, o = {}) => { let r; E.characters.findPath(a, b, (path, status) => { r = { path, status }; }, o); for (let i = 0; i < 2000 && !r; i++) E.dev.step(1 / 60, { render: false, describe: false }); return o.detailed ? r : r?.path; };
        engine.nav._dispose();
        const p = await pathNow(engine, { x: 4, z: -5 }, { x: 4, z: 5 });
        return { ready: engine.nav.ready, ok: !!p && p.length > 1 };
      });
      check('after disposing the navmesh it falls back to A* and still finds a path', !a.ready && a.ok, JSON.stringify(a));
    },
  },
  {
    name: '[guard] Camera: a direct camera.position edit takes the camera (the rig stops, one warning), engine.view.manual hands it back',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const during = await __t.warns(() => {
          engine.dev.halt(); engine.dev.step(0.1);
          globalThis.__cam = engine.view.manual('camera'); engine.camera.position.x += 5; engine.dev.step(0.1); globalThis.__cam?.remove(); engine.dev.step(0.1);
        });
        let x = 0, by = '';
        const after = await __t.warns(() => {
          engine.camera.position.x += 5; engine.dev.step(0.1); engine.camera.position.x += 5; x = engine.camera.position.x; engine.dev.step(0.1);
          by = engine.describe().owned.camera.writer; globalThis.__holder = engine.cameras.live()?.owner ?? null;
        });
        const stays = engine.camera.position.x === x;
        engine.view.manual('camera', false); engine.dev.step(0.1);
        const m = engine.view.manual('camera'); const mHolder = engine.cameras.live()?.owner ?? null; m.remove(); const freed = engine.cameras.live()?.owner ?? null;
        const w = [...during.warns, ...after.warns].filter(w => w.includes('camera was changed outside'));
        return { clean: during.warns.length, n: w.length, takeover: w.every(t => t.includes('engine.cameras.add(shotRig(') && !t.includes("engine.view.manual('camera')")), stays, by,
          nudgeHint: w.length > 0 && w.every(t => t.includes('onRender') && t.includes('recipe 07')),
          back: engine.describe().owned.camera.writer, moved: engine.camera.position.x !== x, holder: globalThis.__holder, mHolder, freed };
      });
      check('no warning when the camera is edited during an override', r.clean === 0, JSON.stringify(r));
      check('direct camera.position edit: exactly 1 warning, the rig stops (the value stays), describe().owned says so', r.n === 1 && r.stays && /yielded/.test(r.by), JSON.stringify(r));
      // the warning's takeover is the one canonical form, a shotRig camera (the hand-back for the yielded camera stays engine.view.manual('camera', false))
      check("the warning names engine.cameras.add(shotRig(...)) as the takeover", r.takeover, JSON.stringify(r));
      check('engine.view.manual(camera, false) hands it back: the rig places the camera again', r.back === 'engine' && r.moved, JSON.stringify(r));
      // guard: one camera state. A direct write and engine.view.manual are manual entries of the camera stack (cameras.live().owner names them); remove() frees the camera
      check('[guard] direct write / engine.view.manual(camera) show as the live manual camera; hand-back clears it', r.holder === 'manual:three' && r.mHolder === 'manual:game' && r.freed === null, JSON.stringify(r));
      check('the warning names the nudge path (screen shake keeps the rig driving)', r.nudgeHint, JSON.stringify(r));
    },
  },
  {
    // The one additive path for a value the engine drives every frame (recipe 07 "Screen shake"): nudge it in onRender 'before', put it back in 'after'.
    // Why a guard: the owned check runs in the rig's frame hook, so the put-back must land before it; if hooks ever moved, every game's shake would take the camera.
    name: '[guard] Camera nudge: an offset added in onRender before and put back after is drawn, keeps the rig driving, and warns nothing',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt(); engine.view.manual('camera', false); engine.dev.step(0.1);
        const T = engine.camera.position.constructor, saved = new T(), drawn = [], rig = [];
        const res = await __t.warns(() => {
          const a = engine.onRender(({ camera }) => { saved.copy(camera.position); rig.push(camera.position.y); camera.position.y += 0.3; drawn.push(camera.position.y); });
          const b = engine.onRender(({ camera }) => { camera.position.copy(saved); }, { when: 'after' });
          for (let i = 0; i < 5; i++) engine.dev.step(0.1);
          a.remove(); b.remove(); engine.dev.step(0.1);
        });
        return { warns: res.warns.filter(w => w.includes('camera was changed outside')).length, writer: engine.describe().owned.camera.writer,
          offset: drawn.every((y, i) => Math.abs(y - rig[i] - 0.3) < 1e-9), frames: drawn.length };
      });
      check('the offset was there while the frame drew', r.offset && r.frames >= 5, JSON.stringify(r));
      check('no takeover warning, the engine still writes the camera', r.warns === 0 && r.writer === 'engine', JSON.stringify(r));
    },
  },
  // ---------- Seams (review 6.8): vehicle saves, brake key, rigid-body shadows, fixed camera interrupting a blend, nav version, entity growth ----------
  {
    name: 'B 接缝：玩家存档带载具、刹车独立按键、刚体不改投影设置',
    url: '/tests/vehicle/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const p = engine.players.local.character, car = window.car;
        p.placeAt({ x: car.object.position.x + 2.5, z: car.object.position.z }); engine.dev.step(0.1);
        engine.saves.save('b-walk');
        p.enter(car); engine.dev.step(0.2);
        engine.saves.save('b-drive');
        await engine.saves.load('b-walk'); engine.dev.step(0.2);
        const walk = { vehicle: !!p.vehicle, visible: p.root.visible, seat: p.position.distanceTo(car.seatPosition()) };
        await engine.saves.load('b-drive'); engine.dev.step(0.1);
        const drive = { vehicle: p.vehicle === car };
        p.exit(); engine.dev.step(0.1);
        const keys = { brake: engine.input.keysOf('brake'), jump: engine.input.keysOf('jump') };
        const m = new __threedogThree.Mesh(new __threedogThree.BoxGeometry(1, 1, 1), new __threedogThree.MeshBasicMaterial());
        m.position.set(0, 3, 0);
        const e = engine.rigid.add(m, { mass: 1 }), shadow = m.castShadow || m.receiveShadow;
        e.remove(); engine.remove(m);
        return { walk, drive, keys, shadow };
      });
      check('loading an on-foot save while driving: exits the car first, not pulled back to the seat', !r.walk.vehicle && r.walk.visible && r.walk.seat > 1, JSON.stringify(r.walk));
      check('loading a driving save: back in the car', r.drive.vehicle);
      check('brake is a separate action and does not compete with jump for Space', r.keys.brake.length > 0 && !r.keys.brake.includes('Space') && r.keys.jump.includes('Space'), JSON.stringify(r.keys));
      check('rigid.add does not force the model to cast/receive shadows', r.shadow === false);
    },
  },
  {
    name: 'B 接缝：固定机位 cut 打断 blend 时 Promise 照样完成',
    url: '/tests/cameras/index.html?cam=fixed',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const rig = engine.cameras.live().rig;
        let done = false;
        rig.blend('east', { seconds: 5 }).then(() => { done = true; });
        engine.dev.step(0.2);
        rig.cut('north');
        for (let i = 0; i < 5; i++) await Promise.resolve();
        return { done, shot: rig.current };
      });
      check('cut during a blend: await blend() does not hang', r.done && r.shot === 'north', JSON.stringify(r));
    },
  },
  {
    name: 'B 接缝：导航网格版本号（重建后 NPC 重新加群体代理）',
    url: '/tests/nav/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const v0 = engine.nav.version;
        engine.nav._dispose();
        return { v0, v1: engine.nav.version, ready: engine.nav.ready, helper: engine.nav.helper };
      });
      check('after dispose version is +1 and helper is removed', r.v1 === r.v0 + 1 && !r.ready && r.helper === null, JSON.stringify(r));
    },
  },
  {
    name: 'B 接缝：NPC 删除彻底释放',
    url: '/tests/placeables/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const npc = engine.characters.npcs.add({ name: 'b路人', position: { x: 2, z: 2 } });
        engine.dev.step(1 / 60, { render: false });   // the NPC model is world presentation: nearby ones are built on the next fixed step
        const root = npc.root, geo = root?.children[0]?.children[0]?.geometry ?? null;
        let disposed = false; geo?.addEventListener('dispose', () => { disposed = true; });
        npc.remove();
        const gone = !!root && !root.parent && !engine.world.get(npc.id);
        const result = engine.ops.allow(() => {
          const w = engine.world;
          w.add({ id: npc.id, kind: 'parcel', position: [1, 0, 1] }, { save: false });
          npc.setBehavior('wander'); npc.placeAt([3, 0, 1]); npc.remove();
          const parcel = w.get(npc.id);
          const safe = !npc.data && parcel?.kind === 'parcel' && !parcel.behavior && parcel.position.x === 1;
          if (parcel) w.remove(npc.id);
          const fresh = engine.characters.npcs.add({ id: npc.id, name: 'replacement', position: [2, 0, 2] });
          const connected = npc.data === fresh.data && npc.name === 'replacement';
          fresh.remove();
          return { safe, connected };
        });
        return { ...result, built: !!root, gone, disposed: !geo || disposed };
      });
      check('an old NPC handle ignores a different kind but follows an NPC restored with its id', r.safe && r.connected, JSON.stringify(r));
      check('npc.remove: record deleted, model removed from the scene, geometry disposed', r.built && r.gone && r.disposed, JSON.stringify(r));
    },
  },
];
