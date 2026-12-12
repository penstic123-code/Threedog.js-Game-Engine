// 流式只有一份帧预算（engine.jobs）：地形取 worker 结果、自带地面的植被摆放、stream 构建、async 构建挂场景都是 jobs 里的步，
// 预算按实测帧间隔的一个比例算（144 Hz 的帧比 55 fps 的短，预算跟着短）；卸载每帧保底跑一份，构建一直在排队时也轮得到。
// 实时帧由测试自己驱动：无头引擎没有自己的循环，每帧按 1/144 s 的间隔调一次 _frameHooks（非确定模式，jobs 按时间预算跑），
// 帧与帧之间让出事件循环，worker 的结果和 promise 回调在帧外到达。
const HZ = 144, FRAME = 1000 / HZ;

// 在页面里：按 144 Hz 跑 n 帧，move(i) 每帧开头移动焦点。判据是结构性的，不靠绝对毫秒（机器忙时会抖）：
//   overMs：jobs 的步开始时距 run 开始超出 frameMs 的最大毫秒数（预算用完还开新步 = 超预算；最后一步本身可以越过，那是一步切不开），
//     判据 ≤ 0.2 ms；这是墙钟时间，机器忙时会变大，所以这两项 serial（R56 按 Ms 结尾的名字认出它是计时判据）。late 是超出 0.2 ms 的次数，只打印；
//   outsideMs：在 jobs 之外做的取结果 / 摆放（地形 _applyTerrain、_mountPlants，植被 _build）的毫秒数，应为 0；
//   outside：帧外挂场景的次数，应为 0。p99 等绝对数只打印。
// 不算各加载器每帧的记账（跟随源排队、剔除和 LOD）：那是每帧固定的开销，不是预算能切的活。
const drive = `async (E, n, move) => {
  const FRAME = ${FRAME};
  let acc = 0, inFrame = false, outside = 0, inJobs = false, outsideMs = 0, late = 0, runT0 = 0, runBudget = 0, overMs = 0;
  const run = E.jobs.run; E.jobs.run = function (o) { const t = runT0 = performance.now(); runBudget = this.frameMs; inJobs = true; try { return run.call(this, o); } finally { inJobs = false; acc += performance.now() - t; } };
  const wrap = (obj, key) => { const f = obj?.[key]; if (f) obj[key] = function (...a) { if (inJobs) return f.apply(this, a); const t = performance.now(); try { return f.apply(this, a); } finally { const d = performance.now() - t; acc += d; outsideMs += d; } }; };
  const T = E.terrain, H = E.vegetation?.host;
  if (T) { wrap(T, '_applyTerrain'); wrap(T, '_mountPlants'); }
  if (H && H !== T) wrap(H, '_build');
  // the dearest single job step (one step cannot be split: the budget may be passed by at most that much)
  let stepMax = 0; const step = E.jobs._step; E.jobs._step = function (j) {
    const t = performance.now();
    // 0.2 ms (the verdict's margin): performance.now() is coarsened to 0.1 ms, and frameMs is read just before run() measures this frame
    if (inFrame) { overMs = Math.max(overMs, t - runT0 - runBudget); if (t - runT0 > runBudget + 0.2) late++; }
    try { return step.call(this, j); } finally { stepMax = Math.max(stepMax, performance.now() - t); }
  };
  // in a frame = inside any _frameHooks call (ours, or one the engine runs itself), so only promise callbacks between frames count as outside
  const fh = E._frameHooks; E._frameHooks = function (...a) { inFrame = true; try { return fh.apply(this, a); } finally { inFrame = false; } };
  const add = E.add; E.add = function (o, opts) { if (!inFrame && opts?.owner === 'stream') outside++; return add.call(this, o, opts); };
  const frames = [];
  let last = performance.now();
  for (let i = 0; i < n; i++) {
    await new Promise(r => setTimeout(r, 0));
    while (performance.now() - last < FRAME) { /* 144 Hz: wait for this frame's slot */ }
    last = performance.now();
    move(i);
    acc = 0;
    E._frameHooks(1 / ${HZ});
    frames.push(acc);
  }
  E.add = add; E._frameHooks = fh;
  const p99 = a => a.slice().sort((x, y) => x - y)[Math.floor(a.length * 0.99)];
  return { overMs, late, outsideMs, worst: Math.max(...frames), p99: p99(frames), stepMax, mean: frames.reduce((a, b) => a + b, 0) / frames.length, outside, budget: E.jobs.frameMs };
}`;
const busy = ms => `(() => { const t = performance.now(); while (performance.now() - t < ${ms}) {} })`;

export const specs = [
  {
    name: 'T21 流式预算：144 Hz 开车穿过新区域，每帧流式工作总量不超过 jobs 的一份预算（地形 + stream 构建 + async 挂场景）',
    url: '/tests/terrain-edit/index.html',
    serial: true,   // overMs 是墙钟时间
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const drive = ${drive}, busy = ${busy(0.5)};
        const { createEngine, terrain, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'stream-budget' });
        E.use(terrain({ height: (x, z) => Math.sin(x * 0.05) * 4 + Math.cos(z * 0.04) * 3, viewDistance: 160 }));
        const geo = new THREE.BoxGeometry(), mat = new THREE.MeshBasicMaterial();
        // 一路上的道具：一半同步构建（每个 0.5 ms），一半 async（结果在帧外的 promise 回调里到）
        for (let i = 0; i < 600; i++) {
          const x = i * 1.5, z = (i % 5) * 8 - 16;
          const make = () => { busy(); const m = new THREE.Mesh(geo, mat); m.position.set(x, 0, z); return m; };
          E.stream.add({ position: [x, 0, z], radius: 2, build: i % 2 ? make : () => new Promise(res => setTimeout(() => res(make()), 1)) });
        }
        await E.start();
        const out = await drive(E, 360, i => E.view.focus.set(i * 2.5, 0, 0));   // 360 m/s 前进 900 m
        out.chunks = E.terrain.chunks.size;
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  stream budget 144 Hz:', s);
      // 预算 = 帧间隔 6.94 ms 的 1/6；一步不能拆，最后一步可能越过预算，留 1 ms 给一步和地形自己的剔除
      check('预算跟着实测帧间隔：144 Hz 下约 1.2 ms（不是按 55 fps 的 3 ms）', r.budget > 0.8 && r.budget < 1.4, s);
      check('预算用完后不再开新步（每帧最后一步开始时距 run 开始 ≤ frameMs，误差 0.2 ms）', r.overMs <= 0.2, s);
      check('jobs 之外没有取结果 / 摆放', r.outsideMs === 0, s);
      check('async 构建的结果不在帧外挂场景（挂场景是 jobs 里的一步）', r.outside === 0, s);
    },
  },
  {
    name: 'T21 流式预算：自带地面的植被摆放走 jobs 预算（144 Hz）',
    url: '/tests/terrain-edit/index.html',
    serial: true,   // overMs 是墙钟时间
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const drive = ${drive};
        const { createEngine, vegetation, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'stream-budget-veg' });
        E.use(vegetation({ chunkSize: 16, viewDistance: 120 }));
        E.vegetation.define('bush', { geometry: new THREE.ConeGeometry(0.5, 1, 5), rule: { perChunk: 400, maxSlope: 1, sink: 0 } });
        await E.start();
        const out = await drive(E, 300, i => E.view.focus.set(i * 2.5, 0, 0));
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      console.log('  vegetation budget 144 Hz:', s);
      check('预算用完后不再开新步（误差 0.2 ms）', r.overMs <= 0.2, s);
      check('jobs 之外没有植被摆放', r.outsideMs === 0, s);
    },
  },
  {
    name: 'T21 流式预算：构建一直在排队时，卸载（release）每帧至少跑一个；stream 走出范围的条目在构建排满时也卸得掉',
    url: '/tests/terrain-edit/index.html',
    async run({ check, ev }) {
      const r = await ev(new Function(`return (async () => {
        const busy = ${busy(4)};
        const { createEngine, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'stream-release' });
        await E.start();
        const frame = () => E._frameHooks(1 / 60);
        // jobs：40 个每步 4 ms 的构建（每帧至少吃满预算），5 个释放
        let released = 0;
        for (let i = 0; i < 40; i++) E.jobs.add(busy);
        for (let i = 0; i < 5; i++) E.jobs.add(() => { released++; }, { release: true });
        const perFrame = [];
        for (let i = 0; i < 5; i++) { const b = released; frame(); perFrame.push(released - b); }
        E.jobs.run({ deterministic: true });
        // stream：原点的条目建好后焦点走远，同时远处 100 个慢构建排进队
        const geo = new THREE.BoxGeometry(), mat = new THREE.MeshBasicMaterial();
        const a = E.stream.add({ position: [0, 0, 0], radius: 2, build: () => new THREE.Group() });   // 没有材质：不用预备，当帧挂上
        E.view.focus.set(0, 0, 0);
        for (let i = 0; i < 20 && !a.built; i++) { E.dev.step(1 / 60, { render: false }); await new Promise(res => setTimeout(res, 0)); }   // 新材质先预备再挂（帧外 promise）
        const builtA = a.built;
        for (let i = 0; i < 100; i++) E.stream.add({ position: [3000 + i, 0, 0], radius: 2, build: () => { busy(); return new THREE.Group(); } });
        E.view.focus.set(3000, 0, 0);
        for (let i = 0; i < 3; i++) frame();
        const out = { perFrame, builtA, unloadedA: !a.built, queued: E.stream.stats.queued };
        E.dispose();
        return out;
      })()`));
      const s = JSON.stringify(r);
      check('构建排满预算时每帧仍有一个 release 任务跑完', r.perFrame.every(n => n >= 1), s);
      check('stream 条目走出范围后三帧内卸掉，远处构建还在排队', r.builtA && r.unloadedA && r.queued > 50, s);
    },
  },
  {
    name: 'T21 流式预算：async 结果到了、挂场景的 jobs 步还没跑时 engine.dispose，游戏自己的 dispose 被调一次',
    url: '/tests/terrain-edit/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'stream-late' });
        await E.start();
        let disposed = 0, resolved = false;
        E.stream.add({ position: [0, 0, 0], radius: 2, build: () => Promise.resolve(new THREE.Group()).then(g => { resolved = true; return g; }), dispose: () => { disposed++; } });
        E.view.focus.set(0, 0, 0);
        E.dev.step(1 / 60, { render: false });            // the build job runs, its promise settles after this step
        await new Promise(res => setTimeout(res, 0));    // the result arrived: its attach step waits in engine.jobs
        const queued = E.jobs.pending;
        E.dispose();
        await new Promise(res => setTimeout(res, 0));
        return { resolved, queued, disposed };
      });
      const s = JSON.stringify(r);
      check('结果已到、挂场景的步在排队', r.resolved && r.queued >= 1, s);
      check('dispose 后游戏的 dispose 调了一次', r.disposed === 1, s);
    },
  },
  {
    name: 'T21 流式预算：传送到新地方，身边的 stream 道具先于远处的植被块（同一把远近尺子排在 jobs 里）',
    url: '/tests/terrain-edit/index.html',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, vegetation, THREE } = threedogTerrain;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'stream-order' });
        E.use(vegetation({ chunkSize: 16, viewDistance: 120 }));
        E.vegetation.define('bush', { geometry: new THREE.ConeGeometry(0.5, 1, 5), rule: { perChunk: 50, maxSlope: 1, sink: 0 } });
        await E.start();
        const H = E.vegetation.host, log = [];
        const build = H._build; H._build = function (c) { log.push(this._ring(c)); return build.call(this, c); };
        E.stream.add({ position: [2000, 0, 6], radius: 2, build: () => { log.push('house'); return new THREE.Group(); } });
        E.view.focus.set(2000, 0, 0);
        E.jobs.budgetShare = 0.0001;   // one step a frame: the order is what is measured
        for (let i = 0; i < 40 && !log.includes('house'); i++) E._frameHooks(1 / 60);
        const at = log.indexOf('house');
        E.dispose();
        return { at, farBefore: log.slice(0, Math.max(0, at)).filter(x => x >= 3).length, first: log.slice(0, 12) };
      });
      const s = JSON.stringify(r);
      check('身边的道具建了，之前没有第 3 圈以外的植被块', r.at >= 0 && r.farBefore === 0, s);
    },
  },
];
