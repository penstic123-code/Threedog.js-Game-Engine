// Two physics fixes on real Rapier, in Node (the helper of rigid-rules.mjs):
//   - the vehicle controller runs once per physics substep, so the same car behaves the same at world time x1 and x4
//   - buoyancy is sampled at several points of the body and goes with volume and mass: a deep hull floats deeper than a crate of the same density, and a long hull on
//     sloped water gets a torque, a heavy body sinks
import { physics } from './rigid-rules.mjs';
const THREE = await import('three');

export const name = 'rigid physics points: vehicle in substeps (x1 = x4), multi-point buoyancy (draft, roll, density)';

export async function run({ check }) {
  // ---- vehicle: same road, 1 s of world time at x1 (60 steps) and at x4 (15 steps of 4 substeps)
  const drive = async k => {
    const { e, r, steps } = await physics({});
    e.time.dt = () => k / 60;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 0.5, 4), new THREE.MeshBasicMaterial()); mesh.position.set(0, 0.9, 0);
    const car = r.addWheeled(mesh, { id: 'car', mass: 800, wheels: [[-1, 1.5], [1, 1.5], [-1, -1.5], [1, -1.5]].map(([x, z]) => ({ position: [x, -0.2, z], radius: 0.35, drive: true })) });
    let low = Infinity;
    for (let i = 0; i < 60 / k; i++) { steps(1); low = Math.min(low, car.controller.wheelSuspensionLength(0)); }
    return { low, y: car.body.translation().y, len: car.controller.wheelSuspensionLength(0) };
  };
  const a = await drive(1), b = await drive(4);
  check('a car dropped on the road: suspension travel and chassis height at x1 and x4 agree', Math.abs(a.low - b.low) < 0.01 && Math.abs(a.y - b.y) < 0.02, JSON.stringify({ a, b }));

  // ---- buoyancy: water level 0 (or a slope), no floor
  const float = async (size, mass, water = () => 0, n = 360) => {
    const { e, r, steps } = await physics({ fallbackFloor: false });
    e.ground.water = water;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshBasicMaterial()); mesh.position.set(0, 0.2, 0);
    const body = r.add(mesh, { mass });
    let roll = 0;
    for (let i = 0; i < n; i++) { steps(1); const w = body.body.angvel(); roll = Math.max(roll, Math.abs(w.x), Math.abs(w.z)); }
    return { y: body.body.translation().y, roll };
  };
  const wood = 600;
  const crate = await float([1, 1, 1], wood), ship = await float([12, 3, 4], wood * 144);
  const crateDraft = 0.5 - crate.y, shipDraft = 1.5 - ship.y;   // bottom below the surface = half the height - centre height
  check('a 12 x 3 x 4 hull of wood density sits deeper in absolute terms than a 1 m crate (draft scales with the body)', shipDraft > crateDraft * 2, JSON.stringify({ crateDraft, shipDraft }));
  check('... both at about 60 % of their height under the water (wood 600 / water 1000)', Math.abs(crateDraft / 1 - 0.6) < 0.15 && Math.abs(shipDraft / 3 - 0.6) < 0.15, JSON.stringify({ crateDraft, shipDraft }));
  const waves = (x) => 0.5 * Math.sin(x * 0.8);
  const rolling = await float([12, 3, 4], wood * 144, (x) => waves(x), 120), still = await float([12, 3, 4], wood * 144, () => 0, 120);
  check('on sloped water the long hull is turned about its length or beam; on still water it is not', rolling.roll > 0.01 && still.roll < 0.01, JSON.stringify({ rolling, still }));
  const iron = await float([1, 1, 1], 5000, () => 0, 240);
  check('a body denser than water sinks', iron.y < -1, JSON.stringify(iron));

  // ---- a long body above the water is dry although its bounding sphere reaches below the surface: no water drag, still skipped while asleep
  {
    const { e, r, steps } = await physics({ fallbackFloor: false });
    e.ground.water = () => 0;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(12, 0.5, 1), new THREE.MeshBasicMaterial()); mesh.position.set(0, 3, 0);
    const plank = r.add(mesh, { mass: 50, gravityScale: 0 });   // held up in the air: its radius (6 m) reaches the water, its sample points do not
    steps(5);
    check('a 12 m plank 3 m above the water is not wet (no water drag), though its bounding sphere dips under the surface', !plank.wet && plank.body.linearDamping() < 1, JSON.stringify({ wet: plank.wet, damp: plank.body.linearDamping() }));
  }

  // ---- buoyancy is applied once per physics substep: a 0.05 m plank (the stiffest spring: omega x dt is 2.6 at x4 with one push per step) stays put and floats the same at x1 and x4
  {
    const plank = async k => {
      const { e, r, steps } = await physics({ fallbackFloor: false });
      e.ground.water = () => 0; e.time.dt = () => k / 60;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 0.05, 1), new THREE.MeshBasicMaterial()); mesh.position.set(0, 0.1, 0);
      const body = r.add(mesh, { mass: 6.25 });   // density 125
      let amp = 0, sum = 0, n = 0;   // the draft is the mean height over the last 2 s (it still bobs a little)
      for (let i = 0; i < 240 / k; i++) { steps(1); const y = body.body.translation().y; if (i >= 120 / k) { amp = Math.max(amp, Math.abs(y)); sum += y; n++; } }
      return { y: sum / n, amp };
    };
    const a = await plank(1), b = await plank(4);
    check('a 0.05 m light plank stays bounded at x4 and floats at the same draft as at x1', b.amp < 0.1 && Math.abs(a.y - b.y) < 0.02, JSON.stringify({ a, b }));
  }
}
