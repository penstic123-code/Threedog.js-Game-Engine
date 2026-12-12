// Terrain and vegetation data / drawing split, can't-bypass checks: both drawings are replaceable without touching play; a density change keeps collision; hlod never
// draws a building the game hid. Run on both renderers (WebGL and renderer: 'webgpu'): the split must not depend on which one draws.
// The failed-chunk report has its own spec (terrain-chunk-failed.mjs) because it must not wait for start().
const PAGE = '/tests/terrain-edit/index.html';

// in the page: build the engines on the given renderer and return the numbers the checks read
async function parts(renderer) {
  // every await has a time limit, so a hang names its stage instead of timing out the whole page
  const out = {}, within = (p, stage) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('stuck at ' + stage)), 20000))]);
  try { await partsIn(renderer, out, within); } catch (err) { out.error = String(err?.message ?? err); }
  return out;
  async function partsIn(renderer, out, within) {
    const { createEngine, terrain, vegetation, hlod, THREE, loadTsl } = threedogTerrain;
    if (renderer === 'webgpu') await loadTsl();
    // a fresh canvas per engine: dispose() releases the context of the one it drew on
    const opts = () => renderer === 'webgpu' ? { canvas: Object.assign(document.createElement('canvas'), { width: 64, height: 64 }), renderer: 'webgpu', pixelRatio: 1, adaptiveResolution: false }
      : { canvas: document.createElement('canvas'), headless: true };
    const mk = key => createEngine({ ...opts(), ui: { loading: false }, urlState: false, saveKey: key, threads: false });
    const height = (x, z) => Math.sin(x * 0.1) * 2 + z * 0.05;
    // 1. replace the picture: a game module that provides 'terrain-draw' and draws chunk data its own way
    const E = mk('terrain-split');
    E.use(terrain({ height, viewDistance: 100 }), vegetation());
    E.vegetation.define('tree', { geometry: new THREE.BoxGeometry(1, 3, 1), rule: { perChunk: 30, collider: 0.4 } });
    const drawn = new Map(), mat = new THREE.MeshBasicMaterial({ color: 0xff00ff });
    E.use({ name: 'myGround', type: 'picture', provides: ['terrain-draw'], install(e, ctx) {
      ctx.track(e.terrain.watch({
        add(c) { const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(c.data.pos, 3)); const m = new THREE.Mesh(g, mat); e.scene.add(m); drawn.set(c, m); },
        remove(c) { const m = drawn.get(c); if (m) { e.scene.remove(m); m.geometry.dispose(); drawn.delete(c); } },
      }));
    }, describe() { return {}; } }, { replaces: 'terrain-draw' });
    // and the plants: a game module that provides 'vegetation-draw' and only counts what it is told to draw
    const planted = new Map(), felled = []; let placements = 0;
    E.use({ name: 'myPlants', type: 'picture', provides: ['vegetation-draw'], install(e, ctx) {
      ctx.track(e.vegetation.watch({
        change(c, name) { placements++; planted.set(c.key + ':' + name, c.plants[name]?.n ?? 0); if (c.hidden?.[name]) felled.push(c.key); },
        drop(c) { for (const k of [...planted.keys()]) if (k.startsWith(c.key + ':')) planted.delete(k); },
      }));
    }, describe() { return {}; } }, { replaces: 'vegetation-draw' });
    await within(E.start(), 'start E');
    E.dev.halt?.();
    for (let i = 0; i < 80 && !E.ground.chunkCollision(0, 0); i++) E.dev.step(1 / 60, { describe: false });
    out.lookGone = !E.has('terrainDraw');
    out.drawn = drawn.size > 0 && [...drawn.values()].every(m => m.material === mat);
    const col = E.ground.chunkCollision(0, 0);
    out.colliders = !!col && col.positions.length > 0;
    out.surface = Math.abs(E.ground.height(3, 4) - height(3, 4)) < 0.3;
    let trees = 0; E.ground.forEachCollider(16, 16, 40, () => trees++);
    out.trees = trees;
    // plants with the picture replaced: the game's picture was told every placement, the engine drew none, felling still hides and frees a trunk
    let engineMeshes = 0; E.scene.traverse(o => { if (o.isInstancedMesh) engineMeshes++; });
    const hit = E.vegetation.instanceAt({ x: 16, z: 16 }, { radius: 40 });
    if (hit) E.vegetation.cut(hit.species, hit.cx, hit.cz, hit.id);
    let treesFelled = 0; E.ground.forEachCollider(16, 16, 40, () => treesFelled++);
    out.plants = { gone: !E.has('vegetationDraw'), told: [...planted.values()].reduce((a, b) => a + b, 0), engineMeshes, felled: felled.length > 0, trunk: treesFelled === trees - 1 };
    if (hit) E.vegetation.regrow(hit.species, hit.cx, hit.cz, hit.id);
    // 2. density change: the ground keeps its collision token (no rebuild), and so do the trunks: blocking plants are placed in full at every quality,
    // the circles come back the same, and the trunk token only changes when they do (83204dc9d), so the walked path never depends on a picture setting
    const tok = col?.token, treeTok = E.ground.chunkCollision(0, 0)?.treeToken, placed0 = placements;   // read again: felling and restoring above made a new one
    E.terrain.density = 0.5;
    // the new placement comes back from the chunk lane between tasks, so yield between steps
    for (let i = 0; i < 100 && placements === placed0; i++) { E.dev.step(1 / 60, { describe: false }); await new Promise(res => setTimeout(res, 0)); }
    const col2 = E.ground.chunkCollision(0, 0);
    let trees2 = 0; E.ground.forEachCollider(16, 16, 40, () => trees2++);
    out.trees2 = trees2;
    out.densityKeeps = !!col2 && col2.token === tok && col2.treeToken === treeTok && placements > placed0 && trees2 === trees;
    E.dispose();
    // 3. hlod: a building the game hides (its parent group) is not drawn far away by the merged proxy
    const H = mk('terrain-split-h');
    H.use(hlod({ level: false }));
    await within(H.start(), 'start H');
    H.dev.halt?.();
    const house = new THREE.Group(), wall = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial());
    house.add(wall); house.position.set(400, 0, 0); H.scene.add(house);
    const h = H.gfx.hlod.add(house, { near: 50 });
    // hlod merges in engine.jobs, which run on frames: a headless or paused engine gets them from step()
    for (let i = 0; i < 200 && !h.ready; i++) { H.dev.step(1 / 60, { describe: false }); await new Promise(res => setTimeout(res, 0)); }
    await within(h.whenReady, 'hlod whenReady');
    H.gfx.hlod.update();
    const farBefore = h.cells[0].far;
    house.visible = false; H.gfx.hlod.update();
    out.hlod = farBefore && !h.cells[0].far && h.cells[0].proxy.every(p => !p.visible);
    house.visible = true; H.gfx.hlod.update();
    out.hlodBack = h.cells[0].far;
    // a building the game removed is not drawn far away either; a mirrored mesh would turn inside out in a proxy, so it keeps its own draw
    house.removeFromParent(); H.gfx.hlod.update();
    out.hlodRemoved = !h.cells[0].far && h.cells[0].proxy.every(p => !p.visible);
    const mirrored = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), new THREE.MeshBasicMaterial());
    mirrored.scale.x = -1; mirrored.position.set(500, 0, 0); H.scene.add(mirrored);
    out.hlodMirror = H.gfx.hlod.add(mirrored, { near: 50 }).cells.length === 0;
    H.dispose();
  }
}

function checks(check, r, tag) {
  const s = JSON.stringify(r);
  check(`${tag} 换掉外观：内置外观模块走了，游戏的外观画出了块（用自己的材质）`, r.lookGone && r.drawn, s);
  check(`${tag} 换掉外观：碰撞、高度、树的碰撞圈照旧`, r.colliders && r.surface && r.trees > 0, s);
  check(`${tag} 换掉植被外观：游戏的外观收到每块的摆放、引擎不画；砍树照样藏起来并去掉树干碰撞`, r.plants?.gone && r.plants.told > 0 && r.plants.engineMeshes === 0 && r.plants.felled && r.plants.trunk, s);
  check(`${tag} 改密度：地面碰撞不重建，挡路的树重新摆放（圆相同，树干令牌不变）、棵数不变`, r.densityKeeps, s);
  check(`${tag} hlod：游戏藏起来的楼不会被远处代理画出来，显示回来后恢复合批`, r.hlod && r.hlodBack && r.hlodRemoved && r.hlodMirror, s);
}

export const specs = [
  {
    name: '[guard] terrain chunks: a species defined while chunks are on their way reaches them, and readyAt waits for it; dispose releases the chunks and their tickets',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, terrain, vegetation, THREE } = threedogTerrain;
        const F = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-inflight', threads: false });
        const step = () => F.dev.step(1 / 60, { describe: false, render: false }), geometry = new THREE.BoxGeometry(1, 1, 1);
        F.use(terrain({ height: () => 0, viewDistance: 100 }), vegetation());
        F.vegetation.define('first', { geometry, rule: { perChunk: 30 } });
        // what a named model's define() does once its model is in: a density image of its own arrives during init, and start waits for it too
        const white = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }), pen = white.getContext('2d'); pen.fillStyle = '#fff'; pen.fillRect(0, 0, 1, 1);
        F.vegetation._pending.push(Promise.resolve().then(() => F.vegetation.define('mapped', { geometry, rule: { perChunk: 1 }, densityMap: { url: white.toDataURL(), size: [10, 10] } })));
        await F.start();
        const mapped = F.vegetation.get('mapped').density.at(0, 0) > 0;
        F.view.focus.set(4000, 0, 4000); step();   // new chunks: their jobs are sent, and the replies come after this tick
        const T = F.terrain, inFlight = [...T.chunks.values()].filter(c => c.state === 'pending');
        F.vegetation.define('late', { geometry, rule: { perChunk: 30 } });
        for (let i = 0; i < 400 && !(T.readyAt(F.view.focus, { rings: 2 }) && !T.inFlight && !T.ready.length); i++) { step(); await new Promise(res => setTimeout(res, 0)); }
        const out = { inFlight: inFlight.length, missing: inFlight.filter(c => !c.plants.late?.n).length, counted: inFlight.filter(c => c.regrow).length };
        out.map = mapped;
        const held = T.chunks.size;
        F.view.focus.set(8000, 0, 8000); step();   // chunks wanted, collision booked, nothing generated yet
        for (const n of ['vegetationDraw', 'vegetation', 'terrainDraw', 'terrain']) F._unuse(n);
        out.released = [held > 0, T.chunks.size];
        out.live = F._commits.queue.filter(t => !t.canceled).length;
        F.dispose();
        return out;
      });
      const s = JSON.stringify(r);
      check('some chunks were on their way when the species was defined', r.inFlight > 0, s);
      check('each of them got its plants, and none stays counted as waiting', r.missing === 0 && r.counted === 0, s);
      check('a density image added while init waits is in when start ends', r.map, s);
      check('unloading the terrain releases its chunks and withdraws their collision tickets', r.released[0] && r.released[1] === 0 && r.live === 0, s);
    },
  },
  {
    name: '[守] 地形拆分：换掉地形和植被外观后碰撞、高度、砍树照旧；改密度地面碰撞不丢；hlod 不画游戏藏起来的楼',
    url: PAGE,
    async run({ check, ev }) {
      checks(check, await ev(parts, 'webgl'), 'WebGL');
    },
  },
  {
    name: '[守] 地形拆分（WebGPU 路线）：换掉地形和植被外观后碰撞照旧；改密度地面碰撞不丢；hlod 不画游戏藏起来的楼',
    url: PAGE,
    async run({ check, ev }) {
      checks(check, await ev(parts, 'webgpu'), 'WebGPU');
    },
  },
];
