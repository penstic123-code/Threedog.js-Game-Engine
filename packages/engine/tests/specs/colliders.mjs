// engine.colliders on the open world page with real Rapier: a query answers from the grid as well as from Rapier (a trunk far from every physics source is seen), a tilted solid stops a
// walker inside the physics region, and the auto mover switches between Rapier and the grid with a hysteresis at the region edge. Same format as the other files here.
export const specs = [
  {
    name: 'sweep sees far trunk',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, CH = G.chunkSize ?? 64, home = P.position.clone();
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        // a trunk well beyond the region (REGION + REGION_KEEP = 48 m) of the only physics source, found through the ground's own collider list
        let trunk = null;
        const pcx = Math.floor(home.x / CH), pcz = Math.floor(home.z / CH), rectDist = (cx, cz) => Math.max(cx * CH - home.x, home.x - (cx + 1) * CH, 0, cz * CH - home.z, home.z - (cz + 1) * CH);
        for (let dz = -4; dz <= 4 && !trunk; dz++) for (let dx = -4; dx <= 4 && !trunk; dx++) {
          const cx = pcx + dx, cz = pcz + dz;
          if (rectDist(cx, cz) < 60) continue;   // the whole chunk must be out of reach of the region, or Rapier builds its trunks
          G.forEachCollider((cx + 0.5) * CH, (cz + 0.5) * CH, CH / 2, (x, z, rad) => { if (!trunk) trunk = { x, z, rad }; });
        }
        if (!trunk) return { trunk: null };
        const y = G.height(trunk.x, trunk.z) + 1, ky = Math.floor(trunk.x / CH) + ',' + Math.floor(trunk.z / CH);
        const inRapier = !!R.trees.get(ky)?.colliders?.length;
        const hit = engine.colliders.sweep([trunk.x - 6, y, trunk.z], [trunk.x + 6, y, trunk.z], { radius: 0.2 });
        return { trunk, far: Math.hypot(trunk.x - home.x, trunk.z - home.z), inRapier, hit: hit && { d: hit.distance, nx: hit.normal.x }, inside: engine.colliders.overlap([trunk.x, y, trunk.z]), beside: engine.colliders.overlap([trunk.x - 6, y, trunk.z]) };
      });
      check('test is meaningful: a trunk far from the player that Rapier holds no cylinder for', r.trunk && r.far > 60 && r.inRapier === false, JSON.stringify(r));
      check('the sweep stops at a trunk the grid knows and Rapier does not (another trunk on the line may be the first one)', r.hit && r.hit.d <= 6 - r.trunk.rad - 0.2 + 0.15, JSON.stringify(r));
      check('overlap is true in the trunk and false beside it', r.inside === true && r.beside === false, JSON.stringify(r));
    },
  },
  {
    name: 'tilted solid blocks walker in region',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground;
        await pump(() => R.terrain.size >= 9 && !R._srcPending && R.readyAt(P.position));
        // an NPC walks (the intro timeline holds the local player): 15 m south of the player, still inside the region, walking +x with a held move every step
        const sx = P.position.x - 4, sz = P.position.z - 15, box0 = engine.colliders._boxes.size;
        const npc = engine.players.add({ id: 'wallWalker', drive: () => {}, body: { spawn: { x: sx, z: sz } } }).character;
        const hold = engine.control.take(npc, { owner: 'tiltedWall', layer: 'script' });
        const walk = n => { for (let i = 0; i < n; i++) { hold.move(1, 0, false, 1 / 60); engine.dev.step(1 / 60, { render: false }); } return npc.position.x - sx; };
        const y0 = G.height(sx + 3, sz);
        const wall = engine.colliders.add({ shape: 'box', position: [sx + 3, y0 + 2, sz], size: [0.5, 4, 8], rotation: [0, 0, 0.001] });   // a rotation array is a tilted shape: Rapier holds it, the grid never sees it
        walk(10);
        const blocked = walk(150), name = npc.mover.name, upright = engine.colliders._boxes.size - box0;
        wall.remove(); const free = walk(150);
        hold.remove(); engine.players.get('wallWalker').remove();
        return { blocked, free, name, upright };
      });
      check('the walker is on the Rapier backend inside the region', r.name === 'rapier', JSON.stringify(r));
      check('the tilted solid stops it at its face (3 - 0.25 - radius from the start)', r.blocked > 1 && r.blocked < 2.6, JSON.stringify(r));
      check('the grid never held it, and after remove() the walker goes through', r.upright === 0 && r.free > 4, JSON.stringify(r));
    },
  },
  {
    name: 'lineClear sees tilted solid not ground',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, C = engine.colliders;
        await pump(() => R.terrain.size >= 9 && !R._srcPending && R.readyAt(P.position));
        const x = P.position.x - 4, z = P.position.z - 15, y = G.height(x + 3, z), a = [x, y + 1.5, z], b = [x + 6, y + 1.5, z];
        const before = C.lineClear(a, b);
        const wall = C.add({ shape: 'box', position: [x + 3, y + 2, z], size: [0.5, 4, 8], rotation: [0, 0, 0.001] });   // tilted: only Rapier holds it
        const blocked = !C.lineClear(a, b);
        wall.remove();
        const after = C.lineClear(a, b);
        // a line under the terrain passes through every terrain collider Rapier holds: the ground is not asked, so it stays clear
        const under = C.lineClear([x, G.height(x, z) - 3, z], [x + 10, G.height(x + 10, z) - 3, z]);
        return { before, blocked, after, under };
      });
      check('clear before, blocked by the tilted solid, clear after remove()', r.before === true && r.blocked === true && r.after === true, JSON.stringify(r));
      check('a line under the hillside is clear: the terrain does not answer lineClear', r.under === true, JSON.stringify(r));
    },
  },
  {
    name: 'sweep and overlap honour layers on tilted solid',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, G = engine.ground, C = engine.colliders;
        await pump(() => R.terrain.size >= 9 && !R._srcPending && R.readyAt(P.position));
        const x = P.position.x - 4, z = P.position.z - 15, y = G.height(x + 3, z) + 2;
        const walk = (passes, radius = 0.2) => C.walkable([x + 3, y - 2, z], { radius, passes });
        const beforeWalk = walk();
        const gate = C.add({ shape: 'box', position: [x + 3, y, z], size: [0.5, 4, 8], rotation: [0, 0, 0.001], layer: 'gate' });
        const plain = [[x, y, z], [x + 6, y, z], { radius: 0.2 }], thru = [[x, y, z], [x + 6, y, z], { radius: 0.2, passes: ['gate'] }], other = [[x, y, z], [x + 6, y, z], { radius: 0.2, passes: ['door'] }];
        const out = { beforeWalk, point: !walk(undefined, 0), blockedWalk: !walk(), passWalk: walk(['gate']), stops: !!C.sweep(...plain), passes: C.sweep(...thru) === null, otherLayer: !!C.sweep(...other),
          inside: C.overlap([x + 3, y, z]), insidePasses: C.overlap([x + 3, y, z], { passes: ['gate'] }) };
        gate.remove();
        out.gone = C.sweep(...plain) === null; out.afterWalk = walk();
        return out;
      });
      check('walkable sees a tilted gate, observes passes and removal', r.beforeWalk && r.point && r.blockedWalk && r.passWalk && r.afterWalk, JSON.stringify(r));
      check('a layered tilted solid stops a sweep, a mover that passes its layer goes through, another layer does not', r.stops && r.passes && r.otherLayer, JSON.stringify(r));
      check('overlap skips it for a mover that passes the layer, and it is gone after remove()', r.inside === true && r.insidePasses === false && r.gone, JSON.stringify(r));
    },
  },
  {
    name: 'mover switch hysteresis',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pump = async (cond, max = 900) => { for (let i = 0; i < max && !cond(); i++) { engine.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); } return cond(); };
        engine.dev.halt();
        const R = engine.rigid, P = engine.players.local.character, home = P.position.clone();
        await pump(() => R.terrain.size >= 9 && !R._srcPending);
        // an NPC, not a player: a player's body is a physics stream source of its own (core/stream/streamSources.js), so it would always stand in its own region
        const npcRec = engine.characters.npcs.add({ id: 'edgeNpc', name: 'Edge', position: { x: home.x + 30, z: home.z } });
        for (let i = 0; i < 30 && !engine.characters.npcs.character(npcRec.id); i++) await pump(() => false, 1);
        const npc = engine.characters.npcs.character(npcRec.id);
        const hold = engine.control.take(npc, { owner: 'hysteresis', layer: 'script' });
        const nearest = x => { const a = R._anchors; let m = Infinity; for (let i = 0; i < a.length; i += 2) m = Math.min(m, Math.hypot(a[i] - x, a[i + 1] - home.z)); return m; };
        const xFor = want => { let x = home.x; while (nearest(x) < want && x < home.x + 300) x += 0.25; return x - home.x; };   // metres along +x where the nearest anchor is `want` away (resting crates are anchors too)
        const at = want => { const d = xFor(want); npc.placeAt({ x: home.x + d, z: home.z }); hold.move(0, 0, false, 1 / 60); engine.dev.step(1 / 60, { render: false }); hold.move(0, 0, false, 1 / 60); engine.dev.step(1 / 60, { render: false }); return npc.mover.name; };
        const names = { in39: at(39), out44: at(44), out50: at(52), back44: at(44), back39: at(39) };
        const flips = []; let last = at(46);
        for (let i = 0; i < 20; i++) { const n = at(46 + (i % 2 ? 0.5 : -0.5)); if (n !== last) flips.push(n); last = n; }   // jitter around 46 m, inside the keep band
        hold.remove(); npcRec.remove();
        return { names, flips };
      });
      check('inside 40 m the NPC walks on Rapier', r.names.in39 === 'rapier', JSON.stringify(r));
      check('between 40 and 48 m it stays on the backend it had (Rapier going out)', r.names.out44 === 'rapier', JSON.stringify(r));
      check('beyond 48 m it is on the grid mover', r.names.out50 === 'simple', JSON.stringify(r));
      check('coming back, 44 m keeps the grid mover; 39 m takes Rapier again', r.names.back44 === 'simple' && r.names.back39 === 'rapier', JSON.stringify(r));
      check('jitter inside the band flips nothing', r.flips.length === 0, JSON.stringify(r));
    },
  },
];
