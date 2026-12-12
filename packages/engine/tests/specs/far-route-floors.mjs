// The portal graph (pathCoarse.js) and floors: a lattice point of a column with floors under its top one holds every floor, the edges between them follow the body's rule
// (floorOf), the portals and the route carry the floor they pick, and the blocks follow the ground. Scenes are levels built in code, as in paths-layers.mjs; every distance is past
// FINE_MAX so the portal graph answers. Each item runs on threads 0 and 2 and the answers must be the same.
const PAGE = '/tests/threads/';
const J = JSON.stringify;

/**
 * Ground 400 x 120 m at 0; a deck at 4 m over x 100..120, z -10..10, with the ground under it; a ramp of slope 0.2 from x 80 (0 m) up to the deck's west edge, nothing under it.
 * `deck: false` is the same ground with neither: what a level switch to a plain field leaves.
 */
const deckLevel = `((THREE, deck) => {
  const g = new THREE.Group(), m = new THREE.MeshBasicMaterial();
  const part = (geo, name, x, y, z) => { const p = new THREE.Mesh(geo, m); p.name = name; p.position.set(x, y, z); g.add(p); };
  part(new THREE.PlaneGeometry(400, 120).rotateX(-Math.PI / 2), 'floor', 0, 0, 0);
  if (deck) {
    part(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), 'floor_deck', 110, 4, 0);
    part(new THREE.PlaneGeometry(Math.hypot(20, 4), 20).rotateX(-Math.PI / 2).rotateZ(Math.atan(0.2)), 'floor_ramp', 90, 2, 0);
  }
  return g;
})`;

/** A coarse ask on a level, then the same ask after a switch to another level with the same colliders: the answers, the colliders' version and the blocks sampled */
const switchRun = async ({ scene, threads }) => {
  const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE, build = eval(scene);
  const E = mk(T.createEngine, 'frf-switch' + threads, { threads });
  E.use(T.world(), T.colliders(), T.characters({ npcs: false }), T.level({ scene: build(THREE, true) }));
  await E.start(); E.dev.halt();
  const ask = async (a, b) => {
    let got = null; E.characters.findPath(a, b, (path, status) => { got = { path, status }; }, { coarse: true });
    for (let i = 0; i < 4000 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); if (i % 4 === 0) await new Promise(r => setTimeout(r, 0)); }
    return got ?? { status: 'unanswered' };
  };
  const S = { x: -60, y: 0, z: 0 }, G = { x: 110, y: 4, z: 0 };
  const before = await ask(S, G), ver0 = E.colliders.version, built0 = E.characters._pathStats().built;
  await E.level.load(build(THREE, false));
  for (let i = 0; i < 4; i++) { E.dev.step(1 / 60, { render: false, describe: false }); await new Promise(r => setTimeout(r, 0)); }
  const after = await ask(S, G);
  const out = { before: JSON.stringify(before), after: JSON.stringify(after), afterStatus: after.status, goalY: after.path?.at(-1)?.y, sameVersion: E.colliders.version === ver0, rebuilt: E.characters._pathStats().built - built0 };
  E.dispose();
  return out;
};

/**
 * Open ground, every column one floor: a disc too wide to cross (a field collider), boxes on the ground and boxes hung 6 m up (a single-floor column is asked with no height, so a box at
 * any height blocks, as before floors came in). A coarse route across it, on threads 0 or 2, with the walkableAt and ground.height calls the sampling made.
 */
const openRun = async ({ threads }) => {
  const { mk, createEngine, world, colliders, characters } = threedogThreads;
  const E = mk(createEngine, 'frf-open' + threads, { threads });
  E.use(world(), colliders(), characters({ npcs: false }));
  await E.start(); E.dev.halt();
  const R = 150;
  E.colliders.add({ shape: 'field', fn: (x, z) => x * x + z * z < R * R, bounds: { minX: -R, maxX: R, minZ: -R, maxZ: R } });
  for (let i = 0; i < 12; i++) E.colliders.add({ shape: 'box', position: [-300 + i * 50, i % 2 ? 6 : 0, 170 + (i % 3) * 7], size: [6, 3, 18] });
  const calls = { walkable: 0, height: 0 }, C = E.colliders, G = E.ground, wa = C.walkableAt, gh = G.height;
  C.walkableAt = function (...a) { calls.walkable++; return wa.apply(this, a); };
  G.height = function (...a) { calls.height++; return gh.apply(this, a); };
  let got = null; E.characters.findPath({ x: -420, y: 0, z: 20 }, { x: 420, y: 0, z: 20 }, (path, status) => { got = { path, status }; }, { coarse: true });
  for (let i = 0; i < 20000 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); if (i % 4 === 0) await new Promise(r => setTimeout(r, 0)); }
  C.walkableAt = wa; G.height = gh;
  const out = { got: JSON.stringify(got), calls, blocks: E.characters._pathStats().built };
  E.dispose();
  return out;
};
/** The route and walkableAt count openRun gave before floors came into the portal graph (recorded on that code): a single-floor block must answer bit for bit the same */
const OPEN_BEFORE = {"got":"{\"path\":[{\"x\":-384,\"z\":26,\"c\":38.48528137423857},{\"x\":-320,\"z\":42,\"c\":70.6274169979695},{\"x\":-256,\"z\":56,\"c\":69.7989898732233},{\"x\":-246,\"z\":64,\"c\":13.313708498984766},{\"x\":-192,\"z\":74,\"c\":58.14213562373095},{\"x\":-128,\"z\":120,\"c\":83.05382386916236},{\"x\":-118,\"z\":128,\"c\":13.313708498984738},{\"x\":-64,\"z\":146,\"c\":61.455844122715746},{\"x\":0,\"z\":156,\"c\":68.14213562373095},{\"x\":64,\"z\":146,\"c\":68.14213562373095},{\"x\":88,\"z\":128,\"c\":31.45584412271569},{\"x\":128,\"z\":120,\"c\":43.31370849898474},{\"x\":192,\"z\":106,\"c\":69.79898987322326},{\"x\":256,\"z\":90,\"c\":70.62741699796948},{\"x\":320,\"z\":74,\"c\":70.62741699796948},{\"x\":330,\"z\":64,\"c\":14.142135623730951},{\"x\":384,\"z\":26,\"c\":69.74011537017759},{\"x\":420,\"z\":20}],\"status\":\"ok\"}","calls":{"walkable":132650,"height":132650},"blocks":62};

/**
 * A road under a bridge. Ground 400 x 120 m at 0; at x 0 a north-south wall (a collider box) open only over z -6..6; over the gap an east-west bridge, deck 5 m up over x -20..20,
 * z -6..6, with rail boxes on both sides (y 5, 1 m high). `ramps`: a ramp of slope 0.15 up to each end of the deck (the deck is walkable from the road; nothing but the ground under the ramps).
 * `snag`: the deck's east end shut by a box at its height (the deck is a dead end), and a box on the road under it (y 0, 4 m high: below the deck) just west of the gap, so the road
 * reaches the gap only round it while the deck runs straight to it. `z` moves the bridge and the gap north (z 0 is a block edge, where portals stand every 16 m and a route along it
 * has many legs; 32 is a block's middle).
 */
const bridgeLevel = `((THREE, { ramps = false, z = 0 } = {}) => {
  const g = new THREE.Group(), m = new THREE.MeshBasicMaterial(), L = 5 / 0.15;
  const part = (geo, name, x, y, z) => { const p = new THREE.Mesh(geo, m); p.name = name; p.position.set(x, y, z); g.add(p); };
  part(new THREE.PlaneGeometry(400, 120).rotateX(-Math.PI / 2), 'floor', 0, 0, 0);
  part(new THREE.PlaneGeometry(40, 12).rotateX(-Math.PI / 2), 'floor_deck', 0, 5, z);
  if (ramps) for (const s of [-1, 1]) part(new THREE.PlaneGeometry(Math.hypot(L, 5), 12).rotateX(-Math.PI / 2).rotateZ(-s * Math.atan(0.15)), 'floor_ramp', s * (20 + L / 2), 2.5, z);
  return g;
})`;
const bridgeBoxes = ({ snag = false, z = 0 } = {}) => [
  { position: [0, 0, (z - 76) / 2], size: [2, 10, z + 64] }, { position: [0, 0, (z + 76) / 2], size: [2, 10, 64 - z] },
  { position: [0, 0, z - 6], y: 5, size: [40, 1, 0.3] }, { position: [0, 0, z + 6], y: 5, size: [40, 1, 0.3] },
  ...(snag ? [{ position: [19, 0, z], y: 5, size: [2, 2, 12] }, { position: [-8, 0, z], y: 0, size: [8, 4, 10] }] : []),
];
/**
 * A flat-roofed house. Its walls are collider boxes 3 m thick and 6 m high (y 0: a roof asked at 6 m is above them) round x 100..124, z -12..12, the ground inside is its ground floor,
 * no stair; the roof (6 m) reaches 3 m past the walls on every side, so the columns under the eaves hold the roof and the ground. `ladder`: a nav link standing under the west eave,
 * both ends at x 98, z 0, one on the ground, one on the roof. A fence of boxes round the ground (x -190..190, z -55..55) closes the world, so a search that cannot reach the roof
 * runs dry over the few blocks inside instead of sampling its way out to its cap.
 */
const houseLevel = `(THREE => {
  const g = new THREE.Group(), m = new THREE.MeshBasicMaterial();
  const part = (geo, name, x, y, z) => { const p = new THREE.Mesh(geo, m); p.name = name; p.position.set(x, y, z); g.add(p); };
  part(new THREE.PlaneGeometry(400, 120).rotateX(-Math.PI / 2), 'floor', 0, 0, 0);
  part(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), 'floor_roof', 112, 6, 0);
  return g;
})`;
const houseBoxes = () => [
  { position: [101.5, 0, 0], y: 0, size: [3, 6, 24] }, { position: [122.5, 0, 0], y: 0, size: [3, 6, 24] },
  { position: [112, 0, -10.5], y: 0, size: [24, 6, 3] }, { position: [112, 0, 10.5], y: 0, size: [24, 6, 3] },
  { position: [-193, 0, 0], size: [6, 10, 122] }, { position: [193, 0, 0], size: [6, 10, 122] }, { position: [0, 0, -58], size: [392, 10, 6] }, { position: [0, 0, 58], size: [392, 10, 6] },
];
const LADDER = { id: 'ladder', from: { x: 98, y: 0, z: 0 }, to: { x: 98, y: 6, z: 0 } };

/**
 * One ask on a level built in code with collider boxes ({ position, y?, size }) and, given links, a nav that holds them (its mesh is waited for: the links are read off it):
 * the answer and, for a fine ask, the legs the portal route handed the fine search (the handle findPath returns holds them)
 */
const floorsRun = async ({ scene, sceneOpts, boxes, links, from, to, coarse, threads, tag }) => {
  const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
  const E = mk(T.createEngine, 'frf-' + tag + threads, { threads });
  E.use(T.world(), T.colliders(), T.characters({ npcs: false }), T.level({ scene: eval(scene)(THREE, sceneOpts) }), ...(links ? [T.nav({ links })] : []));
  await E.start(); E.dev.halt();
  if (links) for (let i = 0; i < 400 && !E.nav.ready; i++) await new Promise(r => setTimeout(r, 50));
  for (const b of boxes) E.colliders.add({ shape: 'box', ...b });
  let got = null; const h = E.characters.findPath(from, to, (path, status) => { got = { path, status }; }, { coarse });
  for (let i = 0; i < 6000 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); if (i % 4 === 0) await new Promise(r => setTimeout(r, 0)); }
  const out = { status: got?.status ?? 'unanswered', path: got?.path ?? null, got: JSON.stringify(got), legs: JSON.stringify(h.legs ?? null), navReady: links ? E.nav.ready : null };
  E.dispose();
  return out;
};

/**
 * A dense town: the block x 0..64, z 0..64 built over with 4 x 4 solid houses (collider boxes 16 x 6 x 16, y 0) roofed at 6 m edge to edge, on ground 400 x 400. Every column
 * there has the roof over the ground, so every lattice point is sampled on two floors (the worst block for sampling): the fixed steps it takes to sample, with the ground calls.
 */
const townRun = async ({ threads }) => {
  const { mk } = threedogThreads, T = threedogThreads.all, THREE = threedogThreads.THREE;
  const g = new THREE.Group(), m = new THREE.MeshBasicMaterial();
  const part = (geo, name, x, y, z) => { const p = new THREE.Mesh(geo, m); p.name = name; p.position.set(x, y, z); g.add(p); };
  part(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), 'floor', 0, 0, 0);
  for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) part(new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2), 'floor_roof', 8 + 16 * i, 6, 8 + 16 * k);
  const E = mk(T.createEngine, 'frf-town' + threads, { threads });
  E.use(T.world(), T.colliders(), T.characters({ npcs: false }), T.level({ scene: g }));
  await E.start(); E.dev.halt();
  for (let i = 0; i < 4; i++) for (let k = 0; k < 4; k++) E.colliders.add({ shape: 'box', position: [8 + 16 * i, 0, 8 + 16 * k], y: 0, size: [16, 6, 16] });
  const calls = { walkable: 0, height: 0 }, C = E.colliders, G = E.ground, wa = C.walkableAt, gh = G.height;
  C.walkableAt = function (...a) { calls.walkable++; return wa.apply(this, a); };
  G.height = function (...a) { calls.height++; return gh.apply(this, a); };
  // the route's first block is the town's (the search asks for its start block first): the steps until one block is built are that block's
  E.characters.findPath({ x: 32, y: 6, z: 32 }, { x: 182, y: 0, z: 32 }, () => {}, { coarse: true });
  let steps = 0;
  for (; steps < 2000 && E.characters._pathStats().built < 1; steps++) { E.dev.step(1 / 60, { render: false, describe: false }); if (steps % 4 === 0) await new Promise(r => setTimeout(r, 0)); }
  C.walkableAt = wa; G.height = gh;
  const out = { steps, built: E.characters._pathStats().built, calls };
  E.dispose();
  return out;
};

export const specs = [
  {
    name: 'far route floors: open ground, one floor everywhere -- the route and the walkableAt calls are bit for bit those before floors came in (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const a = await ev(openRun, { threads: 0 }), b = await ev(openRun, { threads: 2 });
      console.log('open ground calls (threads 0):', J({ calls: a.calls, blocks: a.blocks, before: OPEN_BEFORE && { calls: OPEN_BEFORE.calls, blocks: OPEN_BEFORE.blocks } }));
      check('the route is found and goes round the disc', /"status":"ok"/.test(a.got), a.got);
      check('the same route as before floors came in', !!OPEN_BEFORE && a.got === OPEN_BEFORE.got, J({ now: a.got, before: OPEN_BEFORE?.got }));
      check('the same walkableAt calls and blocks as before', !!OPEN_BEFORE && a.calls.walkable === OPEN_BEFORE.calls.walkable && a.blocks === OPEN_BEFORE.blocks, J({ now: a.calls, before: OPEN_BEFORE?.calls, blocks: [a.blocks, OPEN_BEFORE?.blocks] }));
      check('same answer from the workers', a.got === b.got, J({ a: a.got, b: b.got }));
    },
  },
  {
    name: 'far route floors: a level switch behind the same colliders samples the blocks again, and the route answers the new ground (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const a = await ev(switchRun, { scene: deckLevel, threads: 0 }), b = await ev(switchRun, { scene: deckLevel, threads: 2 });
      check('the setup was real: the colliders\' version is the same across the switch', a.sameVersion && b.sameVersion, J({ a, b }));
      check('the blocks are sampled again on the new level (threads 0 and 2)', a.rebuilt > 0 && b.rebuilt > 0, J({ a, b }));
      check('the new level\'s answer: no path, or a goal on the ground (no deck there now)', ['noPath', 'ok'].includes(a.afterStatus) && (a.afterStatus === 'noPath' || a.goalY === undefined || Math.abs(a.goalY) < 0.5), J(a));
      check('same answers from the workers', a.before === b.before && a.after === b.after, J({ a, b }));
    },
  },
  {
    name: 'far route floors: under a bridge with no way up, the route takes the road through the gap, never the deck (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const ask = threads => ev(floorsRun, { scene: bridgeLevel, boxes: bridgeBoxes(), from: { x: -150, y: 0, z: 0 }, to: { x: 150, y: 0, z: 0 }, coarse: true, threads, tag: 'bridge' });
      const a = await ask(0), b = await ask(2), pts = a.path ?? [], gap = pts.filter(p => Math.abs(p.x) < 1);
      check('the route is found', a.status === 'ok', a.got);
      check('it crosses x 0 in the gap (|z| < 6) on the road: a portal there with its floor, y < 1', gap.length > 0 && gap.every(p => Math.abs(p.z) < 6 && p.y !== undefined && p.y < 1), a.got);
      check('no point of the route is on the deck (y > 1)', pts.every(p => !(p.y > 1)), a.got);
      check('same answer from the workers', a.got === b.got, J({ a: a.got, b: b.got }));
    },
  },
  {
    name: 'far route floors: a nav ladder under a roof\'s eave joins the ground to the roof by its ends\' heights; without it the roof is out of reach (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const ask = (threads, links) => ev(floorsRun, { scene: houseLevel, boxes: houseBoxes(), links, from: { x: -40, y: 0, z: 0 }, to: { x: 112, y: 6, z: 0 }, coarse: true, threads, tag: 'house' + links.length });
      const a = await ask(0, [LADDER]), b = await ask(2, [LADDER]), none = await ask(0, []), pts = a.path ?? [];
      check('the setup was real: the nav mesh was made (its links are what the portal graph reads)', a.navReady && b.navReady && none.navReady, J({ a: a.navReady, b: b.navReady, none: none.navReady }));
      check('the route is found', a.status === 'ok', a.got);
      const i = pts.findIndex(p => Math.abs(p.x - 98) < 1 && Math.abs(p.z) < 1 && p.y !== undefined && p.y < 1);
      check('it reaches the ladder\'s ground end, then its roof end', i >= 0 && Math.abs(pts[i + 1]?.x - 98) < 1 && Math.abs(pts[i + 1]?.z) < 1 && pts[i + 1]?.y > 5, a.got);
      check('the goal is on the roof (the floor the search picked)', Math.abs(pts.at(-1)?.y - 6) < 0.5, a.got);
      check('without the ladder: no path (the walls and the roof\'s edge shut the roof off the lattice)', none.status === 'noPath', none.got);
      check('same answer from the workers', a.got === b.got, J({ a: a.got, b: b.got }));
    },
  },
  {
    name: 'far route floors: the fine legs ask for the floor of the portal they end at (a road under a bridge with ramps, the road snagged before the gap) (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const ask = threads => ev(floorsRun, { scene: bridgeLevel, sceneOpts: { ramps: true, z: 32 }, boxes: bridgeBoxes({ snag: true, z: 32 }), from: { x: -60, y: 0, z: 32 }, to: { x: 120, y: 0, z: 32 }, coarse: false, threads, tag: 'legs' });
      const a = await ask(0), b = await ask(2), legs = JSON.parse(a.legs) ?? [], leg = legs.find(l => Math.abs(l.g.x) < 1);
      check('the route is found and its first legs refined', ['ok', 'partial'].includes(a.status) && legs.length > 0, J({ status: a.status, legs: a.legs }));
      check('a leg ends at the gap\'s portal and asks for its floor, the road (g.y = 0)', !!leg && leg.g.y !== undefined && Math.abs(leg.g.y) < 0.5, a.legs);
      check('the refined path stays on the road (every point y < 1)', (a.path ?? []).length > 0 && a.path.every(p => p.y < 1), a.got);
      check('same answer from the workers', a.got === b.got && a.legs === b.legs, J({ a: [a.got, a.legs], b: [b.got, b.legs] }));
    },
  },
  {
    name: 'far route floors: a dense town block (every column a roof over the ground) is sampled in a printed number of steps, sliced by ground calls, a column with floors counted dearer (threads test page)',
    url: PAGE,
    timeout: 240000,
    async run({ check, ev }) {
      const a = await ev(townRun, { threads: 0 }), b = await ev(townRun, { threads: 2 });
      console.log('dense town block:', J({ threads0: a, threads2: b }));
      check('the block is sampled (threads 0 and 2)', a.built >= 1 && b.built >= 1, J({ a, b }));
    },
  },
];
