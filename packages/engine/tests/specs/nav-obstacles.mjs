// nav obstacle pool: Detour fixes a tile cache's obstacle count when it is made, so the engine starts each mesh at 1024 and cuts it again with twice the room
// when an add is refused (modules/nav/index.js grow(), in the navbuild worker). Held here: past 1024 colliders every one still cuts the mesh, the crowd and version follow the new mesh,
// and with a worker the frame that overflows the pool is no longer than a frame or two (the old mesh keeps answering while the new one is cut).
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'nav: nav obstacle capacity grows -- 1200 and 2200 posts, the last collider plugs a gap (threads test page)',
    url: PAGE,
    serial: true,   // the 33 ms gap verdict is a measured time (R56): runs alone, not beside other pages
    async run({ check, ev }) {
      const run = async ({ threads }) => {
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const m = new THREE.MeshBasicMaterial(), g = new THREE.Group();
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), m); floor.name = 'floor'; g.add(floor);
        // a wall across z = 0 over the whole floor but a 4 m gap at x = 0
        for (const [n, a, b] of [['col_w', -30, -2], ['col_e', 2, 30]]) { const w = new THREE.Mesh(new THREE.BoxGeometry(b - a, 3, 1), m); w.name = n; w.position.set((a + b) / 2, 1.5, 0); g.add(w); }
        const E = mk(T.createEngine, 'navpool' + threads, { threads });
        E.use(T.world(), T.colliders(), T.characters({ npcs: false }), T.level({ scene: g }), T.nav({ crowd: true }));
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const step = () => E.dev.step(1 / 60, { render: false, describe: false });
          const later = async (a, b) => {
            let got = null; E.characters.findPath(a, b, (path, status) => { got = status; });
            for (let i = 0; i < 400 && !got; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
            return got;
          };
          const open = await later([0, 0, -10], [0, 0, 10]);
          const v0 = E.nav.version, crowd0 = E.nav.crowd, cap0 = E.describe().nav.capacity;
          // Keep the worker timing load. The no-worker case needs two doublings with no intervening collider changes.
          const count = threads ? 1200 : 2200, doublings = threads ? 1 : 2;
          for (let i = 0; i < count; i++) E.colliders.add({ shape: 'circle', position: [-28 + (i % 40) * 0.6, 0, -28 + Math.floor(i / 40) * 0.4], radius: 0.05 });
          E.colliders.add({ shape: 'circle', position: [0, 0, 0], radius: 2.5 });   // the mirror visits boxes first, so only a circle comes after the posts
          // the frame that overflows the pool: the longest gap between two turns of the page's event loop until the grown mesh is in (a cut on the main thread is one gap as long as the cut)
          let gap = 0, last = performance.now(), live = true;
          const ping = new MessageChannel();
          ping.port1.onmessage = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; if (live) ping.port2.postMessage(0); };
          ping.port2.postMessage(0);
          for (let i = 0; i < 1200 && E.nav.version < v0 + doublings; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
          live = false;
          const plugged = await later([0, 0, -10], [0, 0, 10]);
          const d = E.describe().nav;
          return { gapMs: +gap.toFixed(1), workers: E.describe().threads?.lanes?.navbuild?.workers ?? 0, open, plugged, cap0, cap: d.capacity, obstacles: d.obstacles, version: E.nav.version === v0 + doublings, crowd: E.nav.crowd !== crowd0 && !!E.nav.crowd };
        } finally { E.dispose(); }
      };
      const r = await ev(run, { threads: false }), w = await ev(run, { threads: 2 });
      console.log(`   pool doubling: longest main-thread gap ${w.gapMs} ms (worker lane), ${r.gapMs} ms (no workers)`);
      const J = JSON.stringify({ r, w });
      check('the pool starts at 1024 and the way through the gap is open', r.cap0 === 1024 && r.open === 'ok', J);
      check('the pool grew twice for 2200 posts, a plug and two walls', r.cap === 4096 && r.obstacles === 2203, J);
      check('the circle mirrored last cuts the mesh: no way through', r.plugged === 'noPath', J);
      check('the rebuilt mesh has a new crowd and a new version (NPCs re-create their agents)', r.version && r.crowd, J);
      check('with a worker the same holds, and the frame that overflows the pool stays within 33 ms', w.workers >= 1 && w.plugged === 'noPath' && w.obstacles === 1203 && w.version && w.crowd && w.gapMs <= 33, J);
    },
  },
];
