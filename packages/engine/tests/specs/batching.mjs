// engine.gfx.batching (core/stream/Batching.js): repeated static props drawn as one InstancedMesh per cell. Same style as the other files here.
// Uses the open-world example: 24 'rock' props placed in one 64 m cell next to the player (ids bt-<i>), plus 10 with batch: false.

/** Load the test props and wait until their models are built (prop models are async) */
async function setup() {
  const tick = () => new Promise(r => setTimeout(r, 0));
  engine.dev.halt();
  const W = engine.world, B = engine.gfx.batching, cs = B.cell, p = engine.players.local.character.position;
  const ox = Math.floor(p.x / cs) * cs, oz = Math.floor(p.z / cs) * cs, cell = `${ox / cs},${oz / cs}`;
  const props = [];
  for (let i = 0; i < 24; i++) props.push({ id: `bt-${i}`, model: 'rock', x: ox + 6 + (i % 6) * 9, z: oz + 6 + Math.floor(i / 6) * 9 });
  for (let i = 0; i < 10; i++) props.push({ id: `bt-off-${i}`, model: 'pine', batch: false, x: ox + 10 + i * 4, z: oz + 50 });
  engine.content.load({ props });
  for (let i = 0; i < 40 && (!W.view('bt-23') || !W.view('bt-off-9') || !W.ready); i++) { engine.dev.step(0.1); await tick(); }
  engine.dev.step(0.1);
  const batchOf = id => B.of(W.view(id))[0] ?? null;
  return { W, B, cell, batchOf, tick };
}

export const specs = [
  {
    // 不许绕开: unloading one block must not dispose the kit other blocks still draw (the renderer rebuilds all their state), and the last user must still free it
    name: '[guard] engine.remove: a geometry or material another object uses stays; it goes with its last user (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        engine.dev.halt();
        const T = __threedogThree, g = new T.BoxGeometry(), m = new T.MeshStandardMaterial(), solo = new T.BoxGeometry(), soloM = new T.MeshStandardMaterial();
        const seen = { g: 0, m: 0, solo: 0, soloM: 0 };
        g.addEventListener('dispose', () => seen.g++); m.addEventListener('dispose', () => seen.m++); solo.addEventListener('dispose', () => seen.solo++); soloM.addEventListener('dispose', () => seen.soloM++);
        const block = extra => { const b = new T.Group(); b.add(new T.Mesh(g, m), new T.Mesh(g, m)); if (extra) b.add(new T.Mesh(solo, soloM)); engine.add(b); return b; };
        const a = block(true), b = block(), c = block(), d = block();
        engine.remove(a);
        const first = { ...seen };
        await new Promise(r => setTimeout(r, 0));   // a new task: the count is made again
        engine.remove(b);
        const second = { ...seen };
        engine.remove(c, d);   // same call, the last users of the kit
        const last = { ...seen };
        const loose = new T.Mesh(new T.BoxGeometry(), new T.MeshBasicMaterial()); let looseFreed = 0; loose.geometry.addEventListener('dispose', () => looseFreed++);
        engine.remove(loose);   // never in the scene: disposed as before
        return { first, second, last, looseFreed };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('removing a block keeps the shared kit and frees only what was its own', r.first.g === 0 && r.first.m === 0 && r.first.solo === 1 && r.first.soloM === 1, JSON.stringify(r.first));
      check('the same in a later task', r.second.g === 0 && r.second.m === 0, JSON.stringify(r.second));
      check('the last users free the kit', r.last.g > 0 && r.last.m > 0, JSON.stringify(r.last));
      check('an object that was never in the scene is disposed', r.looseFreed === 1, String(r.looseFreed));
    },
  },
  {
    // 不许绕开: what made a block's arrival and departure expensive in the city run. A row of blocks must not unload inside one frame; unloading must not walk the whole scene
    // when batches hold the whole kit; one block leaving must not list every batched parent again
    name: '[guard] entry frames: unloads take turns in engine.jobs, no scene count for a held kit, skip list redone only for changed parents (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => { try {
        engine.dev.halt();
        const T = __threedogThree, S = engine.stream, B = engine.gfx.batching, was = S.radius, p = new T.Vector3(9000, 0, 9000), src = S.addSource(p, { physics: false });
        S.radius = 50;
        let unloaded = 0; const burn = () => { const end = performance.now() + 4; while (performance.now() < end); unloaded++; };   // longer than the jobs budget: one unload per frame
        const hs = []; for (let i = 0; i < 5; i++) hs.push(S.add({ position: [9000 + i, 0, 9000], radius: 1, build: () => new T.Group(), dispose: burn }));
        engine.dev.step(1 / 30); engine.dev.step(1 / 30);
        const built = hs.filter(h => h.built).length;
        p.x += 1000; S._update();
        const sameFrame = unloaded;
        engine.jobs.run({ deterministic: false });
        const oneTurn = unloaded;
        p.x -= 1000; S._update(); engine.jobs.run({ deterministic: false });   // the source came back: its turn finds the entry in range again
        const back = unloaded;
        p.x += 1000; engine.dev.step(1 / 30); engine.dev.step(1 / 30);   // a stepped frame still drains them
        const stepped = unloaded;
        for (const h of hs) h.remove();
        src.remove(); S.radius = was;
        const g = new T.BoxGeometry(), m = new T.MeshStandardMaterial(), roots = [];
        for (let i = 0; i < 12; i++) { const o = new T.Group(); o.userData.batch = true; o.position.set(9000 + i, 0, 0); o.add(new T.Mesh(g, m), new T.Mesh(g, m)); engine.add(o); roots.push(o); }
        engine.dev.step(1 / 30); B.skip(); B.unskip();
        const kept = B.skips.get(roots[1]), held = B.held.has(g) && B.held.has(m);
        engine.remove(roots[0]);
        const scanned = !!engine._users;
        B.skip(); B.unskip();
        const same = B.skips.get(roots[1]) === kept && !!kept, gone = !B.skips.has(roots[0]);
        engine.remove(...roots.slice(1));
        return { built, sameFrame, oneTurn, back, stepped, held, scanned, same, gone };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      const s = JSON.stringify(r);
      check('entries were built', r.built === 5, s);
      check('going out of range unloads nothing inside the frame that noticed', r.sameFrame === 0, s);
      check('one jobs turn unloads what its budget allows, not the row', r.oneTurn >= 1 && r.oneTurn < 5, s);
      check('an entry whose source came back is not unloaded when its turn comes', r.back <= r.oneTurn + 1 && r.back < 5, s);
      check('engine.dev.step still finishes the unloads (5, plus the one already gone that was rebuilt when the source came back)', r.stepped === 6, s);
      check('a kit held by batches is unloaded with no walk of the scene', r.held && !r.scanned, s);
      check('a root leaving relists only its own parent', r.same && r.gone, s);
    },
  },
  {
    // 不许绕开: the two costs the city run found. A block-sized root must not be checked mesh by mesh every frame, and three must not walk batched originals in the
    // draw; both while game code still sees the scene as built, and everything that is not batched still draws
    name: '[guard] batching: the default cell reaches across streamed blocks, so a model used a few times per block still batches (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, g = new T.BoxGeometry(0.3, 0.3, 0.3), m = new T.MeshStandardMaterial(), p = engine.players.local.character.position, step = engine.stream.cellSize, cs = B.cell, parts = [];
        const ox = Math.floor(p.x / cs) * cs, oz = Math.floor(p.z / cs) * cs;
        // one root per stream cell, three copies each: under minCount in every block, over it across the four. A default cell of one stream cell leaves all twelve plain
        for (let k = 0; k < 4; k++) {
          const root = new T.Group(); root.userData.batch = true; root.position.set(ox + 1 + k * step, p.y + 30, oz + 1);
          for (let i = 0; i < 3; i++) { const x = new T.Mesh(g, m); x.position.x = i; root.add(x); parts.push(x); }
          engine.scene.add(root);
        }
        engine.dev.step(0.05); engine.dev.step(0.05);
        const at = parts.map(x => B.of(x)[0]?.mesh ?? null);
        return { cell: cs, step, batched: at.filter(Boolean).length, batches: new Set(at).size };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('twelve copies over four stream cells become one batch', r.batched === 12 && r.batches === 1, JSON.stringify(r));
    },
  },
  {
    name: '[guard] batching: big roots stay inside the per-frame check bound; batched originals skip the draw walk only (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, g = new T.BoxGeometry(0.3, 0.3, 0.3), m = new T.MeshStandardMaterial(), p = engine.players.local.character.position, roots = [], parts = [];
        let walked = 0, checked = 0, plainWalked = 0;
        const spy = x => { const w = x.updateMatrixWorld, c = x.updateMatrix;
          x.updateMatrixWorld = function (f) { walked++; return w.call(this, f); }; x.updateMatrix = function () { checked++; return c.call(this); }; };
        for (let k = 0; k < 4; k++) {
          const root = new T.Group(); root.userData.batch = true; root.position.set(p.x + k * 3, p.y + 30, p.z);
          for (let i = 0; i < 300; i++) { const x = new T.Mesh(g, m); x.position.set(i % 20 * 0.1, 0, Math.floor(i / 20) * 0.1); root.add(x); parts.push(x); }
          engine.scene.add(root); roots.push(root);
        }
        const plain = new T.Mesh(new T.BoxGeometry(0.3, 0.3, 0.3), new T.MeshStandardMaterial()); roots[0].add(plain);
        engine.dev.step(0.05); engine.dev.step(0.05);
        const batched = parts.every(x => B.of(x).length === 1) && B.of(plain).length === 0;
        for (const x of parts) spy(x);
        const pw = plain.updateMatrixWorld; plain.updateMatrixWorld = function (f) { plainWalked++; return pw.call(this, f); };
        engine.dev.step(0.05);
        const frame = { walked, checked, plainWalked };
        const kids = roots[0].children.length, found = []; roots[0].traverse(o => { if (o.isMesh) found.push(o); });
        const late = new T.Mesh(new T.BoxGeometry(0.3, 0.3, 0.3), new T.MeshStandardMaterial()); let lateWalked = 0;
        const lw = late.updateMatrixWorld; late.updateMatrixWorld = function (f) { lateWalked++; return lw.call(this, f); }; roots[1].add(late);
        engine.dev.step(0.05);
        const a = new T.Matrix4(), b = new T.Matrix4(), at = B.of(parts[0])[0];
        at.mesh.getMatrixAt(at.index, a); roots[0].position.x += 2; engine.dev.step(0.05);
        const now = B.of(parts[0])[0]; now.mesh.getMatrixAt(now.index, b);
        const moved = b.elements[12] - a.elements[12];
        const part = parts[1000]; part.position.y += 1;   // a part changed behind batching's back: the slower lap still finds it
        let lap = 0; while (B.of(part).length && lap < 40) { engine.dev.step(0.05); lap++; }
        const evicted = B.of(part).length === 0;
        for (const x of roots) engine.remove(x);
        engine.dev.step(0.05);
        return { batched, frame, kids, found: found.length, lateWalked, moved, lap, evicted, left: [...B.skips.values()].filter(s => roots.includes(s.parent)).length, swapped: B.skipping };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('1200 meshes in 4 roots are batched, the odd one out is not', r.batched, JSON.stringify(r));
      check('a frame checks at most about one bound plus one root of meshes, not all 1200', r.frame.checked > 0 && r.frame.checked <= 600, JSON.stringify(r.frame));
      check('three does not walk batched originals in a frame', r.frame.walked === 0, JSON.stringify(r.frame));
      check('the plain mesh beside them is still walked', r.frame.plainWalked > 0, JSON.stringify(r.frame));
      check('after the frame the scene is as built (children and traverse)', r.kids === 301 && r.found === 301, JSON.stringify(r));
      check('a child added later to a root with batched meshes is walked in the next frame', r.lateWalked > 0, String(r.lateWalked));
      check('moving a root still moves its instances', Math.abs(r.moved - 2) < 1e-4, String(r.moved));
      check('a part moved by hand is still found by the round robin within a lap', r.evicted, JSON.stringify(r));
      check('removed roots leave the skip list, nothing stays swapped', r.left === 0 && r.swapped === false, JSON.stringify(r));
    },
  },
  {
    // one model, one root, over a thousand parts (an imported apartment): the verify lap is cut in slices by entries, not by roots
    name: '[guard] batching: one root with 1200 parts is verified in slices per frame, and a part moved by hand is still found (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, g = new T.BoxGeometry(0.3, 0.3, 0.3), m = new T.MeshStandardMaterial(), p = engine.players.local.character.position, parts = [];
        let verified = 0;
        const root = new T.Group(); root.userData.batch = true; root.position.set(p.x, p.y + 30, p.z);
        for (let i = 0; i < 1200; i++) {
          const x = new T.Mesh(g, m); x.position.set(i % 40 * 0.1, 0, Math.floor(i / 40) * 0.1); root.add(x); parts.push(x);
          const c = x.updateMatrix; x.updateMatrix = function () { verified++; return c.call(this); };   // a skipped original is only ever updated by the verify lap
        }
        engine.scene.add(root); engine.dev.step(0.05); engine.dev.step(0.05);
        const batched = parts.every(x => B.of(x).length === 1);
        verified = 0; engine.dev.step(0.05);
        const perFrame = verified;
        const part = parts[1150]; part.position.y += 1;
        let lap = 0; while (B.of(part).length && lap < 40) { engine.dev.step(0.05); lap++; }
        const evicted = B.of(part).length === 0;
        engine.remove(root); engine.dev.step(0.05);
        return { batched, perFrame, lap, evicted };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('the 1200 parts are batched', r.batched, JSON.stringify(r));
      check('a frame (a step runs one or two) verifies about the entry budget, not all 1200', r.perFrame > 0 && r.perFrame <= 700, JSON.stringify(r));
      check('a moved part at the end of the root is found within a lap of slices', r.evicted && r.lap >= 2 && r.lap <= 12, JSON.stringify(r));
    },
  },
  {
    // 不许绕开: a game's own scene.add / engine.add meshes are never moved to layer 31 or drawn by an InstancedMesh unless userData.batch = true
    name: '[guard] batching: game-made meshes stay as made (layer 0, own Raycaster hits them); dev hint names the opt-in; userData.batch = true batches them (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, g = new T.BoxGeometry(0.4, 0.4, 0.4), m = new T.MeshStandardMaterial(), p = engine.players.local.character.position;
        const mine = [], opted = [];
        // Count across all shadow variants. The draw key includes both shadow
        // flags; a geometry/material-only lookup silently missed every entry.
        const plainCount = gg => {
          const prefix = `${gg.id}|${m.id}|`;
          let n = 0;
          for (const [key, item] of B.plain) if (key.startsWith(prefix)) n += item.n;
          return n;
        };
        for (let i = 0; i < 12; i++) { const x = new T.Mesh(g, m); x.position.set(p.x + 3 + i * 0.6, p.y + 40, p.z + 3); (i % 2 ? engine.scene : engine).add(x); mine.push(x); }
        engine.dev.step(0.05); engine.dev.step(0.05);
        const rc = new T.Raycaster(new T.Vector3(mine[0].position.x, p.y + 60, mine[0].position.z), new T.Vector3(0, -1, 0));
        rc.camera = engine.camera;
        const own = { layer0: mine.every(x => x.layers.mask === 1 && !B.of(x).length), hit: rc.intersectObjects(engine.scene.children, true)[0]?.object === mine[0],
          hint: B.stats.hint ?? null, counted: plainCount(g), perf: /userData\.batch = true/.test(engine.dev.inspect.perf().text) };
        const caster = new T.Mesh(g, m);
        caster.castShadow = true;
        caster.position.copy(mine[0].position);
        engine.add(caster);
        engine.dev.step(0.05);
        own.split = plainCount(g) === 13 && B.counted.get(caster)?.[0] !== B.counted.get(mine[0])?.[0] && B.stats.hint === own.hint;
        const g2 = new T.BoxGeometry(0.2, 0.2, 0.2);
        for (let i = 0; i < 12; i++) { const x = new T.Mesh(g2, m); x.position.set(p.x + 3 + i * 0.6, p.y, p.z + 5); x.userData.batch = true; engine.scene.add(x); opted.push(x); }
        engine.dev.step(0.05); engine.dev.step(0.05);
        const opt = { batched: opted.every(x => B.of(x).length === 1) };
        // R09-3: roots batching refuses (instanced, animated) never count toward the opt-in hint, which would tell the game to mark them for nothing
        const g3 = new T.BoxGeometry(0.3, 0.3, 0.3), g4 = new T.BoxGeometry(0.25, 0.25, 0.25), refused = [];
        for (let i = 0; i < 12; i++) {
          const inst = new T.InstancedMesh(g3, m, 1); inst.position.set(p.x + 3 + i * 0.6, p.y + 40, p.z + 7);
          const anim = new T.Group(); anim.add(new T.Mesh(g4, m)); anim.animations = [new T.AnimationClip('idle', 1, [new T.VectorKeyframeTrack('.position', [0, 1], [0, 0, 0, 0, 1, 0])])];   // the clip moves the root: refused whole
          anim.position.set(p.x + 3 + i * 0.6, p.y + 40, p.z + 9);
          engine.add(inst); engine.add(anim); refused.push(inst, anim);
        }
        engine.dev.step(0.05); engine.dev.step(0.05);
        opt.refusedCounted = [g3, g4].map(plainCount);
        for (const x of [...mine, caster, ...opted, ...refused]) engine.remove(x);
        engine.dev.step(0.05);
        return { own, opt, after: plainCount(g) > 0 };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('12 identical game meshes (scene.add and engine.add) are not batched: layer 0, no instance', r.own.layer0, JSON.stringify(r.own));
      check('a plain THREE.Raycaster over the scene hits the game mesh itself', r.own.hit, JSON.stringify(r.own));
      check('dev hint in batching.stats and inspect.perf() names userData.batch = true', r.own.counted === 12 && /userData\.batch = true/.test(r.own.hint) && r.own.perf, JSON.stringify(r.own));
      check('an incompatible shadow caster counts separately without inflating the hint', r.own.split, JSON.stringify(r.own));
      check('userData.batch = true opts game meshes in (batched)', r.opt.batched, JSON.stringify(r.opt));
      check('instanced and animated game roots (which batching refuses) do not count toward the hint', r.opt.refusedCounted.every(n => n === 0), JSON.stringify(r.opt));
      check('removed game meshes no longer count toward the hint', r.after === false, String(r.after));
    },
  },
  {
    // 不许绕开: a model that repeats a part inside itself (an imported room of planks) batches by itself through assets.model; the part its clip moves stays a plain mesh;
    // rays still name the original part; batch: false keeps the copy as plain meshes
    name: '[guard] batching: assets.model of a model with internal repeats batches its still parts, not the animated one; batch: false opts out (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, p = engine.players.local.character.position, url = '/models/batch-repeats.gltf';   // 10 tile_i nodes share one mesh, 'fan' too and a clip spins it
        const room = await engine.assets.model(url), plain = await engine.assets.model(url, { batch: false });
        // the model's repeats are celled by their own place (cell / 16): put the 10 tiles (11 m long) inside one such cell, so the test is about batching, not about where the grid edge falls
        const pc = B.cell / 16, ax = Math.floor(p.x / pc) * pc + 2, ay = Math.floor((p.y + 30) / pc) * pc + 1, az = Math.floor(p.z / pc) * pc + 2;
        room.position.set(ax, ay, az); plain.position.set(ax, ay + 40, az);
        engine.scene.add(room); engine.scene.add(plain);
        engine.dev.step(0.05); engine.dev.step(0.05);
        const tile = room.getObjectByName('tile_3'), fan = room.getObjectByName('fan');
        const down = (o, root) => engine.rays.cast(o.getWorldPosition(new T.Vector3()).add(new T.Vector3(0.1, 1, 0.1)), new T.Vector3(0, -1, 0), { far: 2, targets: [root] });
        const hit = down(tile, room), plainHit = down(plain.getObjectByName('tile_3'), plain);
        const out = { flag: room.userData.batch, plainFlag: plain.userData.batch ?? null, tiles: B.of(room).length, tileHidden: tile.layers.mask !== 1, fanDrawn: fan.layers.mask === 1,
          hitName: hit?.object?.name ?? null, plainHit: plainHit?.object?.name ?? null, plainBatched: B.of(plain).length, plainDrawn: plain.getObjectByName('tile_3').layers.mask === 1 };
        engine.remove(room); engine.remove(plain); engine.dev.step(0.05);
        return out;
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('the copy of a model with 10 repeats is opted in (userData.batch = true)', r.flag === true, JSON.stringify(r));
      check('its 10 still tiles draw as instances (originals on the batching layer)', r.tiles === 10 && r.tileHidden, JSON.stringify(r));
      check('the part its clip moves stays a plain drawn mesh', r.fanDrawn, JSON.stringify(r));
      check('engine.rays.cast still returns the original part by name (batched and plain alike)', r.hitName === 'tile_3' && r.plainHit === 'tile_3', JSON.stringify(r));
      check('assets.model(url, { batch: false }) keeps plain meshes', r.plainFlag === null && r.plainBatched === 0 && r.plainDrawn, JSON.stringify(r));
    },
  },
  {
    // 不许绕开: the repeats inside one big model are celled by their own place (an apartment of 1907 parts was one batch whose box was the whole flat: nothing culled)
    name: '[guard] batching: a big model with internal repeats becomes several batches with tight boxes; those behind the camera are frustum culled (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { B } = await window.__bt();
        const T = __threedogThree, p = engine.players.local.character.position;
        const geo = new T.BoxGeometry(0.5, 0.5, 0.5), mat = new T.MeshStandardMaterial(), root = new T.Group();
        for (let i = 0; i < 200; i++) { const m = new T.Mesh(geo, mat); m.position.set((i % 100) * 1.5 - 75, 0, i < 100 ? 0 : 3); root.add(m); }   // 150 m long, one model
        B.markRepeats(root);
        root.position.set(p.x, p.y + 30, p.z);
        engine.scene.add(root); engine.dev.step(0.05); engine.dev.step(0.05);
        const batches = B._batches.filter(b => b.items.includes(root) || b.items.some(o => o === root));
        const cs = B.cell / 16, reach = Math.hypot(cs, cs, cs);
        const cam = new T.PerspectiveCamera(60, 1, 0.1, 400);
        const seen = dir => {
          cam.position.set(p.x - 80 * dir, p.y + 30, p.z); cam.lookAt(p.x + 100 * dir, p.y + 30, p.z); cam.updateMatrixWorld(true);
          const f = new T.Frustum().setFromProjectionMatrix(new T.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
          return batches.filter(b => { b.mesh.updateMatrixWorld(true); return f.intersectsObject(b.mesh); }).reduce((n, b) => n + b.count, 0);
        };
        const out = { flag: root.userData.batchParts, n: batches.length, total: batches.reduce((n, b) => n + b.count, 0), tight: batches.every(b => (b.mesh.boundingSphere ?? (b.mesh.computeBoundingSphere(), b.mesh.boundingSphere)).radius <= reach),
          all: seen(1) , partial: 0 };
        // a camera in the middle looking one way sees only the parts ahead of it
        cam.position.set(p.x, p.y + 30, p.z); cam.lookAt(p.x + 100, p.y + 30, p.z); cam.updateMatrixWorld(true);
        const f = new T.Frustum().setFromProjectionMatrix(new T.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
        out.partial = batches.filter(b => f.intersectsObject(b.mesh)).reduce((n, b) => n + b.count, 0);
        engine.remove(root); engine.dev.step(0.05);
        return out;
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('markRepeats marks the model as celled by its parts', r.flag === true, JSON.stringify(r));
      check('200 parts over 150 m become several batches, all of them instanced', r.n >= 4 && r.total === 200, JSON.stringify(r));
      check('every batch box is within one part cell', r.tight, JSON.stringify(r));
      check('a camera at the middle looking one way culls the batches behind it', r.partial > 0 && r.partial < r.total, JSON.stringify(r));
    },
  },
  {
    name: 'batching: same-model props become one batch per cell; move / recolor / pick / remove one item; batch: false opt-out; shadows (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => { try {
        const { W, B, cell, batchOf } = await window.__bt();
        const b0 = batchOf('bt-0'), mine = B._batches.filter(b => b.cell === cell && b.items.includes(W.view('bt-0')));
        const same = Array.from({ length: 24 }, (_, i) => batchOf(`bt-${i}`)?.mesh).every(m => m && m === b0.mesh);
        const first = { ok: !!b0, isInstanced: !!b0?.mesh.isInstancedMesh, batches: mine.length, count: mine[0]?.count,
          cast: b0?.mesh.castShadow, receive: b0?.mesh.receiveShadow,
          meshHidden: (() => { let h = true; W.view('bt-0').traverse(o => { if (o.isMesh && o.visible && o.layers.test(engine.camera.layers)) h = false; }); return h; })(), same,
          inScene: (() => { let s = false; for (let o = b0?.mesh; o; o = o.parent) if (o === engine.scene) s = true; return s; })() };
        // opt-out
        const off = Array.from({ length: 10 }, (_, i) => W.view(`bt-off-${i}`));
        const optOut = { built: off.every(Boolean), none: off.every(o => o && !B.of(o).length), visible: off.every(o => { let v = false; o?.traverse(m => { if (m.isMesh && m.visible && m.layers.test(engine.camera.layers)) v = true; }); return v; }) };
        // move one inside a fixed step (gameplay changes go through fixed steps / ops)
        const at = W.get('bt-5').position, to = { x: at.x + 1.5, z: at.z + 1 };
        const h = engine.onFixed(() => { W.move('bt-5', to); h.remove(); }); engine.dev.step(0.1);
        const s = batchOf('bt-5'), a = s.mesh.instanceMatrix.array, o = s.index * 16;
        const moved = { x: a[o + 12], z: a[o + 14], want: to, viewX: W.view('bt-5').position.x };
        // recolor
        B.tint(W.view('bt-7'), 0xff0000); engine.dev.step(0.05);
        const t = batchOf('bt-7'), c = t.mesh.instanceColor.array.slice(t.index * 3, t.index * 3 + 3), other = batchOf('bt-8');
        const tint = { c: [...c], other: [...other.mesh.instanceColor.array.slice(other.index * 3, other.index * 3 + 3)] };
        // pick: the ray returns the original item, not the batch
        const pos = W.view('bt-5').position, hit = engine.rays.cast([to.x, pos.y + 30, to.z], [0, -1, 0]);
        let root = hit?.object; while (root && root.parent !== engine.scene) root = root.parent;
        const pick = { hit: !!hit, isItem: root === W.view('bt-5'), notBatch: !hit?.object.isInstancedMesh };
        // remove one
        const n0 = batchOf('bt-0').mesh.count, h2 = engine.onFixed(() => { W.remove('bt-9'); h2.remove(); }); engine.dev.step(0.1);
        const removed = { before: n0, after: batchOf('bt-0').mesh.count, gone: !W.view('bt-9') };
        const d = engine.describe().perf.batching;
        return { first, optOut, moved, tint, pick, removed, describe: d };
      } catch (err) { return { err: String(err.stack) }; } });
      if (r.err) { check('runs without error', false, r.err); return; }
      check('24 same-model props in one cell: one InstancedMesh batch holding all of them, in the scene', r.first.ok && r.first.isInstanced && r.first.batches === 1 && r.first.count >= 24 && r.first.same && r.first.inScene, JSON.stringify(r.first));
      check('the placed object stays, its own meshes are hidden (drawn by the batch)', r.first.meshHidden, JSON.stringify(r.first));
      check('batch casts and receives shadows like the props', r.first.cast === true && r.first.receive === true, JSON.stringify(r.first));
      check('batch: false props are not batched and draw on their own', r.optOut.built && r.optOut.none && r.optOut.visible, JSON.stringify(r.optOut));
      check('world.move of one item moves its instance', Math.abs(r.moved.x - r.moved.want.x) < 1e-3 && Math.abs(r.moved.z - r.moved.want.z) < 1e-3, JSON.stringify(r.moved));
      check('tint recolors only that instance', r.tint.c[0] === 1 && r.tint.c[1] === 0 && r.tint.c[2] === 0 && r.tint.other.every(v => v === 1), JSON.stringify(r.tint));
      check('engine.rays.cast returns the item (its original mesh), not the batch', r.pick.hit && r.pick.isItem && r.pick.notBatch, JSON.stringify(r.pick));
      check('world.remove of one item takes its instance out', r.removed.gone && r.removed.after === r.removed.before - 1, JSON.stringify(r.removed));
      check('describe().perf.batching reports batches / instances / saved', r.describe && r.describe.batches >= 1 && r.describe.saved === r.describe.instances - r.describe.batches, JSON.stringify(r.describe));
    },
  },
  {
    name: 'batching: unloading a cell frees its batch, coming back rebuilds it; saves identical with batching on / off and after save-load; global switch (open world)',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { W, B, cell, batchOf, tick } = await window.__bt();
        const P = engine.players.local.character, home = P.position.clone();
        const here = () => B._batches.filter(b => b.cell === cell).length;
        const before = { batches: here(), mesh: batchOf('bt-0')?.mesh };
        const jump = (x, dt) => {
          const once = engine.onFixed(() => { once.remove(); P.placeAt({ x, z: home.z }); });
          engine.dev.step(dt);
        };
        jump(home.x + 2000, 3);
        const away = { batches: here(), view: !!W.view('bt-0'), data: !!W.get('bt-0'), freed: !before.mesh?.parent };
        jump(home.x, 0.1);
        for (let i = 0; i < 40 && !W.view('bt-23'); i++) { engine.dev.step(0.1); await tick(); }
        engine.dev.step(0.1);
        const back = { batches: here(), item: !!batchOf('bt-0') };
        // saves: batching never touches save data
        const c1 = JSON.stringify(engine.saves.collect().parts);
        B.enabled = false;
        const off = { batches: B._batches.length, shown: (() => { let v = false; W.view('bt-0').traverse(m => { if (m.isMesh && m.visible && m.layers.test(engine.camera.layers)) v = true; }); return v; })() };
        const c2 = JSON.stringify(engine.saves.collect().parts);
        B.enabled = true; engine.dev.step(0.05);
        const on = { item: !!batchOf('bt-0') };
        // world.owed (near-sim bookkeeping) is left out: it drops the player entry on load with or without batching
        const parts = () => { const p = engine.saves.collect().parts; if (p.world) delete p.world.owed; return JSON.stringify(p); };
        const cs = parts();
        await engine.saves.save('bt-save');
        await engine.saves.load('bt-save');
        const c3 = parts();
        return { before: before.batches, away, back, off, on, same12: c1 === c2, same13: cs === c3, diff: (() => { const a = JSON.parse(cs), b = JSON.parse(c3), out = []; for (const k in a) if (JSON.stringify(a[k]) !== JSON.stringify(b[k])) out.push(k + ': ' + JSON.stringify(a[k]).slice(0, 300) + ' VS ' + JSON.stringify(b[k]).slice(0, 300)); return out.join(' | '); })() };
      });
      check('cell near: has a batch', r.before >= 1, String(r.before));
      check('walk far: views torn down, the cell batch is freed (removed from the scene), data kept', r.away.batches === 0 && !r.away.view && r.away.data && r.away.freed, JSON.stringify(r.away));
      check('walk back: the batch is rebuilt', r.back.batches >= 1 && r.back.item, JSON.stringify(r.back));
      check('batching.enabled = false dissolves every batch and shows the originals; true batches again', r.off.batches === 0 && r.off.shown && r.on.item, JSON.stringify({ off: r.off, on: r.on }));
      check('save data identical with batching on and off', r.same12);
      check('save -> load round trip: save data identical', r.same13, r.diff);
    },
  },
  {
    // 不许绕开 (group V 5): hiding a Group between the root and a batched mesh hides it in the scene, so the batch must let go of it too
    name: '[guard] batching: a hidden Group between the root and a batched mesh takes the object out of its batch',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { B, tick } = await window.__bt();
        const T = __threedogThree, geo = new T.BoxGeometry(), mat = new T.MeshStandardMaterial(), p = engine.players.local.character.position, roots = [], subs = [];
        for (let i = 0; i < Math.max(B.minCount, 10) + 2; i++) {
          const root = new T.Group(), sub = new T.Group();   // root -> sub -> mesh
          root.userData.batch = true; root.position.set(p.x + 3 + i * 1.5, 0, p.z + 40); sub.add(new T.Mesh(geo, mat)); root.add(sub); engine.add(root); roots.push(root); subs.push(sub);
        }
        for (let i = 0; i < 6; i++) { engine.dev.step(0.1); await tick(); }
        const before = B.of(roots[0]).length > 0;
        const warns = [], w0 = console.warn; console.warn = (...a) => { warns.push(String(a[0])); };
        subs[0].visible = false;
        for (let i = 0; i < 10; i++) { engine.dev.step(0.1); await tick(); }
        const afterHide = B.of(roots[0]).length > 0, others = B.of(roots[1]).length > 0;
        subs[0].visible = true;   // group Q 1: hidden is not a change of the model: it rejoins when shown again, no eviction warning, geometry not banned
        for (let i = 0; i < 40; i++) { engine.dev.step(0.1); await tick(); }
        const afterShow = B.of(roots[0]).length > 0, banned = B.banned.has(roots[0].children[0].children[0].geometry);
        console.warn = w0;
        engine.remove(...roots);
        return { before, afterHide, others, afterShow, banned, warns };
      });
      check('with the Group shown the object is in a batch, as are its neighbours', r.before && r.others, JSON.stringify(r));
      check('hiding the middle Group removes it from the batch', !r.afterHide, JSON.stringify(r));
      check('showing it again batches it again, no warning, geometry not banned', r.afterShow && !r.banned && !r.warns.length, JSON.stringify(r));
    },
  },
  {
    // group Q review: a part that changed while hidden is judged as at first tracking, not blindly rejoined
    name: '[guard] batching: a part hidden, given its own render order, then shown is not batched again',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { B, tick } = await window.__bt();
        const T = __threedogThree, geo = new T.BoxGeometry(), mat = new T.MeshStandardMaterial(), p = engine.players.local.character.position, roots = [], subs = [];
        for (let i = 0; i < Math.max(B.minCount, 10) + 2; i++) {
          const root = new T.Group(), sub = new T.Group();
          root.userData.batch = true; root.position.set(p.x + 3 + i * 1.5, 0, p.z + 40); sub.add(new T.Mesh(geo, mat)); root.add(sub); engine.add(root); roots.push(root); subs.push(sub);
        }
        for (let i = 0; i < 6; i++) { engine.dev.step(0.1); await tick(); }
        const before = B.of(roots[0]).length > 0;
        const w0 = console.warn; console.warn = () => {};
        subs[0].visible = false;
        for (let i = 0; i < 10; i++) { engine.dev.step(0.1); await tick(); }
        subs[0].children[0].renderOrder = 5;   // not batchable (a batch draws at one order); only _eligible notices, the group key and the live checks do not
        subs[0].visible = true;
        for (let i = 0; i < 40; i++) { engine.dev.step(0.1); await tick(); }
        console.warn = w0;
        const after = B.of(roots[0]).length > 0;
        engine.remove(...roots);
        return { before, after };
      });
      check('batched before; after hide, a render order and show it is not in a batch', r.before && !r.after, JSON.stringify(r));
    },
  },
].map(s => ({ ...s, async run(ctx) { await ctx.ev(src => { window.__bt = new Function('return ' + src)(); }, setup.toString()); return s.run.call(this, ctx); } }));
