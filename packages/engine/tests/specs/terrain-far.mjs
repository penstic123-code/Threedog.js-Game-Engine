// 地形远环降精度：块离渲染相机越远（viewDistance，引擎统一的距离 LOD 量法），网格越粗（距离每翻一倍分辨率减半），接缝靠裙边盖住；
// 物理读的块和附近有编辑的块永远全精度，碰撞只看全精度网格（玩法不随画面远近变）。
// 判据写死：平地上相机在 (0, 3, 32)，块 (cx, 0) 中心离相机 hypot((cx + 0.5) * 64, 0) 米左右，全精度到 64 格 × 4 米 = 256 米（'low' 档 128 米），
// 所以 cx = 3 / 4 / 8 / 16 该是 lod 0 / 1 / 2 / 3（'low'：1 / 2 / 3 / 4）。
// 页面里自己驱动帧：无头引擎没有自己的循环，每帧调一次 _frameHooks，帧与帧之间让出事件循环让 worker 的结果到达。
const load = `async (E, ms) => {
  const T = E.terrain, t0 = performance.now();
  const done = () => T._want.length === 0 && T.inFlight === 0 && T.ready.length === 0 && [...T.chunks.values()].every(c => c.state === 'ready' && c.remesh == null);
  for (let i = 0; i < 3; i++) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }   // a source added just now is planned in the next frame
  while (!done() && performance.now() - t0 < ms) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }
  return done();
}`;

// 接缝判据（纯数据，不要引擎）：两块各自的表面边界折线、裙边底折线；在两边所有顶点处，高的一边的裙边底不能高于低的一边的表面。
// 岛形块的海岸段（只有一边有地）不在这里比，另有"挂到岛底"的判据。
const seam = `(A, B, ea, eb, CH) => {
  const eps = 1e-3;
  const border = (t, k) => {   // k: x0 x1 z0 z1 -> { top: [[s, y]], bottom: [[s, y]] }
    const P = t.pos, top = t.top ?? t.skirt, axis = k[0] === 'x' ? 0 : 2, at = k[1] === '1' ? CH : 0, along = axis ? 0 : 2, T = new Map(), Bm = new Map();
    for (let v = 0; v < top; v++) if (Math.abs(P[v * 3 + axis] - at) < eps) T.set(P[v * 3 + along], P[v * 3 + 1]);
    for (let v = t.skirt; v < P.length / 3; v++) if (Math.abs(P[v * 3 + axis] - at) < eps) {
      const s = P[v * 3 + along], y = P[v * 3 + 1];
      if (T.has(s) && T.get(s) > y) Bm.set(s, Math.min(Bm.get(s) ?? Infinity, y));
    }
    const sort = m => [...m].sort((a, b) => a[0] - b[0]);
    return { top: sort(T), bottom: sort(Bm) };
  };
  const at = (pts, s) => { if (!pts.length || s < pts[0][0] - eps || s > pts[pts.length - 1][0] + eps) return null; for (let i = 1; i < pts.length; i++) if (s <= pts[i][0] + 1e-6) { const [s0, y0] = pts[i - 1], [s1, y1] = pts[i]; return y0 + (y1 - y0) * (s - s0) / (s1 - s0); } return pts[pts.length - 1][1]; };
  const a = border(A, ea), b = border(B, eb);
  let n = 0, bad = 0, worst = 0;
  for (const s of new Set([...a.top.map(q => q[0]), ...b.top.map(q => q[0])])) {
    const ya = at(a.top, s), yb = at(b.top, s);
    if (ya == null || yb == null || Math.abs(ya - yb) < eps) continue;   // coast (one side has no ground here), or no step
    n++;
    const high = ya > yb ? a : b, bot = at(high.bottom, s), miss = bot == null ? Math.abs(ya - yb) : bot - Math.min(ya, yb);
    worst = Math.max(worst, miss); if (miss > eps) bad++;
  }
  return { n, bad, worst };
}`;

export const specs = [
  {
    name: 'T9 地形远环：视距 3 km 三角形 < 50 万，精度不同的相邻块之间裙边盖住高差',
    url: '/tests/terrain-edit/index.html',
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const load = ${load}, seam = ${seam};
        const { createEngine, terrain } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-far' });
        const height = (x, z) => Math.sin(x * 0.013) * 30 + Math.cos(z * 0.021) * 18 + Math.sin((x + z) * 0.07) * 4;
        E.use(terrain({ height, viewDistance: 3000 }));
        await E.start();
        const out = { loaded: await load(E, 240000), chunks: E.terrain.chunks.size };
        // 画出来的三角形：引擎自己的地形绘制里每块网格（非索引，3 个顶点一个三角形）
        let tris = 0; for (const rec of E.gfx.terrain.meshes.values()) tris += rec.mesh.geometry.attributes.position.count / 3;
        out.tris = tris;
        const CH = E.terrain.chunkSize;
        let pairs = 0, n = 0, bad = 0, worst = 0;
        for (const c of E.terrain.chunks.values()) for (const [dx, dz, ea, eb] of [[1, 0, 'x1', 'x0'], [0, 1, 'z1', 'z0']]) {
          const d = E.terrain.chunks.get((c.cx + dx) + ',' + (c.cz + dz));
          if (!d || d.lod === c.lod) continue;
          pairs++;
          const s = seam(c.data, d.data, ea, eb, CH); n += s.n; bad += s.bad; worst = Math.max(worst, s.worst);
        }
        Object.assign(out, { pairs, n, bad, worst, lods: [...new Set([...E.terrain.chunks.values()].map(c => c.lod))].sort() });
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  terrain far rings:', s);
      check('3 km 视距的块都生成完', r.loaded, s);
      // 实测约 17.4 万（7393 块；全精度每块 16 × 16 × 2，约 380 万）
      check('视距 3 km 画出的三角形 < 50 万', r.tris < 500000, s);
      check('有精度不同的相邻块（远处确实降了精度），一直降到 lod 4', r.pairs > 0 && r.lods.includes(4), s);
      check('精度不同的接缝处，高的一边裙边盖住高差（没有缝）', r.n > 0 && r.bad === 0, s);
    },
  },
  {
    name: 'T9 地形远环：接缝在陡坡、岛形块、texture 模式下都盖住；岛形块海岸段裙边挂到岛底',
    url: '/tests/terrain-edit/index.html',
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const seam = ${seam};
        const { createTerrain } = threedogTerrain;
        const out = {};
        // 两块相邻的 (lod, skirtLod)：细挨粗、粗挨更粗，以及编辑过的全精度孤块（skirtLod = 远处该有的 lod）挨粗块
        const flat = createTerrain({ chunkSize: 16, resolution: 16, height: () => 0 });
        const edge = () => flat.buildChunk(0, 0, null, 0, 1).pos;
        const before = edge();
        flat.useEdits(new Map([[flat.key(0, -5), -20]]), new Map());
        const after = edge();
        out.corner = flat.gridH(0, -5) === -20 && before.length === after.length && before.every((v, i) => v === after[i]);
        const combos = [[[0, 0], [1, 1]], [[1, 1], [2, 2]], [[0, 2], [2, 2]], [[0, 1], [2, 2]], [[2, 2], [3, 3]], [[3, 3], [4, 4]]];
        const cases = {
          steep: { height: (x, z) => Math.sin(x * 0.1) * 60 + Math.cos(z * 0.08) * 40 },   // 坡度到 6:1（固定两格深的裙边只够 2:1）
          texture: { height: (x, z) => Math.sin(x * 0.03) * 25 + Math.cos(z * 0.05) * 15, shading: 'texture' },
          island: { height: (x, z) => 10 + Math.sin(x * 0.05) * 8, shape: { mask: (x, z) => 150 - Math.hypot(x - 20, z - 10), side: { depth: 12 } } },
        };
        for (const [name, cfg] of Object.entries(cases)) {
          const T = createTerrain(cfg), CH = T.CHUNK;
          let n = 0, bad = 0, worst = 0;
          for (const [[la, sa], [lb, sb]] of combos) for (const [cx, cz] of [[0, 0], [1, 1], [-2, 1], [2, -1], [1, 0]]) for (const [dx, dz, ea, eb] of [[1, 0, 'x1', 'x0'], [0, 1, 'z1', 'z0']]) {
            for (const flip of [false, true]) {
              const A = T.buildChunk(cx, cz, null, flip ? lb : la, flip ? sb : sa), B = T.buildChunk(cx + dx, cz + dz, null, flip ? la : lb, flip ? sa : sb);
              const s = seam(A, B, ea, eb, CH); n += s.n; bad += s.bad; worst = Math.max(worst, s.worst);
            }
          }
          out[name] = { n, bad, worst: +worst.toFixed(3) };
        }
        // 岛形块：海岸段（边界点附近有虚空）的裙边底不高于该点地面减侧壁深度 12 m（挂到岛底，粗细两种海岸线之间的口子也遮住）
        const I = createTerrain(cases.island), CH = I.CHUNK;
        let coast = 0, short = 0;
        for (const [cx, cz] of [[2, 0], [-3, 0], [0, 2], [0, -3], [2, 2], [-3, -3]]) for (const lod of [0, 1, 2]) {
          const t = I.buildChunk(cx, cz, null, lod, lod), P = t.pos, ox = cx * CH, oz = cz * CH, half = (I.CELL * 2 ** lod + I.CELL * 2 ** (lod + 1)) / 2;
          for (let v = t.skirt; v < P.length / 3; v += 6) {   // each skirt edge is a, a', b' / a, b', b: its first vertex is on top, the next its bottom
            const x = P[v * 3], z = P[v * 3 + 2], y = P[v * 3 + 1], low = P[(v + 1) * 3 + 1];
            if (!(y > low)) continue;
            if (![[1, 1], [-1, 1], [1, -1], [-1, -1]].some(([a, b]) => !I.has(ox + x + a * half, oz + z + b * half))) continue;
            coast++; if (low > y - 12 + 1e-3) short++;
          }
        }
        out.coast = coast; out.short = short;
        // texture 模式：裙边抄表面的 uv（颜色图按 uv 取，裙边接着表面的颜色），顶点色白
        const X = createTerrain(cases.texture), tx = X.buildChunk(1, 1, null, 2, 2);
        let uvSame = true, white = true;
        for (let v = tx.skirt; v < tx.pos.length / 3; v++) { if (tx.col[v * 3] !== 1) white = false; if (!(tx.uv[v * 2] >= 1 && tx.uv[v * 2] <= 2)) uvSame = false; }
        out.tex = { uvSame, white, skirts: tx.pos.length / 3 - tx.skirt };
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  terrain far seams:', s);
      check('a pit beyond the shared corner leaves the skirt unchanged', r.corner, s);
      for (const k of ['steep', 'texture', 'island']) check(`${k}：精度不同的接缝都被裙边盖住`, r[k].n > 0 && r[k].bad === 0, s);
      check('岛形块海岸段的裙边挂到岛底', r.coast > 0 && r.short === 0, s);
      check('texture 模式的裙边抄表面 uv、顶点色白', r.tex.skirts > 0 && r.tex.uvSame && r.tex.white, s);
    },
  },
  {
    name: 'T9 地形远环：精度按相机距离（写死的期望）、10% 滞回、望远变细、分屏取最近、low 档、物理环与编辑块全精度、竞态',
    url: '/tests/terrain-edit/index.html',
    expectErrors: /test remesh failure/,   // 竞态 3 故意让一次 remesh 失败：报一次（软错误）
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const load = ${load};
        const { createEngine, terrain, createTerrain, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-far-lod' });
        E.use(terrain({ height: () => 0, viewDistance: 1200 }));
        E.ops.define('test.dig', { args: { x: 'number', z: 'number' }, run: (e, a) => e.terrain.edit({ x: a.x, z: a.z }, { radius: 2, lower: 1 }) });
        await E.start();
        const T = E.terrain, cam = E.camera, ch = (cx, cz = 0) => T.chunks.get(cx + ',' + cz);
        const put = (x, fov = 50) => { cam.position.set(x, 3, 32); cam.fov = fov; cam.updateProjectionMatrix(); cam.updateMatrixWorld(); };
        const lods = () => [3, 4, 8, 16].map(cx => ch(cx)?.lod);
        const frame = () => T.update(E.stream.sources(), cam, [cam]);
        put(0);
        const out = { loaded: await load(E, 240000) };
        out.base = lods();
        // 滞回：块 4 在 lod 1；相机走到 x = 40（离块 4 中心 250 m，在 256 m 线内但没进 230 m）还是 1，走到 x = 70（220 m）才变 0
        put(40); await load(E, 60000); out.hold = ch(4).lod;
        put(70); await load(E, 60000); out.back = ch(4).lod;
        // 望远（10°）：远块看着近，变细
        put(0, 10); await load(E, 60000); out.zoom = lods();
        put(0); await load(E, 60000);
        // 分屏：另一台渲染相机站在块 16 上，块 16 按最近的相机全精度
        const other = new THREE.PerspectiveCamera(50, 1, 0.1, 5000); other.position.set(16.5 * 64, 3, 32); other.updateMatrixWorld();
        T.update(E.stream.sources(), cam, [cam, other]); out.split = ch(16).remesh?.lod;
        frame(); await load(E, 60000);
        // 物理环：rigid 的 terrainRing 内（物理源在块 8 上）的块全精度、碰撞与全精度生成器相同；环外的粗块不给碰撞（等它变全精度）
        const rigid = Object.getOwnPropertyDescriptor(E, 'rigid');
        Object.defineProperty(E, 'rigid', { value: { terrainRing: 1 }, configurable: true, writable: true });
        const src = E.stream.addSource([8.5 * 64, 0, 32], { physics: true });
        await load(E, 60000);
        for (const c of [ch(8), ch(9), ch(10)]) c.solid = true;   // 碰撞生效的拍数是另一件事：这里只比数据
        const col9 = T.chunkCollision(9, 0), full9 = createTerrain({ height: () => 0 }).buildChunk(9, 0);
        out.phys = { l8: ch(8).lod, l9: ch(9).lod, l10: ch(10).lod, l11: ch(11).lod, col11: T.chunkCollision(11, 0), col9: !!col9 && col9.positions.length === full9.solid * 3 && col9.positions.every((v, i) => v === full9.pos[i]) };
        src.remove(); if (rigid) Object.defineProperty(E, 'rigid', rigid); else delete E.rigid;
        await load(E, 60000);
        // 编辑过的孤块：远处（块 12，该是 lod 2）挖一个坑，它变全精度，裙边按 lod 2 挂；两旁仍是 lod 2，标记只在块 12
        E.ops.run('test.dig', { x: 12.5 * 64, z: 32 }); await load(E, 60000);
        out.edited = { lod: ch(12).lod, skirt: ch(12).skirt, flag: ch(12).edited, l11: ch(11).lod, l13: ch(13).lod, other: ch(14).edited };
        // 竞态 1：remesh 途中编辑。相机挪到块 13 上（块 13 要变全精度），请求发出后在块 13 挖坑：remesh 的旧结果丢掉，坑还在
        put(13.5 * 64);
        for (let i = 0; i < 300 && !ch(13).remesh?.sent; i++) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }   // the new source's chunks go first
        out.race1Sent = !!ch(13).remesh?.sent;
        E.ops.run('test.dig', { x: 13.5 * 64, z: 32 }); await load(E, 60000);
        out.race1 = { lod: ch(13).lod, pit: Math.min(...ch(13).data.pos.filter((v, i) => i % 3 === 1).slice(0, ch(13).data.solid)) };
        put(0); await load(E, 60000);
        // 竞态 2：连续两次请求。块 16 在 lod 3；先要 lod 0（相机站上去），马上又改成 lod 1（相机在 x = 700）：只有 lod 1 的结果被采用
        const told = []; const w = T.watch({ change(c) { if (c === ch(16)) told.push(c.lod); } });
        put(16.5 * 64); frame();
        const first = ch(16).remesh?.lod;
        put(700); frame(); await load(E, 60000);
        out.race2 = { first, final: ch(16).lod, told: [...told] };
        // 又要回现在的精度：请求直接取消（remesh 置空），在路上的结果不采用
        told.length = 0;
        put(0); frame(); put(700); frame();
        out.cancel = { remesh: ch(16).remesh };
        await load(E, 60000); out.cancel.told = [...told]; out.cancel.lod = ch(16).lod;
        w.remove();
        // 竞态 3：remesh 失败。旧网格留着，同一精度不再每帧重试
        put(0); frame();
        const c16 = ch(16), job = c16.remesh, before = c16.data;
        T._failed({ cx: 16, cz: 0, gen: T.gen, cid: c16.id, remesh: job.id, lod: job.lod, skirt: job.skirt }, new Error('test remesh failure'));
        for (let i = 0; i < 5; i++) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }
        out.fail = { kept: c16.data === before, lod: c16.lod, asked: c16.remesh };
        // 'low' 档：全精度只到 32 格（128 m），同一套减半提前开始
        put(0); E.mod('gfx.terrain', { owner: 'test', layer: 'settings', set: 'low' }); await load(E, 240000);
        out.low = lods();
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  terrain far lod:', s);
      check('块都生成完', r.loaded, s);
      check('精度按相机距离：块 3 / 4 / 8 / 16 是 lod 0 / 1 / 2 / 3', JSON.stringify(r.base) === '[0,1,2,3]', s);
      check('10% 滞回：250 m 还是 lod 1，220 m 才回到 0', r.hold === 1 && r.back === 0, s);
      check('望远（10°）时远块变细：四块都是 lod 0', JSON.stringify(r.zoom) === '[0,0,0,0]', s);
      check('分屏：按最近的渲染相机取精度', r.split === 0, s);
      // 物理环再多一圈（块 10）也全精度，让碰撞要读之前网格已经到位；再外的块 11 仍是粗的、不给碰撞
      check('物理环（再多一圈）内全精度、碰撞与全精度生成器相同；环外粗块不给碰撞', r.phys.l8 === 0 && r.phys.l9 === 0 && r.phys.l10 === 0 && r.phys.l11 === 2 && r.phys.col11 === null && r.phys.col9 === true, s);
      check('远处编辑过的孤块全精度、裙边按远处的 lod；两旁仍粗，标记只在附近块', r.edited.lod === 0 && r.edited.skirt === 2 && r.edited.flag && r.edited.l11 === 2 && r.edited.l13 === 2 && !r.edited.other, s);
      check('remesh 途中编辑：旧结果丢掉，坑还在', r.race1Sent && r.race1.lod === 0 && r.race1.pit <= -0.999, s);
      check('连续两次请求：只采用后一次', r.race2.first === 0 && r.race2.final === 1 && JSON.stringify(r.race2.told) === '[1]', s);
      check('要回现在的精度：请求取消，在路上的结果不采用', r.cancel.remesh === null && r.cancel.told.length === 0 && r.cancel.lod === 1, s);
      check('remesh 失败：旧网格留着，不每帧重试', r.fail.kept && r.fail.lod === 1 && r.fail.asked === null, s);
      check("'low' 档：块 3 / 4 / 8 / 16 是 lod 1 / 2 / 3 / 4", JSON.stringify(r.low) === '[1,2,3,4]', s);
    },
  },
  {
    name: 'T9 地形远环：新块按目标精度一次生成，不先全精度再 remesh（读数：顶点数、job 数、加载耗时）',
    url: '/tests/terrain-edit/index.html',
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const load = ${load};
        const { createEngine, terrain } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-far-first' });
        E.use(terrain({ height: () => 0, viewDistance: 1200 }));
        await E.start();
        const T = E.terrain, cam = E.camera;
        cam.position.set(0, 3, 32); cam.updateMatrixWorld();
        // 数每个发往 worker 的 job（第一次生成和 remesh 分开数）和每个结果的顶点数
        const sent = { first: new Map(), remesh: 0, verts: 0, jobs: 0 };
        const send = T._send.bind(T); T._send = job => { if (job.terrain) { sent.jobs++; if (job.remesh) sent.remesh++; else if (!sent.first.has(job.cx + ',' + job.cz)) sent.first.set(job.cx + ',' + job.cz, job.lod); } return send(job); };
        const arrive = T._arrive.bind(T); T._arrive = r => { if (r.terrain) sent.verts += r.terrain.pos.length / 3; return arrive(r); };
        // 引擎启动时已经把第一圈加载完了：丢掉所有块重来，从这里起的每个 job 都数
        T.rebuild(); sent.first.clear();
        const t0 = performance.now();
        const loaded = await load(E, 240000);
        const ms = Math.round(performance.now() - t0);
        const wrong = [...T.chunks.values()].filter(c => sent.first.get(c.key) !== c.lod).map(c => c.key + ':' + sent.first.get(c.key) + '>' + c.lod);
        const out = { loaded, chunks: T.chunks.size, jobs: sent.jobs, remesh: sent.remesh, verts: sent.verts, ms, wrong: wrong.slice(0, 6), nWrong: wrong.length, farFirst: [8, 16].map(cx => sent.first.get(cx + ',0')) };
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  terrain first build:', s);
      check('块都生成完', r.loaded, s);
      check('加载期间没有发过 remesh job', r.remesh === 0, s);
      check('每块第一次生成的精度就是最终精度（远块 8 / 16 第一次就是 lod 2 / 3）', r.nWrong === 0 && r.farFirst[0] === 2 && r.farFirst[1] === 3, s);
    },
  },
  {
    name: 'T9 地形物理环：worker 再慢，物理源跨块后环内的块碰撞也立刻就位（与全精度相同），环外粗块不给',
    url: '/tests/terrain-edit/index.html',
    timeout: 300000,
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const load = ${load};
        const { createEngine, terrain, createTerrain } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-far-slow' });
        const height = (x, z) => Math.sin(x * 0.05) * 4 + Math.cos(z * 0.07) * 3;
        E.use(terrain({ height, viewDistance: 1200 }));
        await E.start();
        const T = E.terrain, cam = E.camera, ch = (cx, cz = 0) => T.chunks.get(cx + ',' + cz);
        cam.position.set(0, 3, 32); cam.updateMatrixWorld();
        await load(E, 240000);
        Object.defineProperty(E, 'rigid', { value: { terrainRing: 1 }, configurable: true, writable: true });
        // 慢到极点的 worker：remesh 的 job 一个都不发出去（等于永远没赶上）
        const send = T._send.bind(T); const held = []; T._send = job => { if (job.remesh) { held.push(job.cx); return; } return send(job); };
        const src = E.stream.addSource([8.5 * 64, 0, 32], { physics: true });
        for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }
        for (const c of [ch(7), ch(8), ch(9), ch(10), ch(11)]) c.solid = true;
        const full = createTerrain({ height }), same = (cx) => { const col = T.chunkCollision(cx, 0), f = full.buildChunk(cx, 0); return !!col && col.positions.length === f.solid * 3 && col.positions.every((v, i) => v === f.pos[i]); };
        const out = { held: held.length, coarseBefore: [ch(7).lod, ch(9).lod, ch(10).lod], ring: [7, 8, 9].map(same), outside: T.chunkCollision(11, 0), lodAfter: [ch(7).lod, ch(9).lod], coarse11: ch(11).lod };
        // 另一个物理源去块 13：新环里的块（12 / 13 / 14）同样立刻有碰撞，再外的 16 没有
        E.stream.addSource([13.5 * 64, 0, 32], { physics: true });
        for (let i = 0; i < 20; i++) { await new Promise(r => setTimeout(r, 0)); E._frameHooks(1 / 60); }
        for (const c of [ch(12), ch(13), ch(14), ch(15), ch(16)]) c.solid = true;
        out.moved = [12, 13, 14].map(same); out.movedOutside = T.chunkCollision(16, 0);
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  terrain slow worker:', s);
      check('remesh 的 job 被拦住了（测试确实造出了 worker 没赶上）', r.held > 0, s);
      check('环内的块（7 / 8 / 9）碰撞在 worker 没动时也有，且与全精度生成器逐位相同', r.ring.every(Boolean), s);
      check('环外的块 11 仍是粗的、不给碰撞', r.coarse11 > 0 && r.outside === null, s);
      check('另一个物理源去块 13：新环里的块 12 / 13 / 14 同样有碰撞，环外的 16 没有', r.moved.every(Boolean) && r.movedOutside === null, s);
    },
  },
];
