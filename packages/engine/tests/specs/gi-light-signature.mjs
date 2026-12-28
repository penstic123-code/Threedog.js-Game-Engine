// giBricks.lightSignature reads the scene's tracked lights (render/backend.js sceneLights) instead of walking the scene each frame: one record per light the old
// traverseVisible walk saw (a light under a hidden parent does not count), and the scene is never walked. giBricks.lightWakes and Gi._relight decide from those records
// which baked bricks a light change reaches; giBake.js pickBatch schedules the woken bricks fairly.
import * as THREE from 'three/webgpu';
import '../../core/scene/sceneDelta.js';
import { lightSignature, brickBox, MAX_PASSES, Volume, Brick } from '../../render/giBricks.js';
import { Gi } from '../../render/gi.js';
import { pickBatch } from '../../render/giBake.js';
import { staticFlag } from '../../render/staticGeometry.js';

const url = '/tests/threads/';

/** The walk lightSignature replaced, as the reference: the lights it saw, by id, with colour x intensity */
function walked(scene) {
  const out = new Map();
  scene.traverseVisible(l => {
    if (!l.isLight || l.isLightProbe || l.isLightProbeGrid || l.isGIPool || staticFlag(l) === false) return;
    out.set(l.id, [l.color.r, l.color.g, l.color.b].map(x => x * l.intensity));
  });
  return out;
}

/** A synthetic Gi over baked bricks (origin, spacing s), each baked under a copy of the scene's signature now */
function bakedGrid(scene, origins, s) {
  const bricks = origins.map(origin => ({ origin, s, baked: { sig: structuredClone(lightSignature(scene)) }, pending: 0, sigPasses: 3, refinedSig: true }));
  return { bricks, gi: Object.assign(Object.create(Gi.prototype), { bricks: new Map(bricks.map((b, i) => [i, b])) }) };
}
/** Bricks woken by the scene's signature now (Gi._relight) */
const woken = (scene, g) => { g.gi._relight(lightSignature(scene)); return g.bricks.filter(b => b.pending === MAX_PASSES); };
/** Brick origins of an n x 1 x n grid of 4-probe bricks at spacing s, centred on the origin */
const grid = (n, s) => { const out = []; for (let i = 0; i < n; i++) for (let k = 0; k < n; k++) out.push([(i - n / 2) * 4 * s, 0, (k - n / 2) * 4 * s]); return out; };
const ids = list => list.map(b => b.origin.join(',')).sort().join(' ');

export const specs = [{
  name: 'gi light signature: read from the tracked lights it equals the scene walk (hidden parents, hidden lights and userData.static = false left out), and the scene is not walked',
  url,
  async run({ check }) {
    const scene = new THREE.Scene();
    const sun = new THREE.DirectionalLight(0xfff0d0, 3); sun.position.set(3, 8, 2); scene.add(sun, sun.target);
    const lamp = new THREE.PointLight(0xffaa55, 12); lamp.position.set(1, 2, 0); scene.add(lamp);
    const hiddenRoom = new THREE.Group(), inner = new THREE.SpotLight(0x88aaff, 7); hiddenRoom.add(inner); hiddenRoom.visible = false; scene.add(hiddenRoom);
    const off = new THREE.PointLight(0xffffff, 5); off.visible = false; scene.add(off);
    const kept = new THREE.Group(), deep = new THREE.PointLight(0x55ff88, 2); kept.position.set(0, 4, 0); kept.add(deep); scene.add(kept);
    scene.add(new THREE.AmbientLight(0xffffff, 1));
    // userData.static = false keeps a light out of the bake, on the light or on a parent (a character carrying a torch)
    const torch = new THREE.PointLight(0xffaa00, 3); torch.userData.static = false; const carrier = new THREE.Group(), carried = new THREE.PointLight(0xffaa00, 3);
    carrier.userData.static = false; carrier.add(carried); scene.add(torch, carrier);
    scene.environmentIntensity = 0.5;
    const same = (sig, ref) => sig.size === ref.size + 1 && sig.get('env')?.e[0] === scene.environmentIntensity
      && [...ref].every(([id, e]) => sig.get(id)?.e.slice(0, 3).every((v, i) => Math.abs(v - e[i]) < 1e-9));
    const buf = new Map();
    check('equals the walk, hidden parent and hidden light left out', same(lightSignature(scene, buf), walked(scene)), JSON.stringify([[...buf.keys()], [...walked(scene).keys()]]));
    check('lights marked userData.static = false (themselves or by a parent) are left out', !buf.has(torch.id) && !buf.has(carried.id));
    hiddenRoom.visible = true; kept.visible = false; sun.intensity = 1.5;
    check('after the parents\' visibility and an intensity changed', same(lightSignature(scene, buf), walked(scene)));
    kept.visible = true; scene.remove(lamp);
    check('after a light left the scene', same(lightSignature(scene, buf), walked(scene)));
    let walks = 0; const tr = scene.traverse, tv = scene.traverseVisible;
    scene.traverse = function (...a) { walks++; return tr.apply(this, a); }; scene.traverseVisible = function (...a) { walks++; return tv.apply(this, a); };
    for (let i = 0; i < 5; i++) lightSignature(scene, buf);
    check('five signatures walk the scene zero times', walks === 0, `walks ${walks}`);
    const rec = buf.get(sun.id);
    check('the buffer and its records are reused, not new ones each call', lightSignature(scene, buf) === buf && buf.get(sun.id) === rec);
  },
}, {
  // render/gi.js _relight compares each light now against the record a brick last baked under. The change is relative to the baked one, so a light switched
  // off into complete darkness (no environment either) counts, and darkness that stays dark does not
  name: 'gi light signature: on -> complete darkness and darkness -> on both wake a baked brick (environmentIntensity 0), unchanged darkness stays asleep',
  url,
  async run({ check }) {
    const scene = new THREE.Scene(); scene.environmentIntensity = 0;
    const lamp = new THREE.PointLight(0xffffff, 5); scene.add(lamp);
    const b = { s: 1, origin: [0, 0, 0], baked: null, pending: 0, sigPasses: 3, refinedSig: true };
    const gi = Object.assign(Object.create(Gi.prototype), { bricks: new Map([['b', b]]) });
    const bakeNow = () => { b.baked = { sig: structuredClone(lightSignature(scene)) }; b.pending = 0; b.sigPasses = 3; b.refinedSig = true; };
    const woke = () => { gi._relight(lightSignature(scene)); return b.pending === MAX_PASSES && b.sigPasses === 0 && !b.refinedSig; };
    bakeNow(); lamp.intensity = 0;
    check('on -> complete darkness wakes the brick', woke(), JSON.stringify(b));
    bakeNow();
    check('darkness that stays dark does not', !woke(), JSON.stringify(b));
    lamp.position.x += 3;
    check('a dark light that moved does not either', !woke(), JSON.stringify(b));
    lamp.intensity = 5;
    check('darkness -> on wakes the brick', woke(), JSON.stringify(b));
  },
}, {
  // the environment map's identity is part of the signature: a swapped scene.environment wakes every brick, the same texture (even needsUpdate) wakes none
  name: 'gi light signature: finite lights, global illumination and explicit brick recovery',
  url,
  async run({ check }) {
    const scene = new THREE.Scene();
    const bake = () => bakedGrid(scene, [[0, 0, 0], [100, 0, 0]], 1);
    for (const Light of [THREE.PointLight, THREE.SpotLight]) {
      const g = bake(), lamp = new Light(0xffffff, 1, 5);
      lamp.position.set(1, 2, 1); scene.add(lamp);
      check('a new ' + lamp.type + ' wakes only the near brick', ids(woken(scene, g)) === '0,0,0');
      scene.remove(lamp);
    }
    const ambient = new THREE.AmbientLight();
    scene.add(ambient);
    const a = bake(); ambient.intensity *= 2;
    check('ambient changes reach both bricks', woken(scene, a).length === 2);
    scene.environment = new THREE.Texture();
    const env = bake(); scene.environmentRotation.z = 1;
    check('rolling the environment wakes both bricks', woken(scene, env).length === 2);
    scene.environment.dispose();
    const gi = Object.assign(Object.create(Gi.prototype), { order: 0, dirty: false });
    const v = new Volume(gi, { bounce: 1, priority: 0 });
    let refused = false;
    try { v.set({ bounce: 2, priority: NaN }); } catch { refused = true; }
    check('bad priority leaves bounce and dirty unchanged', refused && v.spec.bounce === 1 && !gi.dirty);
    v.set({ bounce: 0, priority: -1 });
    check('valid changes apply together', gi.dirty && v.spec.bounce === 0 && v.spec.priority === -1);
    const b = new Brick(0, [0, 0, 0], 1, 0);
    v.bricks.add(b); b.failed = new Error('readback'); b.pending = 0;
    const gen = b.gen; v.refresh();
    check('explicit refresh retries in a new generation', !b.failed && b.gen === gen + 1 && b.pending === MAX_PASSES);
  },
}, {
  name: 'gi light signature: swapping scene.environment wakes all bricks, the same texture (needsUpdate) wakes none',
  url,
  async run({ check }) {
    const scene = new THREE.Scene(); scene.environment = new THREE.Texture();
    const g = bakedGrid(scene, grid(4, 1), 1);
    scene.environment.needsUpdate = true;
    check('same texture with needsUpdate wakes nothing', woken(scene, g).length === 0);
    scene.environment = new THREE.Texture();
    check(`a different texture wakes all ${g.bricks.length} bricks`, woken(scene, g).length === g.bricks.length);
    const h = bakedGrid(scene, grid(4, 1), 1);
    scene.environment = null;
    check('removing the environment wakes all', woken(scene, h).length === h.bricks.length);
  },
}, {
  // lightWakes: a point light with a finite range moved 2 m at 1 m spacing wakes the bricks its old or its new range sphere reaches (three's Box3.distanceToPoint
  // as the reference), no other; a brighter lamp wakes its range only; a change below CONVERGED wakes none
  name: 'gi light signature: a point light moved 2 m at 1 m spacing wakes exactly the bricks its old or new range sphere reaches',
  url,
  async run({ check }) {
    const scene = new THREE.Scene();
    const lamp = new THREE.PointLight(0xffaa55, 8, 3); lamp.position.set(-3, 1.5, 0.5); scene.add(lamp);
    const g = bakedGrid(scene, grid(6, 1), 1), was = lamp.position.clone();
    lamp.position.x += 2; lamp.updateMatrixWorld();
    const want = g.bricks.filter(b => brickBox(b).distanceToPoint(was) <= 3 || brickBox(b).distanceToPoint(lamp.position) <= 3);
    const got = woken(scene, g);
    check(`woken = the old / new range bricks (${got.length} of ${g.bricks.length}; want ${want.length})`, got.length > 0 && got.length < g.bricks.length && ids(got) === ids(want), JSON.stringify({ got: ids(got), want: ids(want) }));
    const h = bakedGrid(scene, grid(6, 1), 1);
    lamp.intensity *= 1.5;
    const near = h.bricks.filter(b => brickBox(b).distanceToPoint(lamp.position) <= 3), lit = woken(scene, h);
    check(`a brighter lamp wakes its range only (${lit.length})`, ids(lit) === ids(near), JSON.stringify({ got: ids(lit), want: ids(near) }));
    const k = bakedGrid(scene, grid(6, 1), 1);
    lamp.intensity *= 1.01;
    check('a 1 % brighter lamp wakes nothing (below CONVERGED)', woken(scene, k).length === 0);
  },
}, {
  // the translation threshold is half the brick's own spacing, against the brick's last pass, so small moves add up; the same at the coarse level (2 m)
  name: 'gi light signature: a move of 0.1 spacing wakes nothing, five such moves wake at 0.5 spacing, at 1 m and at 2 m spacing',
  url,
  async run({ check }) {
    for (const s of [1, 2]) {
      const scene = new THREE.Scene(), lamp = new THREE.PointLight(0xffffff, 4); scene.add(lamp);   // unlimited range: every brick is reached
      const g = bakedGrid(scene, [[0, 0, 0], [8 * s, 0, 0]], s), at = [];
      for (let i = 1; i <= 5; i++) { lamp.position.x += 0.1 * s; lamp.updateMatrixWorld(); at.push(woken(scene, g).length); }
      check(`spacing ${s} m: woken after each 0.1-spacing move ${at.join(' ')} (nothing until the fifth, then both)`, at.slice(0, 4).every(n => n === 0) && at[4] === 2, JSON.stringify(at));
    }
  },
}, {
  // a spot turned by 5 degrees wakes the bricks its old or new cone reaches (each brick with a probe inside a cone must wake; ones behind the lamp must not); a turn
  // below TURN wakes nothing, except for a spot so narrow that half its angle is smaller
  name: 'gi light signature: a spot turned 5 degrees wakes its old and new cone regions, nothing behind it; a 1 degree turn wakes only for a very narrow beam',
  url,
  async run({ check }) {
    const scene = new THREE.Scene();
    const spot = new THREE.SpotLight(0xffffff, 20, 14, 0.25, 0.2); spot.position.set(0, 1.5, 0); spot.target.position.set(10, 1.5, 0); scene.add(spot, spot.target);
    const turn = deg => { const a = THREE.MathUtils.degToRad(deg), x = spot.target.position.x - spot.position.x, z = spot.target.position.z - spot.position.z;
      spot.target.position.set(spot.position.x + x * Math.cos(a) - z * Math.sin(a), 1.5, spot.position.z + x * Math.sin(a) + z * Math.cos(a)); spot.target.updateMatrixWorld(); };
    const dirOf = () => spot.target.position.clone().sub(spot.position).normalize();
    const inCone = (b, d) => { for (let i = 0; i < 5; i++) for (let j = 0; j < 5; j++) for (let k = 0; k < 5; k++) {
      const p = new THREE.Vector3(b.origin[0] + i * b.s, b.origin[1] + j * b.s, b.origin[2] + k * b.s).sub(spot.position);
      if (p.length() <= 14 && p.length() > 0 && p.normalize().dot(d) >= Math.cos(0.25)) return true; } return false; };
    const behind = b => brickBox(b).getCenter(new THREE.Vector3()).sub(spot.position).x < -8 * b.s;
    const g = bakedGrid(scene, grid(8, 1), 1), d0 = dirOf();
    turn(5);
    const d1 = dirOf(), got = woken(scene, g), set = new Set(got);
    const must = g.bricks.filter(b => inCone(b, d0) || inCone(b, d1)), back = g.bricks.filter(behind);
    check(`5 degrees: every brick with a probe in the old or new cone wakes (${must.filter(b => set.has(b)).length} of ${must.length}), none behind the lamp (${back.filter(b => set.has(b)).length} of ${back.length}), ${got.length} of ${g.bricks.length} woken`,
      must.length > 0 && must.every(b => set.has(b)) && back.length > 0 && back.every(b => !set.has(b)) && got.length < g.bricks.length, JSON.stringify({ got: ids(got), must: ids(must) }));
    const h = bakedGrid(scene, grid(8, 1), 1);
    turn(1);
    check('1 degree (chord below 0.02): nothing woken', woken(scene, h).length === 0);
    spot.angle = 0.012;
    const n = bakedGrid(scene, grid(8, 1), 1);
    turn(1);
    check('1 degree on a 0.012 rad beam (half its angle is the threshold): its region wakes', woken(scene, n).length > 0);
  },
}, {
  // giBake.js pickBatch: eight bricks a moving lamp keeps waking near the camera, one distant static brick waiting for a bounce pass and one static brick waiting to refine.
  // Without the fair batch the eight fill every batch; with it both static jobs are taken within eight batches, and no batch mixes bounce and refine work
  name: 'gi light signature: fairness: eight bricks a moving light keeps waking do not starve a distant pending brick or a refining one (both served within eight batches)',
  url,
  async run({ check }) {
    const brick = (x, o) => ({ origin: [x, 0, 0], s: 1, slot: 1, failed: null, pending: 0, bakes: 3, refine: 0, served: 0, ...o });
    const moving = Array.from({ length: 8 }, (_, i) => brick(4 * i, { pending: MAX_PASSES })), far = brick(400, { pending: MAX_PASSES }), refining = brick(-400, { refine: 1 });
    const gi = Object.assign(Object.create(Gi.prototype), { bricks: new Map([...moving, far, refining].map((b, i) => [i, b])), passLimit: Infinity, _batches: 0 });
    const cam = new THREE.Vector3(0, 0, 0), batches = [];
    let farAt = 0, refineAt = 0, mixed = false;
    for (let n = 1; n <= 8; n++) {
      const next = pickBatch(gi, () => true, cam);
      if (!next) break;
      batches.push(next.bricks.length);
      if (next.bricks.some(b => next.refine ? b.pending > 0 : !(b.pending > 0))) mixed = true;
      if (next.bricks.includes(far)) { farAt ||= n; far.pending = 0; }
      if (next.bricks.includes(refining)) { refineAt ||= n; refining.refine = 0; }
      for (const b of moving) b.pending = MAX_PASSES;   // the lamp moved again: woken anew, their age kept
    }
    check(`the distant pending brick is served at batch ${farAt}, the refining one at ${refineAt} (both within 8), batches never mix bounce and refine`,
      farAt > 0 && farAt <= 8 && refineAt > 0 && refineAt <= 8 && !mixed, JSON.stringify({ farAt, refineAt, batches }));
  },
}];
