// A navmesh of a body size that first appears while the game runs is cut in the build worker, so no frame carries Recast's one long call; sizes the game declares are cut with the level.
// Held here: the lane has a worker, the longest main-thread gap while a new size is first asked for stays within a frame or two, the path comes a few frames later and is the one a
// main-thread cut gives, a sync findPath says notReady meanwhile, and a declared size costs no late build.
const PAGE = '/tests/threads/';

const run = async ({ threads, declare }) => {
  const { mk, THREE } = threedogThreads, T = threedogThreads.all, out = {};
  const m = new THREE.MeshBasicMaterial(), g = new THREE.Group();
  // a big floor (so Recast's cut is long enough to see) with a wall across z = 0: a 1.2 m gap at x = -10, a 4 m one at x = 10
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(240, 240, 120, 120).rotateX(-Math.PI / 2), m); floor.name = 'floor'; g.add(floor);
  for (const [n, a, b] of [['col_a', -60, -10.6], ['col_b', -9.4, 8], ['col_c', 12, 60]]) { const w = new THREE.Mesh(new THREE.BoxGeometry(b - a, 3, 1), m); w.name = n; w.position.set((a + b) / 2, 1.5, 0); g.add(w); }
  const E = mk(T.createEngine, 'navbuild' + threads + declare, { threads });
  E.use(T.world(), T.colliders(), T.characters({ npcs: true }), T.level({ scene: g }), T.nav({ agentRadius: 0.8, sizes: declare ? [{ radius: 0.2 }] : [] }));
  await E.start(); E.dev.halt();
  for (let i = 0; i < 200 && !E.nav.ready; i++) await new Promise(r => setTimeout(r, 50));
  const step = () => E.dev.step(1 / 60, { render: false, describe: false });
  step();
  out.meshesAtLoad = E.describe().nav.meshes;
  let gap = 0, last = performance.now(), live = true;
  const ping = new MessageChannel();
  ping.port1.onmessage = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; if (live) ping.port2.postMessage(0); };
  ping.port2.postMessage(0);
  const s0 = performance.now();
  out.syncBefore = E.nav.findPath([-10, 0, -6], [-10, 0, 6], { radius: 0.2, detailed: true }).status;
  out.syncMs = +(performance.now() - s0).toFixed(1);
  // the longest gap between two turns of the page's event loop while the request is open: a cut on the main thread is one gap as long as the cut
  let got = null, frames = 0;
  const t0 = performance.now();
  E.characters.findPath([-10, 0, -6], [-10, 0, 6], (path, status) => { got = { path, status }; }, { radius: 0.2 });
  for (let i = 0; i < 1200 && !got; i++) { step(); frames++; await new Promise(r => setTimeout(r, 1)); }
  live = false;
  out.gapMs = +gap.toFixed(1); out.totalMs = +(performance.now() - t0).toFixed(1); out.frames = frames;
  out.status = got?.status;
  out.path = JSON.stringify((got?.path ?? []).map(p => [+p.x.toFixed(3), +p.z.toFixed(3)]));
  out.syncAfter = E.nav.findPath([-10, 0, -6], [-10, 0, 6], { radius: 0.2, detailed: true }).status;
  const d = E.describe();
  out.lateBuilds = d.nav.lateBuilds; out.meshes = d.nav.meshes;
  const lane = d.threads?.lanes?.navbuild;
  out.workers = lane?.workers ?? 0;
  E.dispose();
  return out;
};

export const specs = [
  {
    name: 'nav build worker: a body size that first appears at run time is cut off the main thread and its path equals the main-thread cut; a declared size costs no late build (threads test page)',
    url: PAGE,
    serial: true,   // judges by a measured time (R56)
    async run({ check, ev }) {
      const w = await ev(run, { threads: 2, declare: false }), z = await ev(run, { threads: 0, declare: false }), dec = await ev(run, { threads: 2, declare: true });
      console.log(`   new size, first ask: sync findPath ${w.syncMs} ms; longest main-thread gap ${w.gapMs} ms (worker lane), ${z.gapMs} ms (no workers); path in ${w.frames} frames / ${w.totalMs} ms; workers ${w.workers}`);
      const J = JSON.stringify({ w, z, dec });
      check('the build lane has a worker (else the stall test would measure the main-thread fallback)', w.workers >= 1, J);
      check('the longest main-thread gap while a new size is built is at most 33 ms', w.gapMs <= 33, J);
      check('the mesh is not there at once: a sync findPath says notReady, then ok', w.syncBefore === 'notReady' && w.syncAfter === 'ok', J);
      check('the path arrives a few frames later and takes the narrow gap', w.status === 'ok' && w.frames > 1 && w.frames < 300 && JSON.parse(w.path).some(p => p[0] < -5), J);
      check('the worker\'s mesh gives the same path as a main-thread cut', w.path === z.path && z.status === 'ok', J);
      check('a size built at run time is counted as a late build', w.lateBuilds === 1 && z.lateBuilds === 1, J);
      check('a declared size is cut with the level: its mesh is there, the first ask builds nothing and answers ok', dec.meshesAtLoad === 2 && dec.lateBuilds === 0 && dec.syncBefore === 'ok' && dec.status === 'ok' && dec.path === w.path, J);
    },
  },
  {
    // 运行中换关：声明体型在 worker 里切的这段时间，加载门（nav 的 isReady）和寻路读同一个"网格在路上"，路径排队等网格，不落到无 links 的碰撞 A*
    name: '[guard] nav ready gate: a level loaded while the game runs keeps the loading screen up until its declared sizes are cut, and a path asked meanwhile waits for the mesh (not collision A*) (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all, out = {};
        const scene = () => {
          const m = new THREE.MeshBasicMaterial(), g = new THREE.Group();
          const floor = new THREE.Mesh(new THREE.PlaneGeometry(240, 240, 120, 120).rotateX(-Math.PI / 2), m); floor.name = 'floor'; g.add(floor);
          return g;
        };
        const E = mk(T.createEngine, 'navgate', { threads: 2 });
        E.use(T.world(), T.colliders(), T.characters({ npcs: true }), T.level({ scene: scene() }), T.nav({ agentRadius: 0.4, sizes: [{ radius: 1.2 }] }));
        await E.start(); E.dev.halt();
        for (let i = 0; i < 200 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
        const step = () => E.dev.step(1 / 60, { render: false, describe: false });
        const navWaits = () => E.loading.view().pending.some(t => t.kind === 'module' && t.name === 'nav');
        let got = null, win = null;
        E.events.on('level:loaded', () => {
          win = { ready: E.nav.ready, gate: navWaits() };
          E.characters.findPath([-5, 0, -5], [5, 0, 5], (path, status) => { got = { status, n: path?.length ?? 0, readyAtAnswer: E.nav.ready }; });
        });
        E.level.load(scene());
        for (let i = 0; i < 1200 && !got; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
        Object.assign(out, { window: win, got, gateAfter: navWaits(), readyAfter: E.nav.ready });
        E.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      check('while the new level\'s mesh is cut, nav is not ready and the loading view still waits for nav', r.window && r.window.ready === false && r.window.gate === true, J);
      check('the path asked in that window is answered from the navmesh once it is ready (ok, not the notReady A* stand-in)', r.got?.status === 'ok' && r.got.readyAtAnswer === true, J);
      check('afterwards the gate is open and nav is ready', r.gateAfter === false && r.readyAfter === true, J);
    },
  },
];
