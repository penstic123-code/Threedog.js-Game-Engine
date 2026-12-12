// 冷启动守卫（2026-11-02 实测审计：一个实验游戏冷启动 2.9 s、加载画面最长冻住 1.09 s）。每条守住一处修法，回退就红：
//   1. ready 之前主循环不画场景（只剩加载画面；start() 自己画一帧藏在加载画面后面的预热帧）
//   2. 后期开着时 compileAsync 编的是 composer 目标那一套着色器变体，不是画布那一套（程序键不同，编了白编）
//   3. 基线房间环境图（PMREM，冷启动约 0.6 s）只在场景里有会读 scene.environment 的材质时才生成
//   4. rigid 的 Rapier WASM 从 install 就开始加载，不等 start() 排到它的 init
//   5. 每次巡检都在动的未合批根节点不再反复拆组 / 入组；开放提示只数游戏自己的根、主键掉下去会换成别的够数的键
// 每条都在 /tests/threads/ 页上建自己的引擎。运行：node packages/tools/bin/threedog.mjs test -w engine "Cold start"

const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'Cold start: before ready the loop never renders the scene; start() draws exactly one hidden warm-up frame',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine } = threedogThreads;
        // 不是 headless：要真的主循环（rAF）在加载期间跑帧，才看得出加载时有没有画场景
        const E = createEngine({ canvas: document.createElement('canvas'), urlState: false, saveKey: 'cs-render', ui: { loading: false } });
        let before = 0, frames = 0;
        const orig = E._render;
        E._render = function (dt) { if (!this.ready) before++; return orig.call(this, dt); };
        // 一个要等 400 ms 才就绪的模块：加载期间主循环肯定跑过好几帧。400 ms 从第一次被问"就绪了吗"起算：start() 前半段（渲染器 boot、
        // 编译等）本身可占去几百毫秒，从 start() 前起算时机器一慢这个模块一问就已就绪，等待期根本不存在
        let t0 = null;
        E.use({ name: 'csSlow', type: 'rules', frame() { frames++; }, isReady: () => performance.now() - (t0 ??= performance.now()) > 400 });
        await E.start();
        const out = { before, frames };
        E.dispose();
        return out;
      });
      check('loading frames ran (frame hooks keep going while loading)', r.frames > 2, JSON.stringify(r));
      check('the only scene render before ready is the warm-up frame start() draws behind the loading screen', r.before === 1, JSON.stringify(r));
    },
  },
  {
    name: 'Cold start: rigid starts loading Rapier at install, before start() reaches its init; rigid.add before start() throws with the fix',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, all, THREE } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cs-rigid', ui: { loading: false } });
        E.use(all.colliders(), all.rigid());
        const early = E.rigid._rapier instanceof Promise;   // begun by install, nothing awaited yet
        const p = E.rigid._rapier;
        // a body added before start() has no physics world: it threw a TypeError (or returned null) far from the cause; now the call throws
        const tooEarly = (f) => { try { f(); return 'no error'; } catch (e) { return e.message; } };
        const box = tooEarly(() => E.rigid.add(new THREE.Mesh(new THREE.BoxGeometry())));
        const ball = tooEarly(() => E.rigid.add(new THREE.Mesh(new THREE.BoxGeometry()), { shape: 'ball', radius: 0.5 }));
        await E.start();
        const after = E.rigid.add(new THREE.Mesh(new THREE.BoxGeometry()));
        const out = { early, same: E.rigid._rapier === p, ready: E.rigid.ready, box, ball, after: !!after?.body };
        E.dispose();
        return out;
      });
      check('the Rapier import is under way right after engine.use', r.early, JSON.stringify(r));
      check('init awaited that same load (no second import) and physics is ready', r.same && r.ready, JSON.stringify(r));
      check('[guard] rigid.add before start() throws [module-needs] naming the call and the fix (after start / engine:ready)',
        /module-needs/.test(r.box) && /rigid\.add\(\) ran before physics was ready/.test(r.box) && /engine:ready/.test(r.box) && /rigid\.add\(\)/.test(r.ball), `${r.box} | ${r.ball}`);
      check('the same add after start() gives a body', r.after, JSON.stringify(r));
    },
  },
  {
    name: 'Cold start: batching stops regrouping an unbatched root that moves on every check, and takes it back once it rests',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cs-batch', ui: { loading: false } });
        await E.start();
        const B = E.gfx.batching, geo = new THREE.BoxGeometry(), mat = new THREE.MeshLambertMaterial();
        const root = new THREE.Group(); root.userData.batch = true; root.add(new THREE.Mesh(geo, mat));
        E.scene.add(root);
        B.update();
        const info = B.roots.get(root);
        let attaches = 0; const at = B._attach.bind(B); B._attach = i => { if (i === info) attaches++; return at(i); };
        for (let i = 0; i < 20; i++) { root.position.x += 0.01; root.position.y = Math.sin(i); B.update(); }   // a floating pickup: moves every frame
        const moving = { attaches, moving: info?.moving, inGroup: info?.entries.some(e => e.group) };
        B.update(); B.update();   // it rests
        const out = { tracked: !!info, moving, rested: { moving: info?.moving, inGroup: info?.entries.some(e => e.group) } };
        E.dispose();
        return out;
      });
      check('the root was tracked as a batch candidate', r.tracked, JSON.stringify(r));
      check('after a few moving checks it stops being regrouped (fewer than 3 attaches over 20 moving frames) and leaves its group', r.moving.attaches < 3 && r.moving.moving === true && !r.moving.inGroup, JSON.stringify(r));
      check('resting again puts it back in its group', r.rested.moving === false && r.rested.inGroup, JSON.stringify(r));
    },
  },
  {
    name: 'Cold start: the batching opt-in hint ignores engine-module roots and falls back to another key still at minCount',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, THREE } = threedogThreads;
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, urlState: false, saveKey: 'cs-hint', ui: { loading: false } });
        await E.start();
        const B = E.gfx.batching, box = new THREE.BoxGeometry(), mat = new THREE.MeshLambertMaterial();
        const mk = (g, n) => Array.from({ length: n }, () => new THREE.Mesh(g, mat));
        // engine-module helpers (owner 'engine:grid'): never counted toward the game's hint
        const tiles = mk(new THREE.PlaneGeometry(), 12);
        for (const t of tiles) E._things.byObj.set(t, { owner: 'engine:grid' });
        E.scene.add(...tiles); B.update();
        const engineOnly = B.stats.hint ?? null;
        const a = mk(box, 10), b = mk(new THREE.SphereGeometry(), 9);
        E.scene.add(...a, ...b); B.update();
        const top = B.stats.hint;
        for (const m of a) m.removeFromParent();   // the named key drops out entirely
        B.update();
        const out = { engineOnly, top, after: B.stats.hint ?? null };
        E.dispose();
        return out;
      });
      check('12 engine:grid tiles give no hint', r.engineOnly === null, JSON.stringify(r));
      check('the hint names the most repeated game mesh (10 copies)', /^10 copies/.test(r.top ?? ''), JSON.stringify(r));
      check('when those leave, the hint moves to the 9 spheres instead of vanishing', /^9 copies/.test(r.after ?? ''), JSON.stringify(r));
    },
  },
];
