// Stage 1.11 step 4: NPCs move to engine.world (facts are data; Character is only the presentation while near). Same style as the other files here.
export const specs = [
  {
    name: 'S1 NPC: walk far and the model unloads, advance 2 hours, walk back to the scheduled position (stop / route interpolation) and the model is rebuilt (open world)',
    url: '/?cutscene=skip',   // the opening cutscene takes over the camera (focus would not follow the player)
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, P = engine.players.local.character, S = engine.calendar, home = P.position.clone();
        S.timeOfDay = 9 / 24;
        const A = { x: home.x + 4, z: home.z + 4 }, B1 = { x: home.x + 34, z: home.z + 4 }, B2 = { x: home.x + 204, z: home.z + 4 };
        // two NPCs with two stops each, both heading to B at 10:00: one B is near (reachable within 1 hour, stops at the stop), the other far (unreachable, stops on the line)
        const near = engine.characters.npcs.add({ id: 's1-near', name: '近站', position: A, schedule: [{ at: '00:00', position: A }, { at: '10:00', position: B1 }] });
        const far = engine.characters.npcs.add({ id: 's1-far', name: '远站', position: A, schedule: [{ at: '00:00', position: A }, { at: '10:00', position: B2 }] });
        engine.dev.step(0.5);
        const built = !!near.root?.parent && !!far.character, isHandle = !('mover' in near)   /* a handle, not a Character */;
        P.placeAt({ x: home.x + 400, z: home.z }); engine.dev.step(3);   // camera focus follows smoothly
        const away = { near: near.root, far: W.view('s1-far'), data: !!W.get('s1-near') && !!W.get('s1-far'), pos: near.position.x };
        const twoHours = S.dayLength * 2 / 24, t0 = S.timeOfDay;
        // both hours in one step: the far NPC asks for its route at 10:00 and the answer cannot come inside the step, so the distance it should have walked is owed (rec.nav.route.owed); then the page reaches
        // the path worker's message queue until the route is there, and the next step pays it
        engine.dev.step(twoHours, { render: false });
        for (let i = 0; i < 4000 && !far.data.nav.route?.pts?.length; i++) { engine.dev.step(1 / 60, { render: false }); await new Promise(r => setTimeout(r, 0)); }   // the answer lands on a fixed step
        // a far NPC acts once every farEvery seconds, at a phase of its own: step until one of its turns has paid what was owed (a fixed count of steps missed the turn when the answer came early)
        for (let i = 0; i < 4000 && far.data.nav.route?.owed > 0; i++) engine.dev.step(twoHours / 4000, { render: false });
        const tod = S.timeOfDay, walked = near.data.speed * (tod - 10 / 24) * S.dayLength / (S.rate || 1);   // distance walked after leaving at 10:00
        const farData = { ...far.data.position };
        P.placeAt({ x: home.x, z: home.z }); engine.dev.step(3);
        return { built, isHandle, away, t0, tod, walked, farData, A, B1, B2,
          near: { ...near.data.position, model: !!near.root?.parent, stop: near.data.nav.stop },
          far: { ...far.data.position, model: !!far.root?.parent, state: far.state },
          plain: !/"isObject3D"|"uuid"/.test(JSON.stringify([near.data, far.data])) };
      });
      check('nearby: model built automatically; npcs.add returns a handle (not a Character)', r.built && r.isHandle, JSON.stringify(r));
      check('walk far: model removed (root is null), data stays, handle position reads the data', r.away.near === null && r.away.far === null && r.away.data && typeof r.away.pos === 'number', JSON.stringify(r.away));
      check('advanced 2 hours of game time', Math.abs((r.tod - r.t0) * 24 - 2) < 0.05, `${r.t0} → ${r.tod}`);
      const dB1 = Math.hypot(r.near.x - r.B1.x, r.near.z - r.B1.z);
      check('reachable: stops at the scheduled stop (error < 2 m), now at the current stop', dB1 < 2 && r.near.stop === 1, JSON.stringify(r.near));
      // far simulation (before the player returns): along the coarse route A→B2 (portals up to 8 m off the straight line, 16 m runs), distance walked = speed × time since departure, the route's wait is not lost (owed)
      const along = r.farData.x - r.A.x, side = Math.abs(r.farData.z - r.A.z);
      check('unreachable: stops at the interpolated point on the route (distance ≈ speed × time)', side < 16 && Math.abs(Math.hypot(along, r.farData.z - r.A.z) - r.walked) < 3, `along line ${along.toFixed(1)} m, expected ${r.walked.toFixed(1)} m, off by ${side.toFixed(2)}`);
      check('walk back: both models rebuilt', r.near.model && r.far.model, JSON.stringify(r));
      check('NPC data holds no three.js objects', r.plain);
    },
  },
  {
    name: 'S1 NPC: a repeated add overrides only the passed fields (zone is not reset) (city block)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        const W = engine.world, id = engine.characters.npcs.get('店主').id, zone = W.get(id).zone, sched = W.get(id).schedule.length;
        engine.characters.npcs.add({ id, name: '店主二号' });
        const d = W.get(id);
        return { zone, afterZone: d.zone, name: d.name, sched: d.schedule.length, wasSched: sched };
      });
      check('repeated add changes only the passed name; zone and schedule stay', r.name === '店主二号' && r.afterZone === r.zone && r.zone != null && r.sched === r.wasSched, JSON.stringify(r));
    },
  },
  {
    name: 'S1 NPC: content npcs pass every npcs.add option through (arriveDistance, interact) and a misspelt field is reported (city block)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.content.load({ name: 'npc-opts', npcs: { 'co-npc': { name: 'co', start: { x: 2, z: 2 }, arriveDistance: 2.5, interact: { op: 'npc.talk', radius: 5 }, speed: 1.1 } } });
        const d = engine.characters.npcs.get('co-npc').data;
        // a misspelt option is reported like npcs.add's own (dev warning with the closest name)
        let msg = ''; const w = console.warn; console.warn = (...a) => { msg += a.join(' '); };
        try { engine.content.load({ name: 'npc-typo', npcs: { 'co-typo': { name: 'x', start: { x: 2, z: 2 }, arriveDistanse: 2 } } }); } catch (err) { msg += String(err.message || err); } finally { console.warn = w; }
        return { arrive: d.arriveDistance, talk: d.interact?.radius, speed: d.speed, msg };
      });
      check('content npc: arriveDistance / interact / speed reach npcs.add', r.arrive === 2.5 && r.talk === 5 && r.speed === 1.1, JSON.stringify(r));
      check('[guard] content npc: a misspelt option is reported and names the right one', /arriveDistance/.test(r.msg), r.msg);
    },
  },
  {
    name: 'S1 NPC: switching level only removes the model; switching back keeps the NPC and its state (city block)',
    url: '/tests/city/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const W = engine.world, T = __threedogThree, npc = engine.characters.npcs.get('店主');
        const id = npc.id, zone = npc.data.zone;
        W.set(id, { mood: 'happy' });   // game-added state field
        engine.assets.manifest({ models: { 's1-level2': () => {
          const g = new T.Group(), floor = new T.Mesh(new T.BoxGeometry(40, 1, 40), new T.MeshBasicMaterial());
          floor.name = 'ground'; floor.position.y = -0.5; g.add(floor); return g;
        } } });
        await engine.level.load('s1-level2'); engine.dev.step(0.2);
        const mid = { data: !!engine.characters.npcs.get(id), model: !!npc.root, zone: W.zone, nearby: engine.describe().nearby.some(x => x.id === id) };
        await engine.level.load('city-block'); engine.dev.step(0.2);
        return { id, zone, mid, back: { data: !!engine.characters.npcs.get(id), model: !!npc.root?.parent, mood: npc.data?.mood, zone: W.zone, count: engine.characters.npcs.list().filter(n => n.name === '店主').length } };
      });
      check('shopkeeper has a stable id (content key) and belongs to the current zone', r.id === 'shopkeeper' && r.zone === 'city-block', JSON.stringify(r));
      check('switch to another zone: data stays, model removed, describe does not list it', r.mid.data && !r.mid.model && r.mid.zone === 's1-level2' && !r.mid.nearby, JSON.stringify(r.mid));
      check('switch back: model rebuilt automatically, state kept, no duplicate shopkeeper', r.back.data && r.back.model && r.back.mood === 'happy' && r.back.count === 1, JSON.stringify(r.back));
    },
  },
  {
    name: 'S1 NPC: save → change → load restores position and state, and the save holds no three.js objects (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, npc = engine.characters.npcs.get('fisher');
        engine.dev.step(0.5);
        engine.saves.save('s1-npc');
        const json = await engine.saves.export('s1-npc'), before = JSON.stringify(npc.data);
        npc.placeAt({ x: npc.position.x + 30, z: npc.position.z });
        W.set('fisher', { mood: 'changed', state: 'run' });
        engine.dev.step(0.2);
        const moved = JSON.stringify(npc.data) !== before;
        const ret = engine.saves.load('s1-npc');
        await ret;   // load is async: the data is the saved one only once it is done
        const after = JSON.stringify(npc.data);
        engine.dev.step(1 / 60);
        const ch = npc.character, d = npc.data.position;
        return { moved, isPromise: typeof ret?.then === 'function', same: after === before, mood: npc.data.mood ?? null,
          rebuilt: !!ch, gap: ch ? Math.hypot(ch.root.position.x - d.x, ch.root.position.z - d.z) : -1,
          plain: !!json && !/"isObject3D"|"uuid"|"matrixWorld"/.test(atob(json)), hasNpc: /"changed":\{.*"fisher":\{/s.test(atob(json)) };
      });
      check('changes took effect (position and fields both changed)', r.moved, JSON.stringify(r));
      check('load: NPC data (position, state, schedule progress, motion state) fully restored, no fields that were absent from the save', r.isPromise && r.same && r.mood === null, JSON.stringify(r));
      check('next step after load: model rebuilt from data, positions match', r.rebuilt && r.gap >= 0 && r.gap < 0.2, JSON.stringify(r));
      check('save holds the NPC changes (content NPCs are initial data, only changes are saved) and no three.js objects', r.plain && r.hasNpc, JSON.stringify(r));
    },
  },
  {
    name: 'S1 NPC: running N seconds straight vs save → load → run N seconds gives the same NPC positions, vars, clock, random (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const P = engine.players.local.character, home = P.position.clone();
        engine.calendar.timeOfDay = 6.02 / 24;   // just past 6:00: the old fisherman heads to the river and the test NPC to its second stop, both walking
        const A = { x: home.x + 3, z: home.z + 3 };
        engine.characters.npcs.add({ id: 's1-det', name: '确定性', position: A, schedule: [{ at: '00:00', position: A }, { at: '06:00', position: { x: home.x + 18, z: home.z - 12 } }] });
        engine.dev.step(1);
        engine.vars.change('s1.det', 1);
        engine.saves.save('s1-det');
        const snap = () => {
          const pos = id => { const p = engine.world.get(id).position; return [p.x, p.y, p.z]; };
          return { det: pos('s1-det'), fisher: pos('fisher'), detState: engine.world.get('s1-det').state, vars: JSON.stringify(engine.vars.toJSON?.() ?? engine.saves.collect().parts.vars),
            clock: engine.time.now('calendar'), random: JSON.stringify(engine.random.toJSON()), tod: engine.calendar.timeOfDay };
        };
        const N = 5;
        engine.dev.step(N, { render: false });
        const a = snap();
        await engine.saves.load('s1-det');
        engine.world.refresh(); for (let i = 0; i < 100 && !engine.world.view('cabin'); i++) await null;   // a load rebuilds content views (the cabin template and its collider) in a few microtasks; wait for it as the next frame would
        engine.dev.step(N, { render: false });
        const b = snap();
        const moved = Math.hypot(a.det[0] - A.x, a.det[2] - A.z);
        return { a, b, moved };
      });
      const d = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      check('test NPC really walks during this time (not standing still)', r.moved > 2 && r.a.detState === 'walk', JSON.stringify(r.a));
      check('NPC positions match (near ones moved by mover, far ones simulated)', d(r.a.det, r.b.det) < 1e-6 && d(r.a.fisher, r.b.fisher) < 1e-6, JSON.stringify({ a: [r.a.det, r.a.fisher], b: [r.b.det, r.b.fisher] }));
      // the first step after a load must walk on the same mover and ground as the straight run (the rebuilt physics world has its ground built at once): bit-identical, not just close
      check('walking NPC and standing fisher are bit-identical after save → load → run', JSON.stringify(r.a.det) === JSON.stringify(r.b.det) && JSON.stringify(r.a.fisher) === JSON.stringify(r.b.fisher), JSON.stringify({ a: [r.a.det, r.a.fisher], b: [r.b.det, r.b.fisher] }));
      check('vars, clock, random and time of day match', r.a.vars === r.b.vars && r.a.clock === r.b.clock && r.a.random === r.b.random && r.a.tod === r.b.tod, JSON.stringify({ a: r.a, b: r.b }));
    },
  },
  {
    name: 'S1 NPC behavior: wander gives the same result for the same seed and stays in its circle; a misspelled behavior name throws and lists the registered ones (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const P = engine.players.local.character, home = P.position.clone(), H = { x: home.x + 400, z: home.z };
        P.placeAt({ x: home.x - 400, z: home.z }); engine.dev.step(3);   // walk far away: focus follows
        engine.random.setSeed(5);
        const n = engine.characters.npcs.add({ id: 'w1', name: '游荡者', position: H, behavior: 'wander', mind: { radius: 6 } });
        engine.dev.step(1, { render: false });
        engine.saves.save('s1-wander');   // same start point (data, random numbers, simulation steps) run three times: the same seed gives the same result
        const run = async seed => {
          await engine.saves.load('s1-wander'); if (seed) engine.random.setSeed(seed);
          engine.dev.step(40, { render: false });
          const q = n.data.position;
          return { x: q.x, z: q.z, far: !n.root, d: Math.hypot(q.x - H.x, q.z - H.z) };
        };
        const a = await run(), b = await run(), c = await run(6);
        let msg = ''; try { engine.characters.npcs.add({ id: 'w2', name: 'x', behavior: 'wandr' }); } catch (e) { msg = e.message; }
        return { a, b, c, msg };
      });
      const same = Math.hypot(r.a.x - r.b.x, r.a.z - r.b.z) < 0.01, diff = Math.hypot(r.a.x - r.c.x, r.a.z - r.c.z) > 0.01;
      check('wander: far simulation, same seed same result, different seeds differ', r.a.far && same && diff, JSON.stringify(r));
      check('wander: stays within the radius circle (6 m)', r.a.d <= 6.01 && r.c.d <= 6.01, JSON.stringify(r));
      check('misspelled behavior name: throws and lists the registered ones', /wandr/.test(r.msg) && /schedule/.test(r.msg) && /wander/.test(r.msg), r.msg);
    },
  },
  {
    name: 'S1 NPC behavior: custom behavior keeps time across near/far switches; switching behavior restores on load (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const P = engine.players.local.character, home = P.position.clone();
        engine.characters.npcs.behavior('clock', { near: (rec, dt) => { rec.mind.t = (rec.mind.t ?? 0) + dt; rec.mind.nearT = (rec.mind.nearT ?? 0) + dt; }, far: (rec, dt) => { rec.mind.t = (rec.mind.t ?? 0) + dt; } });
        const n = engine.characters.npcs.add({ id: 'clk', name: '计时', position: { x: home.x + 4, z: home.z + 4 }, behavior: 'clock' });
        engine.dev.step(1, { render: false });
        P.placeAt({ x: home.x + 400, z: home.z }); engine.dev.step(3, { render: false });
        engine.dev.step(20, { render: false });
        P.placeAt({ x: home.x, z: home.z }); engine.dev.step(3, { render: false });
        const t = n.data.mind.t, total = 1 + 3 + 20 + 3, nearT = n.data.mind.nearT;
        // switch behavior → save → switch back to schedule → load: behavior and params come back
        n.setBehavior('wander', { radius: 5, home: { x: home.x + 4, z: home.z + 4 } });
        engine.dev.step(0.5, { render: false });
        engine.saves.save('s1-beh');
        n.setBehavior('schedule');
        await engine.saves.load('s1-beh');
        engine.dev.step(10, { render: false });
        const d = n.data, away = Math.hypot(d.position.x - (home.x + 4), d.position.z - (home.z + 4));
        return { t, total, nearT, behavior: d.behavior, radius: d.mind.radius, away };
      });
      check('custom behavior: near + far accumulated dt = elapsed time (far catches up first when near)', Math.abs(r.t - r.total) < 0.5 && r.nearT > 0 && r.nearT < r.t, JSON.stringify(r));
      check('switch behavior: after load the behavior name and params are restored and it keeps following the new behavior (stays in its circle)', r.behavior === 'wander' && r.radius === 5 && r.away <= 5.5, JSON.stringify(r));
    },
  },
  {
    name: 'S1 NPC avoidance: heading to one point does not overlap and the player is not pushed; off means they stack; straight run vs save-and-reload / frameEvery 1·2·4 positions bit-identical (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const P = engine.players.local.character, h = P.position.clone(), T = { x: h.x + 14, z: h.z + 14 };
        // the same scene every run: a tree beside T bends the paths, so the off gap below measured 0.42 with the tree and 0.74 on a busy machine that halted before the chunk's
        // trees arrived. Colliders land after the terrain is ready (jobs.pending is 0 by then), so wait until their count holds still
        const trees = () => { let n = 0; engine.ground.forEachCollider?.(T.x, T.z, 40, () => { n++; }); return n; };
        for (let n = -1, quiet = 0, t0 = performance.now(); quiet < 5 && performance.now() - t0 < 30000; await new Promise(res => setTimeout(res, 200))) { const m = trees(); quiet = m > 0 && m === n ? quiet + 1 : 0; n = m; }
        engine.dev.halt();
        const ids = Array.from({ length: 8 }, (_, i) => 's1-av' + i);
        ids.forEach((id, i) => {
          const a = i / 8 * Math.PI * 2, A = { x: T.x + Math.cos(a) * 6, z: T.z + Math.sin(a) * 6 };
          engine.characters.npcs.add({ id, name: id, position: A, schedule: [{ at: '00:00', position: T }] });   // 8 NPCs walk from a circle to the same point
        });
        engine.dev.step(0.3, { render: false });
        engine.saves.save('s1-av');
        const pos = (of = ids) => of.map(id => { const p = engine.world.get(id).position; return [p.x, p.y, p.z]; });
        const minGap = (of = ids) => { let m = 9; const q = pos(of); for (let i = 0; i < q.length; i++) for (let j = i + 1; j < q.length; j++) m = Math.min(m, Math.hypot(q[i][0] - q[j][0], q[i][2] - q[j][2])); return m; };
        // the physics world right after a load, as bytes: the first load after the game started must rebuild the same world as every later one
        const world = () => { const u = engine.rigid.world.takeSnapshot(); let x = 2166136261; for (let i = 0; i < u.length; i++) x = Math.imul(x ^ u[i], 16777619) >>> 0; return x + ':' + u.length; };
        const run = async (fe, avoid, save = 's1-av', of = ids) => { await engine.saves.load(save);   // 读档是异步的：不等它，模型何时重建取决于帧数（frameEvery）
          const w = world(); engine.characters.npcs.avoid.set(avoid); engine.dev.step(12, { render: false, frameEvery: fe });
          return { p: JSON.stringify(pos(of)), gap: minGap(of), w, movers: of.map(id => engine.control.characterOf(id)?.mover.name) }; };
        const base = await run(2, true), again = await run(2, true), f1 = await run(1, true), f4 = await run(4, true), off = await run(2, false);
        // the same crowd where no physics anchor is within REGION + REGION_KEEP (48 m, rigid/sync.js): there NPCs walk on the grid mover, which has no capsules
        const F = { x: h.x - 40, z: h.z + 40 }, far = ids.map(id => id + 'f');
        far.forEach((id, i) => { const a = i / 8 * Math.PI * 2; engine.characters.npcs.add({ id, name: id, position: { x: F.x + Math.cos(a) * 6, z: F.z + Math.sin(a) * 6 }, schedule: [{ at: '00:00', position: F }] }); });
        engine.dev.step(0.3, { render: false });
        engine.saves.save('s1-avf');
        const farOn = await run(2, true, 's1-avf', far), farOff = await run(2, false, 's1-avf', far);
        // player as obstacle: NPCs walk to where the player stands, the player stays still
        engine.characters.npcs.avoid.set(true);
        const me = { x: P.position.x, z: P.position.z };
        engine.characters.npcs.add({ id: 's1-av-p', name: 'p', position: { x: me.x + 5, z: me.z }, schedule: [{ at: '00:00', position: me }] });
        engine.dev.step(8, { render: false });
        const q = engine.world.get('s1-av-p').position;
        // head-on: two NPCs on one line swap ends; they must swerve around each other and arrive (no deadlock), not touch the whole way
        const H = { x: h.x + 14, z: h.z - 14 }, A = { x: H.x - 7, z: H.z }, B = { x: H.x + 7, z: H.z };
        const headOn = async avoid => { await engine.saves.load('s1-av'); engine.characters.npcs.avoid.set(avoid);
          engine.characters.npcs.add({ id: 's1-ho-a', name: 'a', position: A, schedule: [{ at: '00:00', position: B }] });
          engine.characters.npcs.add({ id: 's1-ho-b', name: 'b', position: B, schedule: [{ at: '00:00', position: A }] });
          let gap = 9; const a = engine.world.get('s1-ho-a').position, b = engine.world.get('s1-ho-b').position;
          for (let i = 0; i < 12; i++) { engine.dev.step(1, { render: false }); gap = Math.min(gap, Math.hypot(a.x - b.x, a.z - b.z)); }
          const done = Math.hypot(a.x - B.x, a.z - B.z) < 1.5 && Math.hypot(b.x - A.x, b.z - A.z) < 1.5;
          return { gap, done, movers: ['s1-ho-a', 's1-ho-b'].map(id => engine.control.characterOf(id)?.mover.name) }; };
        const headOnOn = await headOn(true), headOnOff = await headOn(false);
        return { base, again, f1, f4, off, farOn, farOff, headOnOn, headOnOff, playerMoved: Math.hypot(P.position.x - me.x, P.position.z - me.z), toPlayer: Math.hypot(q.x - me.x, q.z - me.z), min: 2 * engine.control.movement.radius };
      });
      // avoidance steers before contact (sensing range = sum of the radii + 1 s of walking, 0.3 m of room for a standing NPC), so on Rapier, where the kinematic capsules
      // block each other at the sum of the radii + 0.02 controller gap, the crowd that stacks at 0.82 with avoidance off stays clearly farther apart with it on.
      // Measured here: on 1.04, off 0.82; the bar sits between, 0.15 above contact distance
      check('avoidance on inside the physics region: NPCs stay clearly beyond the sum of the radii', r.base.movers.every(m => m === 'rapier') && r.base.gap > r.min + 0.15, JSON.stringify({ gap: r.base.gap, min: r.min, movers: r.base.movers }));
      check('avoidance off inside the physics region: only the Rapier capsules keep them apart (at contact distance)', r.off.movers.every(m => m === 'rapier') && r.off.gap <= r.min + 0.05, JSON.stringify({ gap: r.off.gap, movers: r.off.movers }));
      check('head-on pair swerves around each other and arrives, not touching, with avoidance on (physics region)', r.headOnOn.done && r.headOnOn.gap > r.min + 0.05, JSON.stringify(r.headOnOn));
      check('head-on control: with avoidance off they only meet at contact distance', r.headOnOff.gap <= r.min + 0.05, JSON.stringify(r.headOnOff));
      check('outside the physics region (grid mover): avoidance keeps them a radius apart', r.farOn.movers.every(m => m === 'simple') && r.farOn.gap > 0.8 * r.min, JSON.stringify({ gap: r.farOn.gap, movers: r.farOn.movers }));
      // control. An NPC walking without avoidance stops arriveDistance (1.2 m) short of the goal, on the line it came by, so eight arriving from a circle end on a ring and their gap is
      // that ring's chord (about 0.73 m), not zero. It used to read lower only because the grid A* ran through cell centres and bunched the approach lines; the lattice A* (a node stands on the
      // standable point its edge reaches, so the last leg is straight to the goal) leaves them spread evenly. So the judge is not an absolute "piled up" number but: without avoidance they
      // overlap (closer than the sum of the radii) and clearly closer than with it
      check('outside the physics region, avoidance off: the same crowd stacks up (so the above is the effect of avoidance)', r.farOff.gap < r.min && r.farOff.gap < 0.8 * r.farOn.gap, JSON.stringify({ off: r.farOff.gap, on: r.farOn.gap, min: r.min }));
      check('loading the same save twice gives bit-identical positions', r.base.p === r.again.p);
      check('the first load after the game started rebuilds the same physics world, byte for byte, as the second and later ones', r.base.w === r.again.w && r.again.w === r.f1.w && r.f1.w === r.off.w, JSON.stringify([r.base.w, r.again.w, r.f1.w, r.off.w]));
      check('frameEvery 1 / 4 and 2 give bit-identical positions (avoidance runs only in the fixed step)', r.f1.p === r.base.p && r.f4.p === r.base.p);
      check('player as obstacle: NPCs stop outside the player, player position is not pushed', r.toPlayer > 0.9 * r.min && r.playerMoved === 0, JSON.stringify({ toPlayer: r.toPlayer, playerMoved: r.playerMoved }));
    },
  },
  {
    name: 'S1 NPC avoidance: 400 nearby NPCs cost < 2ms per fixed step (spread-out crowd), packed crowd also < 8ms (open world)',
    url: '/?cutscene=skip',
    serial: true,   // judges by a measured time (R56)
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const h = engine.players.local.character.position.clone(), out = {};
        // time avoid.steer directly: step once to record start positions, then steer all 400 NPCs once each (nothing moves) and take the fastest of several runs (includes rebuilding the grid once per step)
        const A = engine.characters.npcs.avoid;
        const measure = (name, make) => {
          engine.random.setSeed(3);
          for (let i = 0; i < 400; i++) make(i, 's1-pf' + i);
          engine.dev.step(2, { render: false });
          const list = engine.characters.npcs.list().filter(n => n.character);
          let best = 1e9;
          for (let k = 0; k < 15; k++) {
            A._gridN = -1; const t = performance.now();
            for (const n of list) A.steer(n.data, n.character, 1, 0);
            best = Math.min(best, performance.now() - t);
          }
          out[name] = { ms: best, models: list.length };
          for (let i = 0; i < 400; i++) engine.world.remove('s1-pf' + i);
        };
        // spread-out crowd: 400 wanderers in 30×30 m (density about 0.45 per m²)
        measure('crowd', (i, id) => engine.characters.npcs.add({ id, name: id, behavior: 'wander', mind: { radius: 8 }, position: { x: h.x + 6 + (i % 20) * 1.5, z: h.z + 6 + Math.floor(i / 20) * 1.5 } }));
        // packed crowd: 400 NPCs head to one point from 10×10 m (worst case of hundreds of zombies around the player)
        measure('pile', (i, id) => engine.characters.npcs.add({ id, name: id, position: { x: h.x + (i % 20) * 0.5 - 5, z: h.z + 6 + Math.floor(i / 20) * 0.5 }, schedule: [{ at: '00:00', position: { x: h.x, z: h.z + 12 } }] }));
        return out;
      });
      console.log('avoidance cost ms/step (400 NPCs steered once each)', JSON.stringify(r));
      // the sensing range grew from the sum of the radii (0.8 m) to that plus 1 s of walking (3.4 m at full speed, which this timing asks for): measured 1.1 / 4.8 ms alone
      // (0.9 / 2.7 at half the look-ahead), so the old 1 / 4 ms bars became 2 / 8; a real crowd is mostly standing or slower and senses less
      check('spread-out crowd (400 with models): avoidance < 2ms per fixed step', r.crowd.models >= 400 && r.crowd.ms < 2, JSON.stringify(r.crowd));
      check('packed crowd (400): avoidance < 8ms per fixed step', r.pile.models >= 400 && r.pile.ms < 8, JSON.stringify(r.pile));
    },
  },
  {
    // guard for near tiers (world.define(kind, { simulate: { fullRadius, nearEvery }); NPCs use them only after engine.characters.npcs.tiers(), off by default): the outer part of the near zone takes turns by hashed id, so time is
    // conserved, a save taken between turns loads into the same turns and dts, and tiered NPCs still get where they are going
    name: 'S1 NPC near tiers: NPCs untiered by default; with npcs.tiers outer records run every nearEvery with the accumulated dt (no time lost), save between turns → load gives identical results, tiered NPCs arrive and match after reload (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, h = engine.players.local.character.position.clone();
        // default (no tiers): an NPC as far out as the tiered ones below still walks every step
        engine.characters.npcs.behavior('tick', { near: rec => { rec.mind.n++; } });
        engine.characters.npcs.add({ id: 'tn-def', name: 'tn-def', position: { x: h.x + 42, z: h.z }, behavior: 'tick', mind: { n: 0 } });
        engine.dev.step(1 / 60, { render: false });
        const d0 = W.get('tn-def').mind.n, ds0 = W.steps; engine.dev.step(1, { render: false });
        const def = { n: W.get('tn-def').mind.n - d0, steps: W.steps - ds0 };
        engine.world.remove('tn-def');
        let badTiers = ''; try { engine.characters.npcs.tiers({ fullRadius: 20, nearEvry: 0.1 }); } catch (err) { badTiers = err.message; }
        engine.characters.npcs.tiers({ fullRadius: W.radius * 0.5, nearEvery: 4 / 60 });   // a game with a big crowd opts in
        W.define('tierk', { simulate: { near: (rec, dt) => { rec.n++; rec.t += dt; }, fullRadius: 10, nearEvery: 4 / 60 } });
        W.add({ id: 'tk-in', kind: 'tierk', position: { x: h.x + 4, z: h.z }, n: 0, t: 0 });
        for (let i = 0; i < 6; i++) W.add({ id: 'tk-out' + i, kind: 'tierk', position: { x: h.x + 20 + i, z: h.z + 3 }, n: 0, t: 0 });
        // NPCs between half the world radius and the near radius: tiered; each walks 8 m to its stop
        const ids = Array.from({ length: 6 }, (_, i) => 'tn' + i), goals = {};
        ids.forEach((id, i) => {
          const a = i / 6 * Math.PI * 2, A = { x: h.x + Math.cos(a) * 42, z: h.z + Math.sin(a) * 42 }, G = { x: A.x + Math.cos(a) * 8, z: A.z + Math.sin(a) * 8 };
          goals[id] = G; engine.characters.npcs.add({ id, name: id, position: A, schedule: [{ at: '00:00', position: G }] });
        });
        engine.dev.step(1, { render: false });
        const s0 = W.steps, t0 = { in: W.get('tk-in').t, out: W.get('tk-out0').t, outN: W.get('tk-out0').n };
        engine.dev.step(1 + 1 / 60, { render: false });   // 61 steps: the save lands between two turns of the outer part
        engine.saves.save('s1-tier');
        const snap = () => JSON.stringify({ k: [...W.records.values()].filter(o => o.kind === 'tierk').map(o => [o.id, o.n, o.t]), npc: ids.map(id => { const p = W.get(id).position; return [p.x, p.y, p.z]; }) });
        engine.dev.step(10, { render: false });
        const a = snap(), steps = W.steps - s0;
        const inn = W.get('tk-in'), out = W.get('tk-out0');
        const arrived = ids.map(id => { const p = W.get(id).position, g = goals[id]; return Math.hypot(p.x - g.x, p.z - g.z); });
        await engine.saves.load('s1-tier');
        engine.dev.step(10, { render: false });
        const b = snap();
        return { def, badTiers, a, b, steps, inN: inn.n, outN: out.n - t0.outN, inT: inn.t - t0.in, outT: out.t - t0.out, arrived, arrive: W.get('tn0').arriveDistance };
      });
      const sec = r.steps / 60;
      check('default (no npcs.tiers): an NPC far out in the near zone runs every step', r.def.n === r.def.steps && r.def.steps >= 59, JSON.stringify(r.def));
      check('npcs.tiers with a misspelt key throws naming it', /nearEvry/.test(r.badTiers), r.badTiers);
      check('inner record runs every step', r.inN === r.steps + 60, JSON.stringify(r));
      check('outer records run about once every 4 steps', Math.abs(r.outN - r.steps / 4) <= 1, JSON.stringify(r));
      check('outer records lose no time (dt accumulates to the elapsed seconds, within one turn)', Math.abs(r.outT - sec) <= 4 / 60 + 1e-6 && Math.abs(r.inT - sec) < 1e-6, JSON.stringify(r));
      check('tiered NPCs arrive at their stop', r.arrived.every(d => d < r.arrive + 0.5), JSON.stringify(r.arrived));
      check('straight run vs save between turns → load: records and NPC positions bit-identical', r.a === r.b, `${r.a}\n${r.b}`);
    },
  },
  {
    name: 'S1 NPC: add and remove by handle, name and id; control finds the model only while it is near; describe lists it; an unknown remove changes nothing (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const p = engine.players.local.character.position, W = engine.world, N = engine.characters.npcs, out = {}, allow = f => engine.ops.allow(f), step = s => engine.dev.step(s, { render: false, describe: false });
        const a = allow(() => N.add({ id: 's1-a', name: 'Alpha', position: [p.x + 3, 0, p.z] }));
        allow(() => N.add({ id: 's1-b', name: 'Beta', position: [p.x - 3, 0, p.z] }));
        allow(() => N.add({ id: 's1-c', name: 'Gamma', position: [p.x, 0, p.z + 3] }));
        const far = allow(() => N.add({ id: 's1-far', name: 'Far', position: [p.x + 3000, 0, p.z] }));
        step(0.05);
        out.records = ['s1-a', 's1-b', 's1-c', 's1-far'].map(id => W.get(id)?.kind);
        out.found = N.get('Alpha')?.id === 's1-a' && N.get('s1-b')?.name === 'Beta';
        out.nearModel = !!a.root && !!a.root.parent; out.farModel = far.root;
        const held = engine.control.take('s1-a', { owner: 's1-test', layer: 'script', step: () => null });
        out.owner = engine.control.of(a.character)?.owner; held.remove();
        out.farCharacter = N.character('s1-far');
        const mine = engine.control.take('player', { owner: 's1-test', layer: 'script', step: () => null });
        out.ownerPlayer = engine.control.of(engine.players.local.character)?.owner; mine.remove();
        out.listed = engine.describe({ radius: 30 }).nearby?.some(n => n.id === 's1-a' && n.kind === 'npc') ?? null;
        const root = a.root;
        // 三种删法：句柄 remove()、名字查到的句柄、世界记录 id；各自删后记录与模型都要没了
        out.removed = [allow(() => { a.remove(); return !W.get('s1-a'); }), allow(() => { N.get('Beta').remove(); return !W.get('s1-b'); }), allow(() => { W.remove('s1-c'); return !W.get('s1-c'); }), allow(() => { far.remove(); return !W.get('s1-far'); })];
        out.left = ['s1-a', 's1-b', 's1-c', 's1-far'].filter(id => W.get(id));
        out.modelGone = !root.parent;
        const n0 = W.records.size;
        out.again = allow(() => W.remove('s1-a')) === undefined && allow(() => W.remove('nobody')) === undefined; out.nothing = N.get('Alpha') == null;
        out.notNpc = W.records.size === n0;
        out.playerKept = !!W.get('player');
        return out;
      });
      const J = JSON.stringify(r);
      check('every add is a world record of kind npc, found by name and by id', r.records.every(k => k === 'npc') && r.found, J);
      check('near has a model in the scene, far has none', r.nearModel && r.farModel === null && r.farCharacter === null, J);
      check('engine.control takes a near NPC and the player by id', r.owner === 's1-test' && r.ownerPlayer === 's1-test', J);
      check('describe lists the near NPC', r.listed === true, J);
      check('remove works by handle, by name lookup and by world id, near or far, and takes the model along', r.removed.every(v => v === true) && r.left.length === 0 && r.modelGone, J);
      check('removing twice or an unknown id does nothing (no throw, no record change); the name is gone', r.again && r.nothing && r.notNpc && r.playerKept, J);
    },
  },
  {
    name: 'S1 NPC module options: npcs: false leaves engine.characters.npcs out and control still finds the player; npcTiers without NPCs is refused; characters without world is refused at use() (bare engines)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, colliders, characters } = threedogThreads, out = {};
        const make = (...mods) => { const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 's1-bare' }); E.use(...mods); return E; };
        const code = f => { try { f(); return 'no error'; } catch (x) { return x.code; } };
        out.tiers = code(() => make(world(), characters({ npcs: false, npcTiers: {} })));
        // characters requires world: use() refuses at install, before any addPlayer (the engine made for it is disposed either way)
        let bare = null;
        out.noWorld = code(() => { bare = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 's1-bare' }); bare.use(characters({ npcs: false })); });   // module-lists: refused on purpose
        bare?.dispose();
        const E = make(world(), colliders(), characters({ npcs: false }));
        await E.start();
        out.npcs = E.characters.npcs === null;
        const p = E.players.add({ body: { spawn: { x: 1, z: 2 } } }).character;
        const h = E.control.take('player', { owner: 's1-bare', layer: 'script', step: () => null });
        out.owner = E.control.of(p)?.owner; h.remove();
        E.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      check('npcTiers with npcs: false is refused', r.tiers === 'module-params', J);
      check('characters() without world() is refused at use() naming the missing module', r.noWorld === 'module-requires', J);
      check('npcs: false: no engine.characters.npcs, the player still resolves by id', r.npcs && r.owner === 's1-bare', J);
    },
  },
];
