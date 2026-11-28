// Guard specs for gameplay, multi-floor placement, multi-actor semantics, and Rapier physics fixes.
const PAGE = '/tests/threads/';

const twoFloors = `(THREE => {
  const g = new THREE.Group();
  const part = (geo, name, x, y) => { const p = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ name })); p.position.set(x, y, 0); g.add(p); };
  part(new THREE.PlaneGeometry(40, 30).rotateX(-Math.PI / 2), 'grass', 0, 0);
  part(new THREE.PlaneGeometry(14, 14).rotateX(-Math.PI / 2), 'wood', 10, 4);
  return g;
})`;

export const specs = [
  {
    name: '[guard] gameplay-fixes: multi-floor box & circle static colliders use floor height and refit on floor / offsetY change',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async scene => {
        const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
        const E = mk(T.createEngine, 'gf-floors');
        E.use(T.world(), T.collision(), T.content(), T.level({ scene: eval(scene)(THREE) }));
        await E.start(); E.haltLoop();
        const steps = async n => { for (let i = 0; i < n; i++) { E.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 0)); } };
        E.assets.manifest({
          name: 'gf',
          models: {
            crate: () => { const m = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial()); m.position.y = 1; return m; },
            pillar: () => { const m = new THREE.Mesh(new THREE.CylinderGeometry(0.8, 0.8, 2, 12), new THREE.MeshStandardMaterial()); m.position.y = 1; return m; },
          },
        });
        E.content.load({
          props: [
            { id: 'up-box', model: 'crate', x: 8, z: 0, floor: 4, collide: 'box' },
            { id: 'up-cyl', model: 'pillar', x: 12, z: 0, floor: 4, collide: 'circle' },
            { id: 'low-cyl', model: 'pillar', x: -6, z: 0, collide: 'circle' },
          ],
        });
        for (let i = 0; i < 40 && (!E.world.view('up-box') || !E.world.view('up-cyl') || !E.world.view('low-cyl')); i++) await steps(1);
        const out = {
          upBoxAt4: E.collision.walkableAt(8, 0, 0.4, 4),
          upBoxAt0: E.collision.walkableAt(8, 0, 0.4, 0),
          upCylAt4: E.collision.walkableAt(12, 0, 0.4, 4),
          upCylAt0: E.collision.walkableAt(12, 0, 0.4, 0),
          lowCylAt0: E.collision.walkableAt(-6, 0, 0.4, 0),
        };
        // Changing floor or offsetY on the record triggers refit on the next frame
        E.ops.allow(() => E.world.set('up-box', { floor: 0 }));
        await steps(2);
        out.movedDownAt0 = E.collision.walkableAt(8, 0, 0.4, 0);
        out.movedDownAt4 = E.collision.walkableAt(8, 0, 0.4, 4);
        E.ops.allow(() => E.world.set('up-box', { offsetY: 4 }));
        await steps(2);
        out.liftedAt0 = E.collision.walkableAt(8, 0, 0.4, 0);
        out.liftedAt4 = E.collision.walkableAt(8, 0, 0.4, 4);
        E.dispose();
        return out;
      }, twoFloors);
      check('upper-floor box blocks at y=4 and stays clear underneath at y=0', !r.upBoxAt4 && r.upBoxAt0, JSON.stringify(r));
      check('upper-floor circle prop blocks at y=4 and stays clear underneath at y=0', !r.upCylAt4 && r.upCylAt0, JSON.stringify(r));
      check('ground circle prop still blocks at y=0', !r.lowCylAt0, JSON.stringify(r));
      check('changing floor refits the collider to the new floor', !r.movedDownAt0 && r.movedDownAt4, JSON.stringify(r));
      check('changing offsetY refits the collider height', r.liftedAt0 && !r.liftedAt4, JSON.stringify(r));
    },
  },
  {
    name: '[guard] gameplay-fixes: P2 rapier capsule disables on vehicle enter and P2 gets vehicle brake context',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
        const E = mk(T.createEngine, 'gf-veh');
        E.use(T.world(), T.collision(), T.rigid(), T.characters({ npcs: false }));
        E.input.bind(T.presets.bindings.brake);
        await E.start(); E.haltLoop();
        const seat2 = E.input.seat({ keys: { moveForward: ['KeyI'], moveBack: ['KeyK'], moveLeft: ['KeyJ'], moveRight: ['KeyL'], brake: ['KeyM'] } });
        E.characters.addPlayer({ id: 'player', control: 'camera', spawn: [0, 0, 0] });
        const p2 = E.characters.addPlayer({ id: 'p2', control: 'camera', input: seat2, mover: 'rapier', spawn: [4, 0, 0] });
        for (let i = 0; i < 6; i++) E.step(1 / 60, { render: false, describe: false });
        const beforeEnabled = p2.mover.collider?.isEnabled();
        const carMesh = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.8, 3.6), new THREE.MeshBasicMaterial());
        carMesh.position.set(8, 0.6, 0);
        E.add(carMesh);
        const car = E.rigid.addWheeled(carMesh, {
          id: 'gf-car',
          wheels: [
            { position: [-0.8, -0.3, 1.2], radius: 0.35, steer: true, drive: true },
            { position: [0.8, -0.3, 1.2], radius: 0.35, steer: true, drive: true },
            { position: [-0.8, -0.3, -1.2], radius: 0.35, drive: true },
            { position: [0.8, -0.3, -1.2], radius: 0.35, drive: true },
          ],
        });
        p2.enter(car);
        const duringEnabled = p2.mover.collider?.isEnabled();
        E.input._keyDown('KeyM', 'keyboard');
        E.step(1 / 60, { render: false, describe: false });
        const p2BrakeDown = seat2.down('brake');
        p2.exit({ force: true });
        for (let i = 0; i < 6; i++) E.step(1 / 60, { render: false, describe: false });
        const p2BrakeAfterExit = seat2.down('brake');
        E.input._keyUp('KeyM');
        const afterEnabled = p2.mover.collider?.isEnabled();
        E.dispose();
        return { beforeEnabled, duringEnabled, afterEnabled, p2BrakeDown, p2BrakeAfterExit };
      });
      check('P2 rapier capsule is enabled on foot, disabled while seated, and re-enabled after exit', r.beforeEnabled === true && r.duringEnabled === false && r.afterEnabled === true, JSON.stringify(r));
      check('P2 entering a vehicle pushes the vehicle context so seat brake works and restores it on exit', r.p2BrakeDown === true && r.p2BrakeAfterExit === false, JSON.stringify(r));
    },
  },
  {
    name: '[guard] gameplay-fixes: multi-actor owed quest rewards, NPC approach walker, seat hold prompt isolation, and template interact ctx / failure propagation',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
        const E = mk(T.createEngine, 'gf-actors');
        E.use(
          T.world(), T.collision(), T.characters({ npcs: false }), T.inventory({ capacity: 1 }),
          T.quests({ checkInterval: 0.05, notify: false }),
          T.interactions({ pick: 'nearest', radius: 3 }),
          T.content(),
        );
        E.input.bind(T.presets.bindings.interact);
        await E.start(); E.haltLoop();
        const out = {};

        // 1. Quest owed reward stays tied to the actor who completed it, across save/load
        E.inventory.define('gem', { name: 'Gem', stack: 1 });
        E.ops.allow(() => {
          E.inventory.container('p2', { capacity: 1 }).add('gem', 1);   // fill p2's 1-slot bag; player's bag is empty
          E.quests.define('q-owed', {
            title: 'Owed',
            steps: [{ id: 's1', text: 'go', done: () => false }],
            reward: () => E.content.run({ give: { gem: 1 } }),
          });
          E.quests.start('q-owed');
        });
        E.ops.define('test.finish', { run: e => e.quests.advance('q-owed') });
        E.ops.run('test.finish', {}, { actor: 'p2' });
        await E.saves.save('gf-owed');
        await E.saves.load('gf-owed');
        E.haltLoop();
        // Check while p2 is still full: player's empty bag must NOT receive p2's owed gem
        E.quests.check();
        out.beforeFree = { player: E.inventory.of('player').count('gem'), p2: E.inventory.of('p2').count('gem') };
        E.ops.allow(() => E.inventory.of('p2').remove('gem', 1));
        E.quests.check();
        out.afterFree = { player: E.inventory.of('player').count('gem'), p2: E.inventory.of('p2').count('gem') };
        await E.saves.remove('gf-owed');

        // 2. Interactions: NPC character (non-player, non-seat) can use approach: true
        const npc = new T.Character(E, { id: 'npc-walker' });
        E.add(npc.root);
        npc.placeAt([0, 0, 0]);
        E.control.resolveWith(id => (id === 'npc-walker' ? npc : null));
        E.ops.allow(() => E.world.add({ id: 'npc-walker', kind: 'npc', position: [0, 0, 0] }, { save: false }));
        const target = new THREE.Object3D(); target.position.set(4, 0, 0); E.add(target);
        let npcUsed = null;
        E.interactions.add(target, { id: 'far-switch', label: 'Flip', radius: Infinity, approach: true, onUse: (_, { actor }) => { npcUsed = actor; return 'flipped'; } });
        const appRes = E.ops.run('interaction.use', { id: 'far-switch' }, { actor: 'npc-walker' });
        out.npcApproach = appRes.ok ? 'ok' : appRes.code;
        if (appRes.value?.approaching) appRes.value.approaching.remove();

        // 3. Interactions: seat hold progress does not leak onto engine.actor's prompt (needs UI enabled so ui.get('prompt') is live)
        const U = T.createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'gf-hold-ui' });
        U.use(T.world(), T.collision(), T.characters({ npcs: false }), T.interactions({ pick: 'nearest', radius: 3 }));
        U.input.bind(T.presets.bindings.interact);
        let lastProgress = -1;
        U.ui.set('prompt', () => ({ show(d) { lastProgress = d?.progress ?? 0; }, update(d) { lastProgress = d?.progress ?? 0; }, hide() {}, dispose() {} }));
        await U.start(); U.haltLoop();
        const seat2 = U.input.seat({ keys: { interact: ['KeyF'] } });
        U.characters.addPlayer({ id: 'player', control: 'camera', spawn: [10, 0, 0] });
        U.characters.addPlayer({ id: 'p2', control: 'camera', input: seat2, spawn: [10, 0, 0] });
        const holdObj = new THREE.Object3D(); holdObj.position.set(10.5, 0, 0); U.add(holdObj);
        U.interactions.add(holdObj, { id: 'hold-box', label: 'Hold', hold: 1, onUse: () => 'held' });
        U.input._keyDown('KeyF', 'keyboard');
        for (let i = 0; i < 15; i++) U.step(1 / 60, { render: false, describe: false });
        const seatHoldActive = U.interactions.holding?.id === 'hold-box' && U.interactions.holding.progress > 0;
        U.interactions._update();
        out.seatHoldActive = seatHoldActive;
        out.seatHoldProgressOnP1Prompt = lastProgress;
        U.input._keyUp('KeyF');
        U.dispose();

        // 4. Template interact passes { actor } to label / enabled and propagates op failure
        E.characters.addPlayer({ id: 'player', control: 'camera', spawn: [10, 0, 0] });
        E.characters.addPlayer({ id: 'p2', control: 'camera', spawn: [10, 0, 0] });
        const labels = [];
        E.assets.manifest({ name: 'gft', models: { box: () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()) } });
        E.ops.define('tpl.fail', { can: () => 'locked', run: () => 'never' });
        E.content.load({
          templates: {
            lockbox: {
              model: 'box',
              interact: {
                label: (rec, e, ctx) => { labels.push(ctx?.actor); return 'box:' + ctx?.actor; },
                enabled: (rec, e, ctx) => ctx?.actor === 'p2',
                op: 'tpl.fail',
              },
            },
          },
          props: [{ id: 'lb-1', template: 'lockbox', x: 10.5, z: 0.5 }],
        });
        for (let i = 0; i < 40 && !E.world.view('lb-1'); i++) { E.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 0)); }
        const asP1 = E.ops.run('interaction.use', { id: 'lb-1' }, { actor: 'player' });
        const asP2 = E.ops.run('interaction.use', { id: 'lb-1' }, { actor: 'p2' });
        const lbItem = E.interactions.get('lb-1');
        const p2Label = lbItem?.label(lbItem.object, { actor: 'p2' });
        out.tpl = { asP1: asP1.code, asP2Ok: asP2.ok, asP2Code: asP2.code, p2Label, labels };

        E.dispose();
        return out;
      });
      check('owed quest reward stays with p2 across save/load and never pays player', r.beforeFree.player === 0 && r.beforeFree.p2 === 1 && r.afterFree.player === 0 && r.afterFree.p2 === 1, JSON.stringify([r.beforeFree, r.afterFree]));
      check('an NPC actor gets cannotWalk for an approach interaction (approach walks players only, as in 2.2.2 and 3.0.0)', r.npcApproach === 'cannotWalk', JSON.stringify(r.npcApproach));
      check('seat hold progress does not bleed onto engine.actor prompt', r.seatHoldActive && r.seatHoldProgressOnP1Prompt === 0, JSON.stringify({ seatHoldActive: r.seatHoldActive, progress: r.seatHoldProgressOnP1Prompt }));
      check('template interact forwards { actor } to label/enabled and propagates op failure', r.tpl.asP1 === 'disabled' && r.tpl.asP2Ok === false && r.tpl.asP2Code === 'locked' && r.tpl.p2Label === 'box:p2', JSON.stringify(r.tpl));
    },
  },
  {
    name: '[guard] gameplay-fixes: RigidBodies time-stop buoyancy, vehicle _fresh reset, and rapierCompat sweep / carryWorld',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
        const E = mk(T.createEngine, 'gf-rigid');
        E.use(T.world(), T.collision(), T.rigid({ buoyancy: true }));
        await E.start(); E.haltLoop();
        E.addWaterBody({ volume: { contains: p => p.y <= 5 }, level: 5 });

        const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
        boxMesh.position.set(0, 2, 0);
        E.add(boxMesh);
        const crate = E.rigid.addBox(boxMesh, { mass: 1, damping: 0.05, angularDamping: 0.1 });

        // 1. Time-stop (worldDt === 0) must not wake a sleeping body inside water
        crate.body.sleep();
        const stop = E.mod('time.world', { owner: 'gf-stop', set: 0 });
        for (let i = 0; i < 4; i++) E.step(1 / 60, { render: false, describe: false });
        const stayedAsleep = crate.body.isSleeping() && !crate.wet;
        stop.remove();

        // Let it get wet under normal time
        for (let i = 0; i < 4; i++) E.step(1 / 60, { render: false, describe: false });
        const becameWet = crate.wet === true && crate.body.linearDamping() === E.rigid.waterDrag;

        // 2. _fresh() with a vehicle present resets wet damping and flags
        const carMesh = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.8, 3.6), new THREE.MeshBasicMaterial());
        carMesh.position.set(10, 0.6, 0);
        E.add(carMesh);
        const car = E.rigid.addWheeled(carMesh, {
          id: 'gf-car2',
          wheels: [{ position: [0, -0.3, 0], radius: 0.35 }],
        });
        crate._void = true; crate._fell = true;
        E.rigid._fresh();
        const afterVehicleFresh = {
          wet: crate.wet,
          voidFlag: crate._void,
          fellFlag: crate._fell,
          linDamp: crate.body.linearDamping(),
          angDamp: crate.body.angularDamping(),
        };
        car.remove();

        // 3. rapierCompat: carryWorld preserves contact_natural_frequency across _fresh, and sweep reads hit normal/distance
        E.rigid.world.integrationParameters.contact_natural_frequency = 45;
        const erpBefore = E.rigid.world.integrationParameters.contact_erp;
        E.rigid._fresh();
        const erpAfter = E.rigid.world.integrationParameters.contact_erp;

        const solid = E.collider3d.addSolid({ position: [20, 1, 0], size: [2, 2, 2], rotation: [0, 0, 0.3] });
        const hit = E.collider3d.sweep([15, 1, 0], [22, 1, 0], 0.25);
        solid.remove();

        // 4. Failed save load rollback keeps live ragdoll intact; committed load ends it in afterLoad (also exercises configureSphericalJoint)
        const geo = new THREE.BoxGeometry(0.4, 1.2, 0.4);
        const vn = geo.attributes.position.count;
        const sIdx = new Uint16Array(vn * 4), sWts = new Float32Array(vn * 4);
        for (let i = 0; i < vn; i++) sWts[i * 4] = 1;
        geo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(sIdx, 4));
        geo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(sWts, 4));
        const b0 = new THREE.Bone(); b0.name = 'Root'; b0.position.set(0, 0.5, 0);
        const b1 = new THREE.Bone(); b1.name = 'Top'; b1.position.set(0, 0.6, 0);
        const b2 = new THREE.Bone(); b2.name = 'Tip'; b2.position.set(0, 0.5, 0);
        b0.add(b1); b1.add(b2);
        const skin = new THREE.SkinnedMesh(geo, new THREE.MeshBasicMaterial());
        skin.position.set(0, 1, 5);
        skin.add(b0);
        skin.bind(new THREE.Skeleton([b0, b1, b2]));
        E.add(skin);
        skin.updateMatrixWorld(true);
        const gMod = E.mod('ragdoll.graph', { owner: 'gf', set: { root: { bone: 'Root', mass: 10 }, top: { bone: 'Top', parent: 'root', mass: 5 } } });
        let bombOnce = false;
        E.saves.define('gf-bomb', { save: () => 1, load: () => { if (bombOnce) { bombOnce = false; throw Object.assign(new Error('gf-bomb'), { code: 'save-bad-record' }); } } });
        await E.saves.save('gf-rd');
        const rd = E.rigid.ragdoll(skin);
        const ragdollStarted = !!rd?.active;
        const quiet = [console.error, console.warn]; console.error = console.warn = () => {};
        bombOnce = true;
        const rolledBack = (await E.saves.load('gf-rd')) === false;
        [console.error, console.warn] = quiet;
        const activeAfterRollback = !!rd?.active;
        const committed = (await E.saves.load('gf-rd')) === true;
        const activeAfterCommit = !!rd?.active;
        await E.saves.remove('gf-rd');
        gMod.remove();

        E.dispose();
        return {
          stayedAsleep, becameWet, afterVehicleFresh,
          erpDelta: Math.abs(erpAfter - erpBefore),
          sweepHit: !!hit && hit.distance > 0 && Number.isFinite(hit.normal.x),
          ragdollStarted, rolledBack, committed, activeAfterRollback, activeAfterCommit,
        };
      });
      check('sleeping body in water stays asleep when world time is stopped', r.stayedAsleep, JSON.stringify(r));
      check('body gets wet and takes waterDrag once world time resumes', r.becameWet, JSON.stringify(r));
      check('_fresh() with vehicles restores dry damping and clears wet/void/fell flags',
        !r.afterVehicleFresh.wet && !r.afterVehicleFresh.voidFlag && !r.afterVehicleFresh.fellFlag
        && Math.abs(r.afterVehicleFresh.linDamp - 0.05) < 1e-5 && Math.abs(r.afterVehicleFresh.angDamp - 0.1) < 1e-5,
        JSON.stringify(r.afterVehicleFresh));
      check('carryWorld preserves contact_natural_frequency across world rebuild', r.erpDelta < 1e-4, JSON.stringify(r.erpDelta));
      check('collider3d.sweep returns finite distance and normal through rapierCompat', r.sweepHit, JSON.stringify(r.sweepHit));
      check('ragdoll survives a rolled-back save load and ends on a committed load', r.ragdollStarted && r.rolledBack && r.activeAfterRollback && r.committed && !r.activeAfterCommit, JSON.stringify({ ragdollStarted: r.ragdollStarted, rolledBack: r.rolledBack, committed: r.committed, activeAfterRollback: r.activeAfterRollback, activeAfterCommit: r.activeAfterCommit }));
    },
  },
];
