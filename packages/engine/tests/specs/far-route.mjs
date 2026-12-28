// Far NPCs walk the coarse route (modules/characters/routeWalk.js, pathCoarse.js): the portal graph reaches across a 20 km world and round a volcano, a far NPC takes about as long as a near one,
// a very slow walker is not "stuck", and the route is part of the save.
export const specs = [
  {
    name: 'far route: fixed calendar, elevated link and shared stand-in ownership',
    url: '/tests/threads/',
    async run({ check }) {
      const { alongRoute } = await import('../../modules/characters/routeWalk.js');
      const walker = { id: 'walker', position: { y: 2 }, look: { radius: 1, passes: ['gate'] } }, requests = [];
      const host = { control: { movement: { height: 1.8 } }, time: { tick: 1 }, colliders: {}, characters: {
        findPath(from, to, done, opts) { const h = { from, to, done, opts, remove() { this.cancelled = true; } }; requests.push(h); return h; },
      } };
      const move = y => alongRoute(host, { get: () => walker }, walker, 0, 0, { x: 50, y, z: 0 }, 1);
      move(2); move(2.1); move(8); requests[0].done([{ x: 5, z: 0 }]);
      check('a floor change rejects the old result and preserves distance owed', requests.length === 2 && requests[0].cancelled
        && requests[0].from.y === 2 && !walker.nav.route.pts && walker.nav.route.owed === 3);
      walker.look.passes.push('door'); move(8);
      check('in-place edits invalidate the route policy', requests.length === 3 && requests[2].opts.radius === 1 && requests[2].opts.passes.includes('door'));
      const { advance, settle } = await import('../../modules/characters/npcSim.js');
      const { buildNpcStandIn, releaseStandMaterials } = await import('../../modules/characters/npcView.js');
      const { MeshBasicMaterial } = await import('three/webgpu');
      const rec = { id: 'walker', position: { x: 0, y: 0, z: 0 }, nav: {}, speed: 1,
        schedule: [{ at: 0, x: -10, z: 0 }, { at: 0.5, x: 10, z: 0 }], arriveDistance: 0.1 };
      const world = { inZone: () => true, simNow: () => 0, move: (_, p) => Object.assign(rec.position, p) };
      const e = { world, time: { now: () => 0, speed: 1, scale: () => 1 }, events: { emit() {} }, control: { movement: { stepHeight: 0.3 } },
        calendar: { timeOfDay: 0.75, dayLength: Infinity }, ground: { height: (x, z, y) => y >= 4 ? 4 : 0 } };
      advance(e, world, rec, 1);
      check('a fixed time of day keeps the current destination while the NPC walks', rec.position.x === 1);
      rec.nav.link = { to: { x: 2, y: 4, z: 0 } };
      settle(e, world, rec, 1, 0, true);
      check('the landing uses the destination floor', rec.position.y === 4);
      const base = new MeshBasicMaterial(), material = body => buildNpcStandIn({ characters: { material: base } }, { look: { colors: { body } } }).children[0].material;
      const plain = material(), black = material(0), painted = material(5);
      const counts = [0, 0, 0];
      [base, black, painted].forEach((m, i) => m.addEventListener('dispose', () => counts[i]++));
      releaseStandMaterials(base); releaseStandMaterials(base);
      check('only owned material copies are disposed, once each', plain === base && counts.join() === '0,1,1', JSON.stringify(counts));
      base.dispose();
    },
  },
  {
    name: 'far route: 20 km across a volcano -- a coarse route from one side of a 3 km blocked disc to the other is found (more blocks than the old 1500 cap) and goes round it (threads test page)',
    url: '/tests/threads/',
    timeout: 600000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, colliders, characters, mk } = threedogThreads;
        const E = mk(createEngine, 'volcano', { threads: 0 });
        E.use(world(), colliders(), characters({ npcs: false }));
        await E.start(); E.dev.halt();
        const R = 3000;
        E.colliders.add({ shape: 'field', fn: (x, z) => x * x + z * z < R * R, bounds: { minX: -R, maxX: R, minZ: -R, maxZ: R } });
        // the ground calls the sampling makes (printed with the bytes held: the memory budget and the slicing are sized by these)
        const calls = { walkable: 0, height: 0 }, C = E.colliders, G = E.ground, wa = C.walkableAt, gh = G.height;
        C.walkableAt = function (...a) { calls.walkable++; return wa.apply(this, a); };
        G.height = function (...a) { calls.height++; return gh.apply(this, a); };
        let got = null; E.characters.findPath({ x: -10000, y: 0, z: 200 }, { x: 10000, y: 0, z: 200 }, (path, status) => { got = { path, status }; }, { coarse: true });
        let steps = 0;
        while (!got && steps < 200000) { E.dev.step(1 / 60, { render: false, describe: false }); steps++; if (steps % 40 === 0) await new Promise(r => setTimeout(r, 0)); }
        const p = got?.path ?? [];
        let len = 0; for (let i = 1; i < p.length; i++) len += Math.hypot(p[i].x - p[i - 1].x, p[i].z - p[i - 1].z);
        C.walkableAt = wa; G.height = gh;
        const st = E.characters._pathStats();
        const out = { status: got?.status ?? 'unanswered', n: p.length, len, reach: Math.max(0, ...p.map(q => Math.abs(q.z))), blocks: st.built, held: st.blocks, bytes: st.bytes, calls, steps };
        E.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      console.log('volcano:', JSON.stringify({ blocks: r.blocks, held: r.held, bytes: r.bytes, calls: r.calls, steps: r.steps }));
      check('the route is found', r.status === 'ok' && r.n > 2, J);
      check('it goes round the disc (reaches past z 3000 at its widest) and is not absurdly long (< 1.6 x the 20 km line)', r.reach > 3000 && r.len < 32000, J);
      check('it needed more blocks than the old cap of 1500', r.blocks > 1500, J);
    },
  },
  {
    name: 'far route: near and far NPCs take the same time over the same ground; a 0.05 m/s walker is not asked a path again and again; the route survives a save (open world)',
    url: '/?cutscene=skip',
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, P = engine.players.local.character, S = engine.calendar, home = P.position.clone();
        // the ground around the spawn slopes into the sea within ~100 m: a goal in water is no walkable lattice cell, and no route reaches it (nor does a near walker). So the whole scene moves to the nearest origin whose 150 x 130 m patch (A, B, the gap and the way between) is dry and walkable
        const dry = (x, z) => { const h = engine.ground.height(x, z); return h > engine.ground.water(x, z, h) + 1 && engine.ground.slope(x, z) < 0.3 && engine.colliders.walkableAt(x, z); };
        let o = null;
        for (let r = 0; r < 3000 && !o; r += 150) for (let k = 0; k < 8 && !o; k++) {
          const c = { x: home.x + Math.cos(k * Math.PI / 4) * r, z: home.z + Math.sin(k * Math.PI / 4) * r }; let ok = true;
          for (let dx = 0; dx <= 150 && ok; dx += 10) for (let dz = 0; dz <= 130 && ok; dz += 10) ok = dry(c.x + dx, c.z + dz);
          if (ok) o = c;
        }
        if (!o) return { noDryPatch: true };
        home.x = o.x; home.z = o.z;
        // B is 110 m off (past FINE_MAX 96: a route, not the straight line) behind a wall with a gap 70 m to the side, so the way round is ~2x the line and a far walker that took the line would arrive far too early
        const A = { x: home.x + 20, z: home.z + 20 }, B = { x: home.x + 130, z: home.z + 20 }, gapZ = home.z + 100;
        const walls = [{ z0: home.z - 250, z1: gapZ - 10 }, { z0: gapZ + 10, z1: home.z + 350 }].map(w => engine.colliders.add({ shape: 'box', position: [home.x + 75, home.y, (w.z0 + w.z1) / 2], size: [2, 8, w.z1 - w.z0] }));
        // minutes of game time an NPC needs from A to B: the schedule sends it at 00:10, the player stands beside it (near, model walks) or 600 m off (far, the route)
        const trip = async (id, playerAt, follow) => {
          S.timeOfDay = 0.1 / 24;
          const npc = engine.characters.npcs.add({ id, name: id, position: A, speed: 4, schedule: [{ at: '00:00', position: A }, { at: '00:10', position: B }] });
          P.placeAt(playerAt); engine.dev.step(3);
          let steps = 0, maxZ = -Infinity; const t0 = Date.now();
          // the route comes through the path worker: the page must reach its message queue between steps
          while (Math.hypot(npc.data.position.x - B.x, npc.data.position.z - B.z) > 2 && steps < 2500 && Date.now() - t0 < 100000) {
            engine.dev.step(1 / 20, { render: false }); steps++; maxZ = Math.max(maxZ, npc.data.position.z);
            // a near walker stays near: the player keeps 17 m off it (its avoidance steer only pushes within a few metres, which a walker measured against a far one must not feel), else it walks out of the model radius and the far walk takes over midway (what is measured is the model's walk)
            if (follow && steps % 20 === 0) P.placeAt({ x: npc.data.position.x + 12, z: npc.data.position.z - 12 });
            if (steps % 10 === 0) await new Promise(r => setTimeout(r, 0));
          }
          const out = { steps, maxZ, gapZ, route: npc.data.nav.route && { pts: npc.data.nav.route.pts?.length, owed: npc.data.nav.route.owed, failed: npc.data.nav.route.failed }, at: { ...npc.data.position } }; npc.remove?.(); return out;
        };
        // far first: it pays the cold block sampling with owed distance, a near walker would stand for it and the order of the two would be measured, not the walk
        const far = await trip('fr-far', { x: home.x + 600, z: home.z });
        const near = await trip('fr-near', { x: A.x + 12, z: A.z - 12 }, true);
        for (const w of walls) w.remove();
        // a 0.05 m/s walker near the player: asked for a path how many times in 20 s
        P.placeAt({ x: A.x + 3, z: A.z - 3 }); engine.dev.step(3);
        let asked = 0; const find = engine.characters.findPath; engine.characters.findPath = (...a) => { asked++; return find.apply(engine.characters, a); };
        S.timeOfDay = 0.1 / 24;
        engine.characters.npcs.add({ id: 'fr-slow', name: 'slow', position: A, speed: 0.05, schedule: [{ at: '00:00', position: A }, { at: '00:10', position: { x: A.x + 10, z: A.z } }] });
        engine.dev.step(20, { render: false });
        engine.characters.findPath = find;
        // the route in a save: a far NPC with a goal 300 m off asks for its route, the save carries it
        const NF = { x: home.x + 300, z: home.z };
        const saver = engine.characters.npcs.add({ id: 'fr-save', name: 'save', position: A, speed: 1.4, schedule: [{ at: '00:00', position: A }, { at: '00:10', position: NF }] });
        P.placeAt({ x: home.x + 900, z: home.z }); engine.dev.step(3);
        // the route comes through the path worker: the page must reach its message queue between steps
        for (let i = 0; i < 600 && !saver.data.nav.route?.pts?.length; i++) { engine.dev.step(1 / 20, { render: false }); await new Promise(r => setTimeout(r, 0)); }
        engine.saves.save('fr');
        const before = JSON.stringify(saver.data.nav.route);
        W.set('fr-save', { nav: { ...saver.data.nav, route: null } });
        await engine.saves.load('fr');
        return { near, far, asked, before, after: JSON.stringify(W.get('fr-save').nav.route) };
      });
      const J = JSON.stringify(r);
      if (r.noDryPatch) return check('a dry 150 x 130 m patch exists within 3 km of the spawn', false, J);
      check('near and far NPCs arrive within 10% of each other in time', Math.abs(r.near.steps - r.far.steps) / Math.max(r.near.steps, r.far.steps) < 0.1, J);
      // the way round the wall is ~2.4 x the 110 m line (20 steps a second at 4 m/s: the line is 550 steps): a walker that took the line, or cut the wall between two portals, would be far under 1.3 x that
      check('both took the way round, not the line (over 1.3 x the straight-line time)', r.near.steps > 715 && r.far.steps > 715, J);
      check('a 0.05 m/s walker asks for a path at most twice in 20 s', r.asked <= 2, J);
      check('the route is in the save: rec.nav.route comes back unchanged after a load', r.before && /"pts":\[\{/.test(r.before) && r.after === r.before, J);
    },
  },
  {
    name: 'far route: a far NPC standing in a wall (a portal point between two blocks) is moved out by the spawn search and keeps its route: no new route is asked, no move-and-ask loop',
    url: '/?cutscene=skip',
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, P = engine.players.local.character, S = engine.calendar, home = P.position.clone();
        const A = { x: home.x + 20, z: home.z + 20 }, G = { x: home.x + 320, z: home.z + 20 }, M = { x: home.x + 60, z: home.z + 20 };
        P.placeAt({ x: home.x + 900, z: home.z }); engine.dev.step(3);
        S.timeOfDay = 0.1 / 24;
        const npc = engine.characters.npcs.add({ id: 'fr-wall', name: 'wall', position: A, speed: 1.4, schedule: [{ at: '00:00', position: A }, { at: '00:10', position: G }] });
        for (let i = 0; i < 600 && !npc.data.nav.route?.pts?.length; i++) { engine.dev.step(1 / 20, { render: false }); await new Promise(r => setTimeout(r, 0)); }
        const rec = W.get('fr-wall');
        const wall = engine.colliders.add({ shape: 'box', position: [M.x, rec.position.y, M.z], size: [10, 8, 10] });
        W.move('fr-wall', { x: M.x, y: rec.position.y, z: M.z }); rec.nav.route.x = M.x; rec.nav.route.z = M.z;
        let asked = 0; const find = engine.characters.findPath; engine.characters.findPath = (...a) => { asked++; return find.apply(engine.characters, a); };
        // far NPCs act every few steps (farEvery): step until it has acted on the wall
        for (let i = 0; i < 100 && Math.hypot(rec.position.x - M.x, rec.position.z - M.z) < 1e-6; i++) engine.dev.step(1 / 20, { render: false });
        const route = rec.nav.route, p = rec.position;
        const out = { asked: 0, moved: Math.hypot(p.x - M.x, p.z - M.z), routeKept: !!route?.pts?.length, routeAt: route && Math.hypot(route.x - p.x, route.z - p.z) };
        for (let i = 0; i < 40; i++) engine.dev.step(1 / 20, { render: false });
        out.asked = asked; engine.characters.findPath = find; wall.remove();
        return out;
      });
      const J = JSON.stringify(r);
      check('the spawn search moved it out of the wall (the setup was real)', r.moved > 1, J);
      check('its route follows the move: route.x/z is where the record stands', r.routeKept && r.routeAt < 1, J);
      check('no route was asked again over the next 2 s', r.asked === 0, J);
    },
  },
  {
    name: 'far route: a coarse route lands while the page steps without reading worker replies (the main thread searches a late one, the same answer); a canceled ask frees its slot (open world)',
    url: '/?cutscene=skip',
    timeout: 180000,
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const C = engine.characters, p = engine.players.local.character.position;
        // a dry 150 x 130 m patch (the spawn slopes into the sea): A and B 110 m apart on it, past FINE_MAX, so the ask is a route with an answer, not a noPath
        const dry = (x, z) => { const h = engine.ground.height(x, z); return h > engine.ground.water(x, z, h) + 1 && engine.ground.slope(x, z) < 0.3 && engine.colliders.walkableAt(x, z); };
        let o = null;
        for (let r = 0; r < 3000 && !o; r += 150) for (let k = 0; k < 8 && !o; k++) {
          const c = { x: p.x + Math.cos(k * Math.PI / 4) * r, z: p.z + Math.sin(k * Math.PI / 4) * r }; let ok = true;
          for (let dx = 0; dx <= 150 && ok; dx += 10) for (let dz = 0; dz <= 130 && ok; dz += 10) ok = dry(c.x + dx, c.z + dz);
          if (ok) o = c;
        }
        if (!o) return { noDryPatch: true };
        const A = { x: o.x + 20, z: o.z + 20 }, B = { x: o.x + 130, z: o.z + 20 }, D = { x: o.x + 20, z: o.z + 125 };
        // two asks fill both coarse slots and are canceled: the third must still be searched (a canceled ask holding a slot left far NPCs standing)
        const dead = [C.findPath(A, D, () => {}, { coarse: true }), C.findPath(D, B, () => {}, { coarse: true })];
        engine.dev.step(1 / 60, { render: false });
        dead.forEach(h => h.remove());
        // no await between steps: the path worker's reply can never be read, so only the main thread's own search can answer
        let sync = null, steps = 0;
        C.findPath(A, B, (path, status) => { sync = { path, status }; }, { coarse: true });
        for (; steps < 3000 && !sync; steps++) engine.dev.step(1 / 60, { render: false });
        // the same ask, stepped as a game runs (the event loop between steps): the worker's answer
        let free = null;
        C.findPath(A, B, (path, status) => { free = { path, status }; }, { coarse: true });
        for (let i = 0; i < 3000 && !free; i++) { engine.dev.step(1 / 60, { render: false }); if (i % 5 === 0) await new Promise(res => setTimeout(res, 0)); }
        return { threads: engine.threads.size, steps, sync: sync && JSON.stringify(sync), free: free && JSON.stringify(free) };
      });
      const J = JSON.stringify(r);
      check('the page runs path workers (else the case is not tested)', r.threads > 0, J);
      check('a dry patch was found (the setup was real)', !r.noDryPatch, J);
      check('a coarse route lands within 3000 synchronous steps, and is a route', !!r.sync && r.steps < 3000 && /"status":"ok"/.test(r.sync), J);
      check('the late route answers what the worker answers', r.sync === r.free, J);
    },
  },
  {
    name: 'far route: findSpawn moves a point off walkable ground (in the sea, on a cliff) to about the nearest good spot a dense scan finds, not the first hit of a sparse spiral (open world)',
    url: '/?cutscene=skip',
    timeout: 120000,
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const C = engine.characters, G = engine.ground, p = engine.players.local.character.position;
        // the spot rule of findSpawn's defaults: dry by waterMargin 0.5, slope under 0.3, walkable
        const good = (x, z) => { const h = G.height(x, z); return h > G.water(x, z, h) + 0.5 && G.slope(x, z) < 0.3 && engine.colliders.walkableAt(x, z); };
        return [[300, 330], [300, 300], [330, 300], [-200, 120], [150, -260]].map(([dx, dz]) => {
          const x = p.x + dx, z = p.z + dz, q = C.findSpawn({ x, y: 0, z }, {}), got = Math.hypot(q.x - x, q.z - z);
          let near = Infinity;   // the nearest good spot on a 1 m grid, out to where findSpawn went
          for (let i = -Math.ceil(got); i <= got; i++) for (let j = -Math.ceil(got); j <= got; j++) { const d = Math.hypot(i, j); if (d < near && d <= got && good(x + i, z + j)) near = d; }
          return { at: [dx, dz], got: +got.toFixed(1), near: +near.toFixed(1), ok: good(q.x, q.z) };
        });
      });
      const J = JSON.stringify(r);
      check('every answer is a good spot', r.every(t => t.ok), J);
      // the search samples each ring at about a tenth of its radius (at least 1 m), so it may miss the nearest spot by that much
      check('each answer is about as near as the nearest good spot (within 10% + 2 m)', r.every(t => t.got <= (t.near === Infinity ? t.got : t.near * 1.1 + 2)), J);
    },
  },
];
