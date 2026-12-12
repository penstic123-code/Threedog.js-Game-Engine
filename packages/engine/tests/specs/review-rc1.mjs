// Pathfinding, NPC logic, navigation and camera collision fixes: one item per root cause, each fails with its fix reverted.
//   findPath with no collision and no nav module, A* start and goal in one cell, a far route used up, a wanderer's unreachable target,
//   terrain navmesh and 'field' areas, camera occlusion by a box with its own y

import { findPath } from '../../modules/characters/astar.js';

export const specs = [
  {
    name: 'rc1: findPath with neither the collision nor the nav module installed answers notReady instead of throwing',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, characters, mk } = threedogThreads;
        const E = mk(createEngine, 'rc1-nomod', { threads: 0 });
        E.use(world(), characters({ npcs: false }));
        await E.start(); E.dev.halt();
        let got = null, threw = null;
        try { E.characters.findPath({ x: 0, y: 0, z: 0 }, { x: 20, y: 0, z: 5 }, (path, status) => { got = { path, status }; }); } catch (err) { threw = String(err); }
        for (let i = 0; i < 600 && !got && !threw; i++) E.dev.step(1 / 60, { render: false, describe: false });
        E.dispose();
        return { got, threw };
      });
      const J = JSON.stringify(r);
      check('no throw', !r.threw, J);
      check("the callback gets 'notReady': no provider can answer", r.got?.status === 'notReady' && r.got.path === null, J);
    },
  },
  {
    name: 'rc1: A* with the start and the goal in one cell does not go through a thin wall between them (the way round, or null when walled in)',
    url: '/tests/nav/index.html',   // the runner wants a page; the check itself is plain node
    async run({ check }) {
      const step = 1.6, opt = { step, maxNodes: 3000, legClear: undefined };
      // a fence on x = 0 from z = -2 to 2, 0.3 thick: both ends stand in the cell (0, 0) at the default radius's 1.6 m step
      const fence = (x, z) => Math.abs(x) < 0.15 && Math.abs(z) < 2;
      const crossesFence = (ax, az, bx, bz) => { for (let k = 0; k <= 200; k++) if (fence(ax + (bx - ax) * k / 200, az + (bz - az) * k / 200)) return true; return false; };
      const legClear = (ax, az, ay, bx, bz) => !crossesFence(ax, az, bx, bz);
      const path = findPath((x, z) => !fence(x, z), -0.6, 0, 0.6, 0, { ...opt, legClear });
      let through = !path;
      for (let i = 0; path && i + 1 < path.length; i++) if (crossesFence(path[i].x, path[i].z, path[i + 1].x, path[i + 1].z)) through = true;
      check('a path is found and no leg of it crosses the fence', !!path && !through, JSON.stringify(path));
      check('it goes round an end of the fence', !!path && path.length > 2 && path.some(p => Math.abs(p.z) >= 2), JSON.stringify(path));
      const open = findPath(() => true, -0.6, 0, 0.6, 0, { ...opt, legClear: () => true });
      check('without a wall it is still straight to the goal', open?.length <= 2 && open.at(-1).x === 0.6, JSON.stringify(open));
      // the goal inside a closed ring of wall (radius 1 about it): no way in
      const ring = (ax, az, bx, bz) => { const d = (x, z) => Math.hypot(x - 0.6, z); return (d(ax, az) < 1) !== (d(bx, bz) < 1); };
      const sealed = findPath(() => true, -0.6, 0, 0.6, 0.2, { ...opt, legClear: (ax, az, ay, bx, bz) => !ring(ax, az, bx, bz) });
      check('a goal walled in has no path', sealed === null, JSON.stringify(sealed));
    },
  },
  {
    name: 'rc1: walkAlong chases a goal that moves on less than 4 m after the route was used up',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, colliders, characters, mk } = threedogThreads;
        const E = mk(createEngine, 'rc1-chase', { threads: 0 });
        E.use(world(), colliders(), characters({ npcs: false }));
        await E.start(); E.dev.halt();
        E.world.add({ id: 'rc1-chaser', kind: 'rc1', position: [0, E.ground.height(0, 0), 0] });
        const walk = async (goal, steps) => { for (let i = 0; i < steps; i++) { E.characters.walkAlong('rc1-chaser', goal, 1); E.dev.step(1 / 20, { render: false, describe: false }); } return E.world.get('rc1-chaser').position.x; };
        const first = await walk({ x: 10, z: 0 }, 60);
        const second = await walk({ x: 13, z: 0 }, 60);
        E.dispose();
        return { first, second };
      });
      const J = JSON.stringify(r);
      check('the first route ends at its goal', Math.abs(r.first - 10) < 0.01, J);
      check('the chaser goes on to the goal 3 m further', Math.abs(r.second - 13) < 0.01, J);
    },
  },
  {
    name: 'rc1: a near wanderer whose target has no way there picks another one instead of asking for it for ever (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const e = engine, W = e.world;
        e.dev.halt();
        const { x, z } = e.players.local.character.position;
        // the target sits inside a solid block 12 m away; the rest of the ground is open
        const T = { x: x + 12, z: z + 4 };
        const wall = e.colliders.add({ shape: 'box', position: [T.x, e.ground.height(T.x, T.z), T.z], size: [6, 6, 6] });
        const npc = e.characters.npcs.add({ id: 'rc1-w', behavior: 'wander', mind: { radius: 30, pause: [0, 0] }, position: [x + 3, 0, z + 3] });
        W.refresh(); e.dev.step(0.2);
        const rec = W.get('rc1-w');
        rec.mind.target = { ...T }; rec.mind.wait = 0;
        let changed = false, seconds = 0, sawNoPath = false;
        for (; seconds < 20 && !changed; seconds += 0.1) {
          e.dev.step(0.1, { render: false, describe: false });
          sawNoPath ||= rec.nav.noPath === true;
          changed = !rec.mind.target || rec.mind.target.x !== T.x || rec.mind.target.z !== T.z;
        }
        wall.remove();
        return { built: !!npc.character, changed, seconds, sawNoPath };
      });
      const J = JSON.stringify(r);
      check('the NPC has a model (the near behaviour ran)', r.built, J);
      check('its unreachable target was dropped', r.changed, J);
    },
  },
  {
    name: 'rc1: the terrain navmesh leaves out a blocked field (a river) added after its tiles were cut, and puts it back when the field goes (threads test page)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'rc1-field', { threads: false });
        E.use(T.world(), T.terrain({ height: () => 0, viewDistance: 100 }), T.colliders(), T.characters({ npcs: false }), T.nav());
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const step = () => E.dev.step(1 / 60, { render: false, describe: false });
          const settle = async () => { for (let i = 0; i < 300 && (i < 3 || [...E.nav.terrain.tiles.values()].some(t => t.dirty || t.busy)); i++) { step(); await new Promise(res => setTimeout(res, 1)); } };
          const wide = async () => {
            let got = null; E.characters.findPath([0, 0, 0], [24, 0, 0], (path, status) => { got = { path, status }; });
            for (let i = 0; i < 600 && !got; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
            return { status: got?.status, wide: Math.max(0, ...(got?.path ?? []).map(p => Math.abs(p.z))) };
          };
          const before = await wide();   // tiles are cut by this first ask
          // a river: a 6 m wide strip across the way, long enough that the way round is wide of the straight line
          const river = E.colliders.add({ shape: 'field', fn: x => x > 9 && x < 15, bounds: { minX: 9, maxX: 15, minZ: -6, maxZ: 6 } });
          await settle();
          const during = await wide();
          river.remove();
          await settle();
          const after = await wide();
          return { before, during, after };
        } finally { E.dispose(); }
      });
      const J = JSON.stringify(r);
      check('before the field the path is straight', r.before.status === 'ok' && r.before.wide < 1, J);
      check('with the field the path goes round it', r.during.status === 'ok' && r.during.wide > 5, J);
      check('with the field gone it is straight again', r.after.status === 'ok' && r.after.wide < 1, J);
    },
  },
  {
    name: 'rc1: camera occlusion by a box with its own height: a wall upstairs does not pull the camera in below it, one at the line of sight does (threads test page)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, colliders, mk } = threedogThreads;
        const E = mk(createEngine, 'rc1-cam', { threads: 0 });
        E.use(world(), colliders());
        await E.start(); E.dev.halt();
        const C = E.colliders, from = { x: 0, y: 1.7, z: 0 }, to = { x: 10, y: 1.7, z: 0 };
        const out = { free: C.cameraDistance(from, to, 10) };
        // 4 m high, its bottom at y = 5: the line of sight at 1.7 m passes under it
        let b = C.add({ shape: 'box', position: [5, 0, 0], y: 5, size: [2, 4, 4] });
        out.above = C.cameraDistance(from, to, 10); b.remove();
        // 4 m high from the ground: in the way
        b = C.add({ shape: 'box', position: [5, 0, 0], size: [2, 4, 4] });
        out.atHeight = C.cameraDistance(from, to, 10); b.remove();
        // a box with no y of its own, low (0.5 m): under the line of sight too
        b = C.add({ shape: 'box', position: [5, 0, 0], size: [2, 0.5, 4] });
        out.low = C.cameraDistance(from, to, 10); b.remove();
        E.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      check('a clear line is the wanted distance', r.free === 10, J);
      check('a box above the line of sight does not pull the camera in', r.above === 10, J);
      check('a box at the line of sight does, to its near face less the pad', r.atHeight < 5 && r.atHeight > 2, J);
      check('a low box under the line of sight does not', r.low === 10, J);
    },
  },
];
