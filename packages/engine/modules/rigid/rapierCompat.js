// Rapier 0.21 compatibility layer: isolates WASM loading, first-step JIT warm-up, and query-pipeline refresh quirks in one place.
// Upgrading @dimforge/rapier3d-compat should only require adjusting this file.

const WARMED = new WeakSet();

/** @internal Load and initialize @dimforge/rapier3d-compat */
export function loadRapier() {
  return import('@dimforge/rapier3d-compat').then(async mod => {
    const R = mod.default ?? mod;
    await R.init();
    return R;
  });
}

/**
 * @internal Run Rapier's step and character-controller code once in a throwaway world while start() still loads,
 * paying WASM JIT compilation off the first-frame critical path. Once per WASM instance.
 */
export function warmRapier(R) {
  if (WARMED.has(R)) return;
  WARMED.add(R);
  const w = new R.World({ x: 0, y: -9.81, z: 0 });
  try {
    w.createCollider(R.ColliderDesc.cuboid(5, 0.5, 5));
    w.createCollider(R.ColliderDesc.trimesh(new Float32Array([-5, 1, -5, 5, 1, -5, 0, 1, 5]), new Uint32Array([0, 1, 2])));
    for (const [i, c] of [R.ColliderDesc.ball(0.5), R.ColliderDesc.cuboid(0.4, 0.4, 0.4), R.ColliderDesc.cylinder(0.4, 0.3), R.ColliderDesc.capsule(0.3, 0.2)].entries())
      w.createCollider(c, w.createRigidBody(R.RigidBodyDesc.dynamic().setTranslation(i - 1.5, 1.2, 0)));
    const kin = w.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(2, 1.5, 2));
    const me = w.createCollider(R.ColliderDesc.capsule(0.5, 0.3), kin);
    const cc = w.createCharacterController(0.01);
    for (let i = 0; i < 3; i++) {
      cc.computeColliderMovement(me, { x: 0.1, y: -0.1, z: 0 });
      kin.setNextKinematicTranslation({ x: 2 + i * 0.1, y: 1.5, z: 2 });
      w.step();
    }
    w.removeCharacterController(cc);
  } finally { w.free(); }
}

/**
 * @internal Rapier 0.21 keeps its query structures in the broad phase, and only a step rebuilds them:
 * World has no updateSceneQueries / query pipeline, and propagateModifiedBodyPositionsToColliders does not update the broad phase.
 * Two zero-timestep steps catch up moved colliders without advancing simulation.
 * A zero-timestep step still runs the narrow phase and the island manager: a contact pair that starts in it (every pair of a world _fresh just rebuilt)
 * wakes its bodies, so a load woke the crates the save had asleep and "save, load" differed from "keep playing". Bodies asleep before go back to sleep
 * with the velocities they had (Rapier's sleep() clears them); the pair now exists, so the next real step does not wake them again.
 */
export function refreshQueries(world) {
  const dt = world.timestep, asleep = [];
  world.bodies.forEach(b => { if (b.isSleeping()) asleep.push(b, b.linvel(), b.angvel()); });
  world.timestep = 0;
  try { world.step(); world.step(); } finally { world.timestep = dt; }
  for (let i = 0; i < asleep.length; i += 3) {
    const b = asleep[i];
    if (b.isSleeping()) continue;
    b.sleep();
    b.setLinvel(asleep[i + 1], false);
    b.setAngvel(asleep[i + 2], false);
  }
}

/**
 * @internal Rapier 0.21 exposes `indexUpAxis` as a getter+setter, `indexForwardAxis` as a getter-only property,
 * and `setIndexForwardAxis` as a setter-only property (not a method). Isolating this here prevents future typos or upgrade breakage.
 */
export function setVehicleAxes(ctl, up = 1, forward = 2) {
  ctl.indexUpAxis = up;
  if ('setIndexForwardAxis' in ctl) ctl.setIndexForwardAxis = forward;
  else ctl.indexForwardAxis = forward;
}

/**
 * @internal Rapier 0.21's JS layer only exposes setLimits for single-axis joints; three-axis angular limits and damping on a spherical (Generic) joint go through rawSet.
 */
export function configureSphericalJoint(R, joint, ranges, friction) {
  const axes = [R.JointAxis.AngX, R.JointAxis.AngY, R.JointAxis.AngZ];
  for (let i = 0; i < 3; i++) {
    joint.rawSet.jointSetLimits(joint.handle, axes[i], ranges[i][0], ranges[i][1]);
    joint.rawSet.jointConfigureMotorVelocity(joint.handle, axes[i], 0, friction);
  }
}

/**
 * @internal Rapier 0.21 exposes `contact_natural_frequency` as a setter without a getter: recover it from `contact_erp`
 * (erp = a*f / (a*f + c), a = 2*pi*dt) by probing a known frequency on the new world so no Rapier constant is copied.
 */
export function copyContactFrequency(oldParams, newParams) {
  const proto = Object.getPrototypeOf(oldParams), d = k => Object.getOwnPropertyDescriptor(proto, k);
  if (!d('contact_natural_frequency')?.set || !d('contact_erp')?.get) return;
  const a0 = 2 * Math.PI * oldParams.dt, a1 = 2 * Math.PI * newParams.dt, f1 = 30;
  newParams.contact_natural_frequency = f1;
  const e0 = oldParams.contact_erp, e1 = newParams.contact_erp, c = a1 * f1 * (1 - e1) / e1;
  if (e0 > 0 && e0 < 1) newParams.contact_natural_frequency = c * e0 / ((1 - e0) * a0);
}

/**
 * @internal Rapier 0.21's World.castShape returns snake_case `time_of_impact` and world-space `normal1` (unlike castRayAndGetNormal's `timeOfImpact` / `normal`).
 */
export function readShapeCastHit(hit) {
  return { timeOfImpact: hit.time_of_impact ?? hit.timeOfImpact, normal: hit.normal1 ?? hit.normal };
}
