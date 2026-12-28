// [guard] The rules of the refresh and rigid group, each held for its whole class (docs/testing/review/2026-11-07-1.0-audit/convergence-plan.md).
const THREADS = '/tests/threads/';
const J = o => JSON.stringify(o);

export const specs = [
  {
    name: '[guard] rigid transforms: vehicle exits use metres and writeback follows a moved parent before rendering',
    url: THREADS,
    async run({ check, ev }) {
      const out = await ev(async () => {
        const { all: T, mk, createEngine, THREE } = threedogThreads;
        const E = mk(createEngine, 'rigid-transforms', {});
        E.use(T.colliders(), T.rigid());
        await E.start();
        const parent = new THREE.Group(), car = new THREE.Group();
        const shell = new THREE.Mesh(new THREE.BoxGeometry(2, 1, 4));
        shell.position.set(0.5, 1, -0.25);
        car.add(shell); parent.add(car); parent.scale.setScalar(2); E.add(parent);
        const build = seats => E.rigid.addWheeled(car, { seats, wheels: [{ position: [0, 0, 0], radius: 0.3 }] });
        const v = build();
        const center = v.seatPosition().toArray(), door = v.exitPosition().toArray();
        v.remove();
        const seat = build([[0.75, 1.3, 0.6]]);
        const explicit = seat.seatPosition().toArray(), side = seat.exitPosition().toArray();
        seat.remove();
        const root = new THREE.Group(), m = new THREE.Mesh(new THREE.BoxGeometry());
        root.add(m); E.add(root);
        const b = E.rigid.add(m);
        root.position.x = 10; root.rotation.y = Math.PI / 2;
        b.body.setTranslation({ x: 4, y: 2, z: -3 }, true);
        E.dev.step(1 / 60, { render: false, describe: false });
        const t = b.body.translation(), q = b.body.rotation();
        const dist = m.getWorldPosition(new THREE.Vector3()).distanceTo(t);
        const angle = m.getWorldQuaternion(new THREE.Quaternion()).angleTo(new THREE.Quaternion(q.x, q.y, q.z, q.w));
        E.dispose();
        return { center, door, explicit, side, dist, angle };
      });
      const near = (point, target) => point.every((x, i) => Math.abs(x - target[i]) < 1e-5);
      check('an offset chassis and door clearance scale once', near(out.center, [1, 2, -0.5]) && near(out.door, [3.8, 2, -0.5]), J(out));
      check('an explicit local seat selects the near side', near(out.explicit, [1.5, 2.6, 1.2]) && near(out.side, [3.8, 2, 1.2]), J(out));
      check('position and orientation use the same current parent', out.dist < 1e-4 && out.angle < 1e-4, J(out));
    },
  },
  {
    name: '[guard] rigid creation rolls back poses, controllers, model ownership and pending saves',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { all: T, mk, createEngine, THREE } = threedogThreads;
        const E = mk(createEngine, 'rigid-construction', {});
        E.use(T.colliders(), T.rigid());
        await E.start();
        const R = E.rigid, w = R.world, m = new THREE.Mesh(new THREE.BoxGeometry());
        const counts = () => [w.bodies.len(), w.colliders.len(), w.vehicleControllers.size, R._bodies.length, R.vehicles.length].join();
        const before = counts(), fails = fn => { try { fn(); return false; } catch { return true; } };
        const clean = () => !E._poses.map.has(m) && !m.parent && !E._things?.byObj.has(m) && counts() === before;
        const fail = () => { throw new Error('injected failure'); };
        const collider = w.createCollider;
        w.createCollider = fail;
        const early = fails(() => R.add(m)) && clean();
        w.createCollider = collider;
        m.addEventListener('added', fail);
        const late = fails(() => R.add(m)) && clean();
        m.removeEventListener('added', fail);
        R.add(m).remove();
        E.remove(m);
        const wheel = Object.freeze({ position: [0, 0, 0], radius: 0.3, object: new THREE.Group() });
        const chassis = new THREE.Mesh(new THREE.BoxGeometry());
        chassis.add(wheel.object);
        const car = seats => R.addWheeled(chassis, { wheels: [wheel], seats });
        const invalid = fails(() => car([[NaN, 0, 0]])) && !chassis.parent && counts() === before;
        const handle = R.observeVehicles(fail);
        R._loadState({ vehicle1: [12, 2, 3, 0, 0, 0, 1, 4, 0, 0, 0, 0, 0, false] });
        const refused = fails(() => car()) && !chassis.parent && !E._things?.byObj.has(chassis) && counts() === before && chassis.position.x === 0;
        handle.remove();
        const v = car();
        const restored = v.id === 'vehicle1' && chassis.position.x === 12 && v.body.linvel().x === 4;
        v.remove();
        const external = R.observeVehicles(fail);
        const retained = fails(() => car()) && chassis.parent === E.scene && counts() === before;
        external.remove();
        E.dispose();
        return { early, late, invalid, refused, restored, retained };
      });
      check('collider and scene failures release the body and registration', r.early && r.late, J(r));
      check('wheel input stays immutable and failed seat setup leaves no vehicle', r.invalid && r.refused, J(r));
      check('retry takes the saved id, pose and velocity; a pre-attached model stays', r.restored && r.retained, J(r));
    },
  },
  {
    // Rule F: engine.remove is the one way out, whatever the path to the body: the model itself, a parent, a vehicle. The other direction stays: entry.remove leaves the model
    name: '[guard] a body follows its model: engine.remove of the model or of any parent takes it, and a model keeps its place when only the body goes',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { all: T, mk, createEngine, THREE } = threedogThreads;
        const E = mk(createEngine, 'rule-f', {});
        E.use(T.colliders(), T.rigid());
        await E.start();
        const box = at => { const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); m.position.set(...at); return m; };
        const own = box([0, 5, 0]); E.add(own); E.rigid.add(own);
        const room = new THREE.Group(); E.add(room);
        const deep = new THREE.Group(); room.add(deep);
        const inner = box([4, 5, 0]); deep.add(inner); E.rigid.add(inner);
        const kept = box([8, 5, 0]); E.add(kept); const only = E.rigid.add(kept);
        const car = box([12, 5, 0]); E.add(car);
        E.rigid.addWheeled(car, { wheels: [{ position: [0.5, -0.5, 0.5], radius: 0.3 }] });
        const before = E.rigid.stats.bodies;
        E.remove(own); const a = E.rigid.stats.bodies;
        E.remove(room); const b = E.rigid.stats.bodies;
        E.remove(car); const c = { bodies: E.rigid.stats.bodies, cars: E.rigid.vehicles.length };
        only.remove(); let inScene = false; E.scene.traverse(o => { if (o === kept) inScene = true; });
        E.remove(kept);   // the body already went: nothing left to tell, and no throw
        for (let i = 0; i < 3; i++) E.dev.step(1 / 60);
        const out = { before, a, b, c, inScene, left: E.rigid.stats.bodies };
        E.dispose();
        return out;
      });
      check('the model itself', r.before === 4 && r.a === 3, J(r));
      check('a parent two levels up', r.b === 2, J(r));
      check('a vehicle goes through its own remove', r.c.bodies === 1 && r.c.cars === 0, J(r));
      check('entry.remove leaves the model in the scene', r.inScene && r.left === 0, J(r));
    },
  },
  {
    // Rule G: one check at vec3, so the row walks entries of different owners and every way of writing a vector. What vec3 left alone stays: no argument at all means the origin
    name: '[guard] public vectors are finite: entries of every owner refuse NaN and Infinity by name, in every way of writing a vector',
    url: THREADS,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { all: T, mk, createEngine, THREE } = threedogThreads;
        const E = mk(createEngine, 'rule-g', {});
        E.use(T.colliders(), T.rigid());
        await E.start();
        const m = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial()); E.add(m);
        const crate = E.rigid.add(m, { mass: 1 });
        const code = f => { try { f(); return 'taken'; } catch (e) { return e.code ?? e.message; } };
        const bad = [[NaN, 0, 0], { x: 0, y: Infinity, z: 0 }, new THREE.Vector3(0, 0, NaN), NaN];
        const doors = { impulse: v => E.rigid.impulse(crate, v), setPosition: v => E.rigid.setPosition(crate, v), overlap: v => E.colliders.overlap(v), sweep: v => E.colliders.sweep(v, [1, 1, 1]), sweepTo: v => E.colliders.sweep([1, 1, 1], v), solid: v => E.colliders.add({ shape: 'box', position: v, size: [1, 1, 1] }) };
        const out = {};
        for (const [name, door] of Object.entries(doors)) out[name] = bad.map(v => code(() => door(v)));
        const fine = { nothing: code(() => E.colliders.overlap(undefined)), array: code(() => E.rigid.impulse(crate, [1, 0, 0])), object: code(() => E.rigid.setPosition(crate, { x: 1, z: 2 })) };
        const t = crate.body.translation();
        E.dispose();
        return { out, fine, t };
      });
      for (const [name, codes] of Object.entries(r.out)) check(`${name} refuses every bad vector`, codes.every(c => c === 'bad-position'), J(codes));
      check('control: good vectors and no vector still work', Object.values(r.fine).every(c => c === 'taken'), J(r.fine));
      check('control: the crate kept a real place', Number.isFinite(r.t.x) && r.t.z === 2, J(r.t));
    },
  },
];
