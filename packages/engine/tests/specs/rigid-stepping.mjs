// Rapier steps at most STEP long (substeps for fast world time), switches CCD on by speed, and stands on a half-space with no edge. Real Rapier. Run: threedog test "rigid"
const PAGE = '/tests/threads/';

// a fresh engine with rigid and the default flat ground, halted so only dev.step advances time; run in the page
const SETUP = `
  const { mk, createEngine, all: T, THREE } = threedogThreads;
  const make = async key => { const E = mk(createEngine, key); E.use(T.colliders(), T.rigid()); await E.start(); E.dev.halt(); return E; };
  const box = (E, size, at, opts = {}) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(...size), new THREE.MeshStandardMaterial());
    m.position.set(...at);
    return { m, b: E.rigid.add(m, opts) };
  };
  return { make, box, THREE };
`;

export const specs = [
  {
    name: 'rigid time scale 10 no tunnel: a body dropped under world time x10 stays on the ground (no 0.17 s step)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { make, box } = new Function('threedogThreads', S)(threedogThreads);
        const E = await make('rs-ts10');
        E.mod('time.world', { owner: 't', mul: 10 });
        const { b } = box(E, [1, 1, 1], [0, 30, 0]);
        let minY = Infinity;
        for (let i = 0; i < 240; i++) { E.dev.step(1 / 60); minY = Math.min(minY, b.body.translation().y); }
        const out = { minY, y: b.body.translation().y, sub: E.rigid._sub };
        E.dispose();
        return out;
      }, SETUP);
      check('never through the ground (centre stays above the surface, settles at 0.5)', r.minY > 0 && Math.abs(r.y - 0.5) < 0.05, JSON.stringify(r));
      check('x10 is over the substep cap: 4 substeps of 1/60, reported as slowed', r.sub.count === 4 && Math.abs(r.sub.dt - 1 / 60) < 1e-9 && r.sub.slowed, JSON.stringify(r));
    },
  },
  {
    name: 'rigid substeps cover exactly the asked time: x3 is 3 steps of 1/60, x0.5 is one step of 1/120, x1 is one step',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { make } = new Function('threedogThreads', S)(threedogThreads);
        const E = await make('rs-sub');
        const out = {};
        for (const k of [1, 3, 0.5]) {
          const h = E.mod('time.world', { owner: 't' + k, mul: k });
          E.dev.step(1 / 60);
          out[k] = { ...E.rigid._sub };
          h.remove();
        }
        E.dispose();
        return out;
      }, SETUP);
      check('x1: one step', r[1].count === 1 && !r[1].slowed, JSON.stringify(r));
      check('x3: three steps of 1/60', r[3].count === 3 && Math.abs(r[3].dt - 1 / 60) < 1e-9 && !r[3].slowed, JSON.stringify(r));
      check('x0.5: one shortened step', r[0.5].count === 1 && Math.abs(r[0.5].dt - 1 / 120) < 1e-9, JSON.stringify(r));
    },
  },
  {
    name: 'fast box ccd thin wall: a small box shot at a thin wall stops at it, and CCD turns off again once it is slow',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { make, box } = new Function('threedogThreads', S)(threedogThreads);
        const E = await make('rs-ccd');
        const wall = box(E, [0.05, 4, 20], [10, 2, 0], { fixed: true });
        const { b } = box(E, [0.2, 0.2, 0.2], [0, 1, 0]);
        b.body.setGravityScale(0, true);
        b.body.setLinvel({ x: 300, y: 0, z: 0 }, true);   // 5 m per step, a wall 0.05 m thick
        let maxX = -Infinity, ccdSeen = false;
        for (let i = 0; i < 12; i++) { E.dev.step(1 / 60); maxX = Math.max(maxX, b.body.translation().x); ccdSeen ||= b.body.isCcdEnabled(); }
        const slow = box(E, [0.2, 0.2, 0.2], [0, 1, 5]);
        slow.b.body.setGravityScale(0, true);
        slow.b.body.setLinvel({ x: 1, y: 0, z: 0 }, true);
        E.dev.step(1 / 60);
        const out = { maxX, ccdSeen, slowCcd: slow.b.body.isCcdEnabled() };
        // a body the game gave CCD to keeps it at rest
        const own = box(E, [0.2, 0.2, 0.2], [0, 1, -5]);
        own.b.body.enableCcd(true); own.b.body.setGravityScale(0, true);
        own.b.body.setLinvel({ x: 1, y: 0, z: 0 }, true);
        E.dev.step(1 / 60); E.dev.step(1 / 60);
        out.ownKept = own.b.body.isCcdEnabled();
        E.dispose();
        return out;
      }, SETUP);
      check('the box did not pass the wall', r.maxX < 10, JSON.stringify(r));
      check('CCD was on while it was fast', r.ccdSeen, JSON.stringify(r));
      check('a slow body has no CCD', !r.slowCcd, JSON.stringify(r));
      check('CCD the game set is left alone', r.ownKept, JSON.stringify(r));
    },
  },
  {
    name: 'floor 20 km out: a body 20 km from the origin still lands on the ground (half-space, not a 10 km box)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { make, box } = new Function('threedogThreads', S)(threedogThreads);
        const E = await make('rs-floor');
        const { b } = box(E, [1, 1, 1], [20000, 5, -20000]);
        for (let i = 0; i < 180; i++) E.dev.step(1 / 60);
        const out = { y: b.body.translation().y };
        E.dispose();
        return out;
      }, SETUP);
      check('rests on y = 0 (centre near 0.5)', r.y > 0.4 && r.y < 0.6, JSON.stringify(r));
    },
  },
  {
    name: 'rigid substeps replay same: two runs of a scripted x4 scene end on identical positions',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { make, box } = new Function('threedogThreads', S)(threedogThreads);
        const run = async key => {
          const E = await make(key);
          E.mod('time.world', { owner: 't', mul: 4 });
          const bs = [0, 1, 2].map(i => box(E, [0.5, 0.5, 0.5], [i * 0.7, 6 + i, 0]).b);
          bs[0].body.setLinvel({ x: 3, y: 0, z: 1 }, true);
          for (let i = 0; i < 180; i++) E.dev.step(1 / 60);
          const s = bs.map(b => { const t = b.body.translation(); return [t.x, t.y, t.z].join(','); }).join(';');
          E.dispose();
          return s;
        };
        return { a: await run('rs-rep1'), b: await run('rs-rep2') };
      }, SETUP);
      check('identical', r.a === r.b && r.a.length > 5, JSON.stringify(r));
    },
  },
];
