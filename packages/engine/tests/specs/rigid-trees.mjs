// Rigid trunk cylinders only in the physics region (40 m around every physics stream source and moving body): few resident colliders, bodies still stop at trunks everywhere,
// cylinders leave with distance and come back, and the creation budget is a count per fixed step (never wall-clock). Same format as the other files here; open world page.
export const specs = [
  {
    // A racing rival went enabled: false 80 m from the player, mid race, without a word; the freeze stays, the silence does not
    name: '[guard] rigid: a moving body that leaves the terrain colliders freezes and says so once, naming the body and terrainRing',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, T = __threedogThree, CH = engine.ground.chunkSize ?? 64, warns = [], w0 = console.warn;
        for (let i = 0; i < 600 && (R._srcPending || !R.terrain.size); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); }
        console.warn = (...a) => { warns.push(a.join(' ')); };
        const ball = id => R.add(new T.Mesh(new T.SphereGeometry(0.3, 8, 6), new T.MeshBasicMaterial()), { shape: 'ball', radius: 0.3, id });
        const far = (R.terrainRing + 3) * CH, a = ball('rival'), b = ball('rival2');
        for (const [e, dz] of [[a, 0], [b, 4]]) { R.setPosition(e, [P.position.x + far, 40, P.position.z + dz]); e.body.setLinvel({ x: 5, y: 0, z: 0 }, true); }
        engine.dev.step(1 / 60, { render: false });
        console.warn = w0;
        return { enabled: [a.enabled, b.enabled], frozen: engine.describe().rigid.frozen, warns: warns.filter(w => w.includes('froze')) };
      });
      check('the body is frozen, and describe counts it', r.enabled[0] === false && r.frozen >= 2, JSON.stringify(r));
      check('one warning, naming the body and terrainRing', r.warns.length === 1 && /'rival2?'/.test(r.warns[0]) && r.warns[0].includes('terrainRing'), JSON.stringify(r));
    },
  },
  {
    name: 'rigid trees: cylinders only for chunks near the player (budgeted by count); a body thrown at a trunk stops, also after a teleport into a far chunk; they leave and come back',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, CH = G.chunkSize ?? 64, T = __threedogThree, home = P.position.clone(), out = {}, REGION = 40;
        R.terrainRing = 2;   // terrain colliders two rings out, so a chunk beyond the region + keep margin (52 m) has its terrain, whatever the chunk the player stands in
        const chunkOf = (x, z) => Math.floor(x / CH) + ',' + Math.floor(z / CH);
        const trunkCount = () => { let n = 0; for (const t of R.trees.values()) n += t.colliders.length; return n; };
        // the 25 terrain chunks around the player and the trunks in them (what every one of them used to hold as a cylinder)
        const pcx = Math.floor(home.x / CH), pcz = Math.floor(home.z / CH), ring = [];
        for (let dz = -2; dz <= 2; dz++) for (let dx = -2; dx <= 2; dx++) {
          const d = G.chunkCollision(pcx + dx, pcz + dz); if (!d) continue;
          for (const k of Object.values(d.circles)) for (let i = 0; i < k.length; i += 3) ring.push({ x: k[i], z: k[i + 1], r: k[i + 2], key: (pcx + dx) + ',' + (pcz + dz) });
        }
        await pump(() => R.terrain.size >= 25 && [...R.terrain.values()].every(t => t.ready) && !R._srcPending, 600);
        const A = [...R._anchors];   // the player's source first, then the scene's own bodies and NPCs: every one of them has a region
        const dist = (key, from) => { const [cx, cz] = key.split(',').map(Number); let m = Infinity; for (let i = 0; i < from.length; i += 2) m = Math.min(m, Math.max(cx * CH - from[i], from[i] - (cx + 1) * CH, 0, cz * CH - from[i + 1], from[i + 1] - (cz + 1) * CH)); return m; };
        out.ringTrunks = ring.length; out.resident = trunkCount(); out.chunks = R.trees.size; out.colliders = R.stats.colliders;
        out.nearOnly = [...R.trees.keys()].every(key => dist(key, A) <= REGION);
        // throw a ball at a trunk: a near one, and one in a ring chunk far from the player (its cylinders were not there before the body was)
        const d2 = t => Math.max(Math.abs(t.x - home.x), Math.abs(t.z - home.z));
        const throwAt = async (tree, label) => {
          const ball = R.add(new T.Mesh(new T.SphereGeometry(0.3, 8, 6), new T.MeshBasicMaterial()), { shape: 'ball', radius: 0.3 });
          const x0 = tree.x - tree.r - 3, y = engine.ground.height(x0, tree.z) + 0.5;
          R.setPosition(ball, [x0, y, tree.z]);
          engine.dev.step(1 / 60, { render: false });
          out[label + 'Chunk'] = R.trees.has(tree.key);   // cylinders of the trunk's chunk exist after one step with the body there
          R.impulse(ball, [10, 0, 0]);
          let minD = Infinity;   // closest the ball's centre gets to the trunk axis; a blocked ball stays about tree.r + 0.3 away (it may slide around)
          for (let i = 0; i < 90; i++) { engine.dev.step(1 / 60, { render: false }); const t = ball.body.translation(); minD = Math.min(minD, Math.hypot(t.x - tree.x, t.z - tree.z)); }
          out[label + 'Gap'] = minD - (tree.r + 0.3);
          out[label + 'Passed'] = minD < tree.r;
          return ball;
        };
        const rectDist = key => dist(key, A);
        const near = ring.filter(t => R.trees.has(t.key) && t.r > 0.3).sort((a, b) => d2(a) - d2(b))[0];
        const far = ring.filter(t => rectDist(t.key) > REGION + 12 && t.r > 0.3)[0];   // beyond the region + the keep margin: no cylinders yet
        out.haveNear = !!near; out.haveFar = !!far;
        if (near) (await throwAt(near, 'near')).remove();
        out.farBefore = far ? R.trees.has(far.key) : null;
        if (far) {
          const ball = await throwAt(far, 'far');
          out.farResident = trunkCount();
          ball.remove();
          engine.dev.step(0.8, { render: false });   // the periodic sync lets go of the chunk no body needs any more
          out.farAfter = R.trees.has(far.key);
        }
        // far away: nothing left of the old surroundings; back: the same cylinders again
        const travel = async dest => {
          let done = false, error;
          engine.stream.teleport(dest, { move: p => P.placeAt(p) }).then(() => { done = true; }, err => { error = err; });
          if (!await pump(() => done || error)) throw Error('Timed out waiting for the destination');
          if (error) throw error;
          if (Math.hypot(P.position.x - dest.x, P.position.z - dest.z) > 1) throw Error('Player did not reach the destination');
        };
        await travel({ x: home.x + 1500, z: home.z + 300 });
        await pump(() => !R._srcPending && [...R.terrain.values()].every(t => t.ready), 300);
        out.awayKept = [...R.trees.keys()].filter(k => dist(k, [home.x, home.z]) <= REGION && dist(k, R._anchors) > 0).length;   // still held for the old region while every anchor is elsewhere
        out.awayChunks = R.trees.size;
        await travel(home);
        await pump(() => !R._srcPending && [...R.terrain.values()].every(t => t.ready), 300);
        out.backSame = [...R.trees.entries()].filter(([k]) => dist(k, [home.x, home.z]) <= REGION).length >= 4 && [...R.trees.values()].every(t => t.done);
        out.backColliders = trunkCount();
        R.terrainRing = 1;
        return out;
      });
      console.log(`  rigid trees: ${r.ringTrunks} trunks in the 25 ring chunks, resident ${r.resident} in ${r.chunks} chunks, rapier colliders ${r.colliders}`);
      check('test is meaningful: trunks around, a near and a far one', r.ringTrunks > 20 && r.haveNear && r.haveFar, JSON.stringify(r));
      check('only a few chunks hold trunk cylinders, all within the region (40 m) of an anchor', r.chunks >= 1 && r.chunks <= 9 && r.nearOnly, JSON.stringify(r));
      check('ball thrown at a near trunk does not pass it', r.nearChunk && !r.nearPassed && r.nearGap > -0.1, JSON.stringify(r));
      check('far chunk had no cylinders before the body went there', r.farBefore === false, JSON.stringify(r));
      check('body teleported into a far chunk gets its cylinders before the next step; the ball does not pass the trunk', r.farChunk && !r.farPassed && r.farGap > -0.1, JSON.stringify(r));
      check('the far chunk is let go once no body is near', r.farAfter === false, JSON.stringify(r));
      check('after a teleport away no chunk is held for the old region of the player, and coming back restores the same chunks', r.awayKept === 0 && r.backSame, JSON.stringify(r));
    },
  },
  {
    // An NPC outside the physics region is on the grid mover, which sees every trunk on the map: it cannot walk through a tree away from the player (the grid half of engine.colliders)
    name: 'rigid trees: an NPC far from the player on the auto mover is stopped by a trunk the region does not hold',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 600) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, CH = G.chunkSize ?? 64, home = P.position.clone();
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        const pcx = Math.floor(home.x / CH), pcz = Math.floor(home.z / CH), rectDist = (cx, cz) => Math.max(cx * CH - home.x, home.x - (cx + 1) * CH, 0, cz * CH - home.z, home.z - (cz + 1) * CH);
        let trunk = null;
        for (let dz = -4; dz <= 4 && !trunk; dz++) for (let dx = -4; dx <= 4 && !trunk; dx++) {
          if (rectDist(pcx + dx, pcz + dz) < 60) continue;
          G.forEachCollider((pcx + dx + 0.5) * CH, (pcz + dz + 0.5) * CH, CH / 2, (x, z, rad) => { if (!trunk) trunk = { x, z, rad }; });
        }
        if (!trunk) return { trunk: null };
        const npc = engine.players.add({ id: 'farNpc', drive: () => {}, body: { spawn: { x: trunk.x - 4, z: trunk.z } } }).character;
        // a player's body is a stream source and holds its own trunk region; an NPC is no source, so drop this one's: the character stands alone, as an NPC the game made does
        engine.stream.sources().find(x => x.name === 'player:farNpc')?.remove();
        const hold = engine.control.take(npc, { owner: 'rigidTrees', layer: 'script' });
        let closest = Infinity;
        for (let i = 0; i < 150; i++) { hold.move(1, 0, false, 1 / 60); engine.dev.step(1 / 60, { render: false }); closest = Math.min(closest, Math.hypot(npc.position.x - trunk.x, npc.position.z - trunk.z)); }
        const out = { trunk, closest, mover: npc.mover.name, held: !!R.trees.get(Math.floor(trunk.x / CH) + ',' + Math.floor(trunk.z / CH))?.colliders?.length };
        hold.remove(); engine.players.get('farNpc').remove();
        return out;
      });
      check('test is meaningful: a trunk outside the region, no cylinder for it in Rapier', r.trunk && r.held === false, JSON.stringify(r));
      check('the NPC is on the grid mover there, and never gets inside the trunk', r.mover === 'simple' && r.closest >= r.trunk.rad + 0.3, JSON.stringify(r));
    },
  },
  {
    // The region is every physics stream source, not "the player": a second source far away (a second local player, a teleport target) has its own trunks
    name: 'rigid trees: two physics stream sources make two trunk regions; removing one drops its trunks',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, CH = engine.ground.chunkSize ?? 64, home = P.position.clone();
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        const near = (x, z) => [...R.trees.entries()].some(([key, t]) => { const [cx, cz] = key.split(',').map(Number); return t.colliders.length && Math.max(cx * CH - x, x - (cx + 1) * CH, 0, cz * CH - z, z - (cz + 1) * CH) <= 40; });
        const at = { x: home.x + 400, y: 0, z: home.z + 200 };
        const src = engine.stream.addSource(at, { name: 'second', physics: true });
        await pump(() => !R._srcPending && [...R.terrain.values()].every(t => t.ready) && near(at.x, at.z), 900);
        const out = { homeTrees: near(home.x, home.z), secondTrees: near(at.x, at.z), anchors: R._anchors.length / 2 };
        src.remove();
        await pump(() => false, 60);
        out.afterTrees = near(at.x, at.z); out.homeAfter = near(home.x, home.z);
        return out;
      });
      check('both regions hold trunk cylinders', r.homeTrees && r.secondTrees && r.anchors >= 2, JSON.stringify(r));
      check('the second source went: its trunks are dropped, the first region stays', r.afterTrees === false && r.homeAfter, JSON.stringify(r));
    },
  },
  {
    // Trunks of a moving region arrive as a count per fixed step, never a whole chunk of a dense forest at once (32 per step, measured 0.3 ms)
    name: 'rigid trees: chunk swap spike bounded: a fast body crossing chunks never makes more than 32 trunk colliders in a step',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, T = __threedogThree, home = P.position.clone();
        R.terrainRing = 2;
        await pump(() => R.terrain.size >= 25 && !R._srcPending && [...R.terrain.values()].every(t => t.ready));
        const count = () => { let n = 0; for (const t of R.trees.values()) n += t.colliders.length; return n; };
        // a body flying 8 m over the ground (above any trunk) at 30 m/s: its region sweeps over a chunk edge every ~2 s
        const ball = R.add(new T.Mesh(new T.SphereGeometry(0.3, 8, 6), new T.MeshBasicMaterial()), { shape: 'ball', radius: 0.3 });
        ball.body.setGravityScale(0, true);
        R.setPosition(ball, [home.x, G.height(home.x, home.z) + 8, home.z]);
        ball.body.setLinvel({ x: 30, y: 0, z: 0 }, true);
        let worst = 0, last = count(), built = 0;
        for (let i = 0; i < 300; i++) {
          engine.dev.step(1 / 60, { render: false });
          const n = count(); if (n > last) { worst = Math.max(worst, n - last); built += n - last; } last = n;
        }
        ball.remove(); R.terrainRing = 1;
        return { worst, built };
      });
      check('some trunks were built while it flew (the test is meaningful)', r.built > 0, JSON.stringify(r));
      check('never more than 32 new trunk colliders in one step', r.worst <= 32, JSON.stringify(r));
    },
  },
  {
    // Houses and walls are copies only inside the region: a city of hundreds of segments is not resident far from everything that can touch it
    name: 'rigid statics: walls far from every anchor are not resident; a body that goes there gets them, and they leave with it',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, T = __threedogThree, home = P.position.clone(), hs = [];
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        const size = () => R._statics?.size ?? 0;
        const base = size();
        const far = { x: home.x + 300, z: home.z };
        for (let i = 0; i < 60; i++) hs.push(engine.colliders.add({ shape: 'box', position: [far.x + i * 3, 0, far.z], size: [2, 3, 2] }));
        for (let i = 0; i < 5; i++) hs.push(engine.colliders.add({ shape: 'box', position: [home.x + 10 + i * 3, 0, home.z + 20], size: [2, 3, 2] }));
        engine.dev.step(1 / 60, { render: false });
        const out = { added: 65, resident: size() - base };
        // a body goes to the far walls: they must be there before its next step (it is an anchor from the moment it is placed)
        const ball = R.add(new T.Mesh(new T.SphereGeometry(0.3, 8, 6), new T.MeshBasicMaterial()), { shape: 'ball', radius: 0.3 });
        ball.body.setGravityScale(0, true);
        R.setPosition(ball, [far.x + 30, 60, far.z]);
        engine.dev.step(1 / 60, { render: false });
        out.withBody = size() - base;
        ball.remove();
        engine.dev.step(1 / 60, { render: false });
        out.after = size() - base;
        for (const h of hs) h.remove();
        engine.dev.step(1 / 60, { render: false });
        out.removed = size() - base;
        return out;
      });
      check('only the 5 walls by the player are resident, not the 60 far away', r.resident === 5, JSON.stringify(r));
      check('a body at the far walls brings them in (those within 40 m of it)', r.withBody > r.resident + 20, JSON.stringify(r));
      check('with the body gone the far walls leave, the near ones stay', r.after === 5, JSON.stringify(r));
      check('removing the walls removes their colliders', r.removed === 0, JSON.stringify(r));
    },
  },
  {
    // The ground hands physics the trunk circles by species name; the cylinders are built species by species, a few per step, and end up one per circle
    name: 'rigid trees: chunkCollision gives the circles by species name, and every chunk ends with one cylinder per circle, built in as many steps as the budget needs',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const R = engine.rigid, G = engine.ground, CH = G.chunkSize ?? 64, out = { chunks: 0, bad: [], shaped: true, steps: 0 };
        for (let i = 0; i < 600 && (R._srcPending || !R.terrain.size); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); }
        // a teleport-sized change in what the region holds, so the cylinders are built over several steps (non-urgent chunks keep to the per-step budget)
        for (let i = 0; i < 900; i++) { engine.dev.step(1 / 30); out.steps++; await new Promise(res => setTimeout(res, 0)); if (!R._srcPending && [...R.trees.values()].every(t => t.done)) break; }
        for (const [key, t] of R.trees) {
          const [cx, cz] = key.split(',').map(Number), d = G.chunkCollision(cx, cz);
          if (!d) continue;
          const names = Object.keys(d.circles);
          if (names.some(n => !(d.circles[n] instanceof Float32Array))) out.shaped = false;
          const want = names.reduce((n, k) => n + d.circles[k].length / 3, 0);
          out.chunks++;
          if (!t.done || t.colliders.length !== want || t.kinds.join() !== names.join()) out.bad.push({ key, done: t.done, have: t.colliders.length, want, kinds: t.kinds, names });
        }
        return out;
      });
      check('test is meaningful: chunks with trunks are held', r.chunks >= 1, JSON.stringify(r));
      check('circles come as { name: Float32Array }, and each chunk holds one cylinder per circle of its species list', r.shaped && r.bad.length === 0, JSON.stringify(r));
    },
  },
  {
    // The trunk cylinder is as tall as its species (model height x biggest scale / stretch, or rule.colliderHeight), not a fixed 6 m
    name: 'rigid trees: a trunk cylinder is as tall as its species; a ball dropped on a 20 m trunk rests on top of it, one on a 3 m trunk rests at 3 m; felling one leaves the other as it was',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 600) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, T = __threedogThree, CH = G.chunkSize ?? 64, out = {};
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        const x = Math.round(P.position.x) + 8, zs = [Math.round(P.position.z) + 6, Math.round(P.position.z) - 6];
        // a 3 m species at the first spot and a 20 m one at the second, both scale 1 so the cylinder is exactly the model height
        const box = h => new T.BoxGeometry(1, h, 1).translate(0, h / 2, 0);
        const rule = { collider: 0.8, scale: [1, 1], stretch: [1, 1], sink: 0 };
        engine.vegetation.define('h10Short', { geometry: box(3), positions: [[x, zs[0]]], rule });
        engine.vegetation.define('h10Tall', { geometry: box(20), positions: [[x, zs[1]]], rule });
        const spots = [[x, zs[0], 3], [x, zs[1], 20]];
        const find = (sx, sz) => { for (const t of R.trees.values()) for (const c of t.colliders) { const p = c.translation(); if (Math.abs(p.x - sx) < 0.01 && Math.abs(p.z - sz) < 0.01) return c; } return null; };
        await pump(() => spots.every(([sx, sz]) => find(sx, sz)), 300);
        out.heights = spots.map(([sx, sz]) => { const c = find(sx, sz); return c ? 2 * c.halfHeight() : null; });
        // a ball from 30 m above each trunk's axis: it lands on the top face (radius 0.3), so rests at trunk top + 0.3
        const rest = async ([sx, sz]) => {
          const g = G.height(sx, sz), ball = R.add(new T.Mesh(new T.SphereGeometry(0.3, 8, 6), new T.MeshBasicMaterial()), { shape: 'ball', radius: 0.3 });
          R.setPosition(ball, [sx, g + 30, sz]);
          for (let i = 0; i < 240; i++) engine.dev.step(1 / 60, { render: false });
          const y = ball.body.translation().y - g; ball.remove(); return y;
        };
        out.rest = [await rest(spots[0]), await rest(spots[1])];
        // felling the tall one: its cylinder goes, the short one keeps its height
        const hit = engine.vegetation.instanceAt({ x, y: 0, z: zs[1] }, { radius: 1, species: 'h10Tall' });
        if (hit) engine.vegetation.cut('h10Tall', hit.cx, hit.cz, hit.id);
        out.hit = !!hit;
        await pump(() => !find(x, zs[1]), 300);
        out.tallGone = !find(x, zs[1]); const c = find(x, zs[0]); out.shortAfter = c ? 2 * c.halfHeight() : null;
        return out;
      });
      check('the cylinders are 3 m and 20 m tall', r.heights[0] === 3 && r.heights[1] === 20, JSON.stringify(r));
      check('a ball rests on top of each trunk (trunk height + its radius)', Math.abs(r.rest[0] - 3.3) < 0.1 && Math.abs(r.rest[1] - 20.3) < 0.1, JSON.stringify(r));
      check('felling the tall one removes its cylinder and leaves the short one as it was', r.hit && r.tallGone && r.shortAfter === 3, JSON.stringify(r));
    },
  },
];
