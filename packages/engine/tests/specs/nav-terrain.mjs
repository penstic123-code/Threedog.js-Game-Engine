// nav on terrain: Recast tiles cut where paths ask (modules/nav/terrainTiles.js). Held here: a path on bare terrain comes from the tiles, and terrain.edit
// re-cuts only the tiles in its box: the far ones keep their revision, the path goes round the new hill. Also: a tile set per body class (a wide body is led
// round a gap it does not fit, threads on and off give one answer), a felled tree re-cuts only its tile with no ground:change, nav links cross a gap on terrain,
// and what 30,000 trees cost to cut (the numbers design section 17 records).
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: '[guard] nav terrain commit: requested tiles first, failed replacement preserves paths, collider swap invalidates',
    url: PAGE, expectErrors: /Detour addTile failed/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, all: T } = threedogThreads;
        const E = mk(T.createEngine, 'nav-commit', { threads: false });
        E.use(T.world(), T.terrain({ height: () => 0, viewDistance: 100 }), T.colliders(), T.characters({ npcs: false }), T.nav());
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const tiles = E.nav.terrain, mesh = tiles.navMesh, out = {};
          const pump = async done => {
            for (let i = 0; i < 500 && !done(); i++) {
              E.dev.step(1 / 60, { render: false, describe: false });
              await new Promise(res => setTimeout(res, 1));
            }
            if (!done()) throw Error('Navigation tile did not settle: ' + JSON.stringify({ t, same: tiles === E.nav.terrain, tick: E.time.tick, out, busy: tiles.busy }));
          };
          const src = E.stream.addSource([0, 0, 0], { name: 'near' });
          const x = 20 * tiles.W + 8, t = tiles.tile(20, 20);
          tiles.need(x, x, x, x);
          tiles.fixed();
          out.first = t.busy;
          src.remove();
          await pump(() => t.built);
          const ref = () => mesh.getTileRefAt(20, 20, 0), old = ref(), rev = t.rev;
          const add = mesh.addTile;
          mesh.addTile = (...args) => {
            if (mesh.getTileRefAt(20, 20, 0)) return add.apply(mesh, args);
            mesh.addTile = add;
            return { status: 0x80000000, tileRef: 0 };
          };
          tiles.drop({ x0: x, x1: x, z0: x, z1: x });
          await pump(() => t.retryAt > 0);
          out.kept = !!old && ref() === old && t.rev === rev && tiles.need(x, x, x, x);
          await pump(() => t.rev > rev);
          out.replaced = !!ref() && ref() !== old && t.rev === rev + 1;
          E.colliders.add({ shape: 'box', position: [x, 0, x], size: [2, 2, 2] });
          tiles.syncColliders();
          const mirror = tiles.obstacles, count = tiles.statics.size;
          await pump(() => !t.dirty && !t.busy);
          E.use(T.colliders(), { replaces: 'colliders' });
          tiles.syncColliders();
          out.swapped = count > 0 && mirror.size === 0 && tiles.obstacles !== mirror && !tiles.statics.size && t.dirty;
          return out;
        } finally { E.dispose(); }
      });
      check('a distant requested tile enters the first batch', r.first, JSON.stringify(r));
      check('failed add restores the old reference without advancing the revision', r.kept, JSON.stringify(r));
      check('a successful retry advances exactly once', r.replaced, JSON.stringify(r));
      check('the old collision mirror releases its pieces and affected tiles are dirty', r.swapped, JSON.stringify(r));
    },
  },
  {
    name: 'nav: nav terrain tile rebuild on edit -- a hill raised across the way re-cuts only its tiles and the next path goes round it (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'navterrain', { threads: false });
        E.use(T.world(), T.terrain({ height: () => 0, viewDistance: 100 }), T.colliders(), T.characters({ npcs: false }), T.nav());
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const step = () => E.dev.step(1 / 60, { render: false, describe: false });
          const ask = async (a, b) => {
            let got = null; E.characters.findPath(a, b, (path, status) => { got = { path, status }; });
            for (let i = 0; i < 600 && !got; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
            return got;
          };
          const a = await ask([0, 0, 0], [24, 0, 0]);
          const tiles = E.nav.terrain, far = [...tiles.tiles.values()].filter(t => t.built && (t.tx + 1) * tiles.W < 6).map(t => t.k + '@' + t.rev), cuts0 = tiles.cuts;
          E.terrain.edit([12, 0, 0], { radius: 5, raise: 12 });
          for (let i = 0; i < 300 && [...tiles.tiles.values()].some(t => t.dirty || t.busy); i++) { step(); await new Promise(res => setTimeout(res, 1)); }
          const b = await ask([0, 0, 0], [24, 0, 0]);
          const farAfter = far.map(k => { const t = tiles.tiles.get(k.split('@')[0]); return t.k + '@' + t.rev; });
          return { ready: E.nav.ready, tiled: E.nav.tiled, a: a?.status, aWide: Math.max(...(a?.path ?? []).map(p => Math.abs(p.z))), b: b?.status, bWide: Math.max(...(b?.path ?? []).map(p => Math.abs(p.z))),
            recut: tiles.cuts - cuts0, built: [...tiles.tiles.values()].filter(t => t.built).length, far, farAfter };
        } finally { E.dispose(); }
      });
      const J = JSON.stringify(r);
      check('terrain gets a tiled navmesh and a straight path on flat ground', r.ready && r.tiled && r.a === 'ok' && r.aWide < 1, J);
      check('the edit re-cuts some tiles but not all of them, and tiles west of the box keep their revision', r.recut > 0 && r.recut < r.built && r.far.length > 0 && r.far.join() === r.farAfter.join(), J);
      check('the path after the edit goes round the hill', r.b === 'ok' && r.bWide > 4, J);
    },
  },
  {
    name: 'nav: nav terrain body classes -- a wide body gets its own tile set, built when it first asks, and is led round a gap it does not fit; threads 0 and 2 give the same path (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, out = [];
        for (const threads of [0, 2]) {
          const E = mk(T.createEngine, 'navterrainclass' + threads, { threads });
          E.use(T.world(), T.terrain({ height: () => 0, viewDistance: 100 }), T.colliders(), T.characters({ npcs: false }), T.nav());
          try {
            await E.start(); E.dev.halt();
            for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
            // a wall at x = 12 with a 3 m opening at z -1.5..1.5; open ground past z = 10
            E.colliders.add({ shape: 'box', position: [12, 0, -20.75], size: [2, 6, 38.5] });
            E.colliders.add({ shape: 'box', position: [12, 0, 5.75], size: [2, 6, 8.5] });
            const meshesBefore = E.nav.meshes.size;
            const ask = async (radius) => {
              let got = null; E.characters.findPath([0, 0, 0], [24, 0, 0], (path, status) => { got = { path, status }; }, { radius });
              for (let i = 0; i < 900 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 1)); }
              return got;
            };
            const small = await ask(undefined), wide = await ask(2);
            out.push({ threads, meshesBefore, meshesAfter: E.nav.meshes.size, same: E.nav.mesh(1.7) === E.nav.mesh(2), base: E.nav.mesh(0.01) === E.nav, other: E.nav.mesh(2) !== E.nav,
              small: small?.status, smallZ: Math.max(...(small?.path ?? []).map(p => Math.abs(p.z))), wide: wide?.status, wideZ: Math.max(...(wide?.path ?? []).map(p => Math.abs(p.z))),
              wideTiles: E.nav.mesh(2).terrain.cuts, pts: JSON.stringify([small?.path, wide?.path].map(p => (p ?? []).map(q => [+q.x.toFixed(3), +q.z.toFixed(3)]))) });
          } finally { E.dispose(); }
        }
        return out;
      });
      const J = JSON.stringify(r.map(o => ({ ...o, pts: undefined })));
      check('no wide set before a wide body asks; after, one more mesh; 1.7 and 2 m are one class, a tiny radius is the default mesh', r.every(o => o.meshesBefore === 1 && o.meshesAfter === 2 && o.same && o.base && o.other && o.wideTiles > 0), J);
      check('the default body walks the 3 m opening and the 2 m body is led round it', r.every(o => o.small === 'ok' && o.smallZ < 2 && o.wide === 'ok' && o.wideZ > 9), J);
      check('threads 0 and threads 2 give the same two paths', r.length === 2 && r[0].pts === r[1].pts, r.map(o => o.pts).join(' | '));
    },
  },
  {
    name: 'nav: nav terrain tree felled -- cutting a tree re-cuts only its tile, with no ground:change (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'navterrainfell', { threads: false });
        E.use(T.world(), T.terrain({ height: () => 0, viewDistance: 100 }), T.vegetation(), T.colliders(), T.characters({ npcs: false }), T.nav());
        E.vegetation.define('tree', { geometry: new T.THREE.ConeGeometry(1, 3, 5), rule: { collider: 0.4 }, positions: [[10, 10], [-40, 10]] });
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const tiles = E.nav.terrain, step = () => E.dev.step(1 / 60, { render: false, describe: false });
          let changes = 0; E.events.on('ground:change', () => changes++);
          E.nav.terrain.need(-60, -10, 30, 30);
          const settle = async () => { for (let i = 0; i < 600 && ([...tiles.tiles.values()].some(t => t.dirty || t.busy) || !tiles.tile(0, 0).built); i++) { step(); await new Promise(res => setTimeout(res, 1)); } };
          await settle();
          for (let i = 0; i < 80; i++) { step(); await new Promise(res => setTimeout(res, 1)); }   // chunks that went solid after their tile was cut re-cut it once (stamp check): let those land first
          await settle();
          const revs = () => Object.fromEntries([...tiles.tiles.values()].filter(t => t.built).map(t => [t.k, t.rev]));
          const before = revs(), hit = E.vegetation.instanceAt([10, 0, 10], { radius: 2, species: 'tree' });
          E.vegetation.cut(hit.species, hit.cx, hit.cz, hit.id);
          for (let i = 0; i < 40; i++) { step(); await new Promise(res => setTimeout(res, 1)); }
          await settle();
          const after = revs();
          return { hit: !!hit, changes, own: tiles.of(10) + ':' + tiles.of(10), before, after };
        } finally { E.dispose(); }
      });
      const J = JSON.stringify(r), moved = Object.keys(r.after).filter(k => r.after[k] !== r.before[k]);
      check('the tree was found and felling raised no ground:change', r.hit && r.changes === 0, J);
      check('exactly the tile under the tree was re-cut, the others kept their revision', moved.length === 1 && moved[0] === r.own, J + ' moved ' + moved);
    },
  },
  {
    name: 'nav: nav terrain links -- an off-mesh link joins two platforms on terrain and the path uses it (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        // ground: x < -0.5 at 0 and the rest at 3 m, a cliff between: the only way over is the link (the terrain is open to the sides, so the path would go round if there were one)
        const E = mk(T.createEngine, 'navterrainlink', { threads: false });
        E.use(T.world(), T.terrain({ height: (x) => x < -0.5 ? 0 : 6, viewDistance: 100 }), T.colliders(), T.characters({ npcs: false }), T.nav({ links: [{ id: 'hop', from: { x: -9, z: 8 }, to: { x: 9, z: 8 } }] }));
        try {
          await E.start(); E.dev.halt();
          for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
          const ask = async (a, b) => {
            let got = null; E.characters.findPath(a, b, (path, status) => { got = { path, status }; });
            for (let i = 0; i < 900 && !got; i++) { E.dev.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 1)); }
            return got;
          };
          const a = await ask({ x: -13, z: 8 }, { x: 13, z: 8 });
          return { status: a?.status, link: (a?.path ?? []).find(p => p.link)?.link?.id, n: a?.path?.length, links: E.nav.links.length, gh: [E.ground.height(-9, 8), E.ground.height(9, 8)] };
        } finally { E.dispose(); }
      });
      check('the nav link is placed for terrain and the path crosses by it', r.links === 1 && r.status === 'ok' && r.link === 'hop', JSON.stringify(r));
    },
  },
  {
    name: 'nav 30k trees build -- 30,000 trees on terrain, M2 density and a dense stress forest: tile build time per 32 m tile (median, p95) and tile data per km2 (threads test page, numbers recorded in design section 17)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all, out = [];
        // 30,000 trees spread by a fixed hash so every run builds the same tiles: over 1732 m square (one a 100 m2, the density M2 measured) and over 300 m square (~340 in a tile)
        const N = 30000, h = (i, k) => { let x = Math.imul(i * 2 + k + 1, 0x9e3779b1) >>> 0; x ^= x >>> 15; x = Math.imul(x, 0x85ebca6b) >>> 0; x ^= x >>> 13; return (x >>> 0) / 4294967296; };
        for (const span of [1732, 300]) {
          const E = mk(T.createEngine, 'navterrain30k' + span, { threads: false }), positions = [];
          for (let i = 0; i < N; i++) positions.push([(h(i, 0) - 0.5) * span, (h(i, 1) - 0.5) * span]);
          E.use(T.world(), T.terrain({ height: (x, z) => Math.sin(x / 40) * 2 + Math.cos(z / 55) * 2, viewDistance: 360 }), T.vegetation(), T.colliders(), T.characters({ npcs: false }), T.nav());
          E.vegetation.define('tree', { geometry: new T.THREE.ConeGeometry(1, 3, 5), rule: { collider: 0.4 }, positions });
          try {
            await E.start(); E.dev.halt();
            for (let i = 0; i < 100 && !E.nav.ready; i++) await new Promise(res => setTimeout(res, 50));
            const step = () => E.dev.step(1 / 60, { render: false, describe: false });
            for (let i = 0; i < 1500 && !E.terrain.readyAt({ x: 0, z: 0 }, { rings: 4, solid: true }); i++) { step(); await new Promise(res => setTimeout(res, 2)); }
            let trees = 0; E.ground.forEachCollider(0, 0, 130, () => trees++);
            const tiles = E.nav.terrain;
            tiles.times.length = 0;
            E.nav.terrain.need(-128, -128, 128, 128);
            for (let i = 0; i < 6000 && [...tiles.tiles.values()].some(t => !t.built); i++) { step(); await new Promise(res => setTimeout(res, 1)); }
            const built = [...tiles.tiles.values()].filter(t => t.built), ms = [...tiles.times].sort((a, b) => a - b), q = f => +ms[Math.min(ms.length - 1, Math.floor(ms.length * f))].toFixed(1);
            const bytes = built.reduce((n, t) => n + (t.bytes ?? 0), 0), area = built.length * tiles.W * tiles.W;
            out.push({ span, treesIn130m: trees, tiles: built.length, timed: ms.length, median: q(0.5), p95: q(0.95), mbPerKm2: +(bytes / area).toFixed(2) });
          } finally { E.dispose(); }
        }
        return out;
      });
      console.log('NAV30K ' + JSON.stringify(r));
      check('30k trees: the tiles over them were cut and timed, at both densities', r.length === 2 && r.every(o => o.treesIn130m > 100 && o.tiles >= 30 && o.timed >= 20), JSON.stringify(r));
    },
  },
];
