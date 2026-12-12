// Phase 2 Net & Perf spec:
//   1. net/ O(dirty) incremental state sync (World & Containers dirty trackers, zero-watcher single-player overhead,
//      world.move, views.pull, simulate near/far in-place writes, Container.setData, 2nd peer mid-session join flush,
//      zero serialization on quiescent steps, state:replaced full reconciliation, custom inventory fallback)
//   2. Character Root Motion exact displacement { dx, dz, dy? } via control.take step & moveDelta (bypasses walkSpeed clamp
//      and auto-facing while preserving collision resolution, ground snap and _store())
//   3. astar.js scalar lineClear + parallel-array MinHeap pathfinding & obstacle avoidance
//   4. VegetationDraw pre-packed impostor card cache & TypedArray block copy updates

const NET_PAGE = '/tests/net/';
const THREADS_PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'Phase 2 Net: O(dirty) diff sync, Container.setData, 2nd-peer mid-join flush, zero idle serialization, state:replaced',
    url: NET_PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { fakeNetwork, makeCoop } = threedogCoop;
        const wire = fakeNetwork({ manual: true, latency: 20 });
        const H = await makeCoop('host', wire.host());
        const stepAll = (engines, ms = 300) => {
          for (let t = 0; t < ms; t += 1000 / 60) {
            wire.advance(1000 / 60);
            for (const e of engines) e.dev.step(1 / 60, { render: false });
          }
        };

        // 0-peer host: net holds no dirty watcher. World's ray provider (modules/world/rays.js) keeps one of its own on the world all the time, so the world's
        // count is measured against what it holds before any peer; containers have no other watcher
        const worldBase = H.world._watchers?.size ?? 0;
        const zeroWatchersStart = H.inventory._containers._watchers === null;

        // Join peer A
        const ta = wire.connect();
        const A = await makeCoop('client', ta);
        stepAll([H, A], 300);
        const watchersActive = (H.world._watchers?.size ?? 0) === worldBase + 1 && H.inventory._containers._watchers?.size === 1;

        // Clean / idle ticks must skip full world.toJSON() and inventory.contents() serialization
        let worldToJsonCalls = 0, invContentsCalls = 0;
        const origWorldToJSON = H.world.toJSON.bind(H.world);
        const origInvContents = H.inventory.contents.bind(H.inventory);
        H.world.toJSON = (...a) => { worldToJsonCalls++; return origWorldToJSON(...a); };
        H.inventory.contents = (...a) => { invContentsCalls++; return origInvContents(...a); };
        stepAll([H, A], 350);
        const cleanTicksZeroSerialize = worldToJsonCalls === 0 && invContentsCalls === 0;
        H.world.toJSON = origWorldToJSON;
        H.inventory.contents = origInvContents;

        // Mutate world.move, world.set, and Container.setData WITHOUT flushing syncEvery yet, then join peer B mid-session
        const chest = H.inventory.of('chest');
        const appleEntry = chest.list().find(x => x.id === 'apple');
        H.ops.allow(() => {
          H.world.set('plot-1', { water: 7 });
          H.world.move('plot-2', { x: 11, y: 0, z: 2 });
          chest.setData(appleEntry.key, { crisp: 99 });
        });

        // 2nd peer joins while dirty mutations are still buffered on host:
        // host must flush pending diff to A BEFORE snapshot refreshes baseline for B
        const tb = wire.connect();
        const B = await makeCoop('client', tb);
        stepAll([H, A, B], 400);

        const aPlot1 = A.world.get('plot-1')?.water;
        const bPlot1 = B.world.get('plot-1')?.water;
        const aPlot2x = A.world.get('plot-2')?.position.x;
        const bPlot2x = B.world.get('plot-2')?.position.x;
        const aChestCrisp = A.inventory.of('chest').list().find(x => x.id === 'apple')?.data?.crisp;
        const bChestCrisp = B.inventory.of('chest').list().find(x => x.id === 'apple')?.data?.crisp;

        // state:replaced reconciliation via save/load
        H.saves.save('p2-snap');
        H.ops.allow(() => H.world.set('plot-1', { water: 42 }));
        stepAll([H, A, B], 300);
        const beforeLoad = A.world.get('plot-1')?.water;
        await H.saves.load('p2-snap');
        stepAll([H, A, B], 300);
        const afterLoadA = A.world.get('plot-1')?.water;
        const afterLoadB = B.world.get('plot-1')?.water;

        // Disconnect all peers -> watchers cleaned back to null
        A.dispose();
        B.dispose();
        stepAll([H], 300);
        const watchersCleared = (H.world._watchers?.size ?? 0) === worldBase && H.inventory._containers._watchers === null;
        H.dispose();

        return {
          zeroWatchersStart, watchersActive, cleanTicksZeroSerialize,
          midJoin: { aPlot1, bPlot1, aPlot2x, bPlot2x, aChestCrisp, bChestCrisp },
          reconcile: { beforeLoad, afterLoadA, afterLoadB },
          watchersCleared,
        };
      });

      check('0-peer host holds zero dirty watchers; watchers attach on peer join', r.zeroWatchersStart && r.watchersActive, JSON.stringify(r));
      check('quiescent fixed steps perform zero world.toJSON / inventory.contents serialization', r.cleanTicksZeroSerialize, JSON.stringify(r));
      check('2nd peer mid-session join flushes pending world.move, world.set, and Container.setData to 1st peer and snapshots 2nd peer',
        r.midJoin.aPlot1 === 7 && r.midJoin.bPlot1 === 7
        && r.midJoin.aPlot2x === 11 && r.midJoin.bPlot2x === 11
        && r.midJoin.aChestCrisp === 99 && r.midJoin.bChestCrisp === 99, JSON.stringify(r.midJoin));
      check('state:replaced (saves.load) reconciles all peers back to restored snapshot',
        r.reconcile.beforeLoad === 42 && r.reconcile.afterLoadA === 7 && r.reconcile.afterLoadB === 7, JSON.stringify(r.reconcile));
      check('all peers leaving releases dirty watchers back to null', r.watchersCleared, JSON.stringify(r));
    },
  },
  {
    name: 'Phase 2 Net + Perf: views.pull & simulate near/far dirty sync, Root Motion moveDelta, astar pathfinding, VegetationDraw card cache',
    url: THREADS_PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const pathNow = async (E, a, b, o = {}) => { let r; E.characters.findPath(a, b, (path, status) => { r = { path, status }; }, o); for (let i = 0; i < 2000 && !r; i++) E.dev.step(1 / 60, { render: false, describe: false }); return o.detailed ? r : r?.path; };
        const { mk, THREE } = threedogThreads, T = threedogThreads.all;
        const out = {};

        // 1. views.pull + simulate near/far dirty sync
        const wire = T.fakeNetwork({ manual: true, latency: 20 });
        const H = mk(T.createEngine, 'p2-net-h');
        const C = mk(T.createEngine, 'p2-net-c');
        H.use(T.world({ radius: 30, farEvery: 0.25 }), T.inventory(), T.net({ role: 'host', transport: wire.host(), avatar: false }));
        C.use(T.world({ radius: 30, farEvery: 0.25 }), T.inventory(), T.net({ role: 'client', transport: wire.connect(), avatar: false }));
        H.world.define('viewMover', { present: { positionFrom: 'view', build: () => new THREE.Group() } });
        H.world.define('crop', { simulate: {
          near(rec) { rec.nearTicks = (rec.nearTicks ?? 0) + 1; },
          far(rec) { rec.farTicks = (rec.farTicks ?? 0) + 1; },
        } });
        H.world.add({ id: 'vm-1', kind: 'viewMover', position: [1, 0, 1] });
        H.world.add({ id: 'crop-near', kind: 'crop', position: [2, 0, 0] });
        H.world.add({ id: 'crop-far', kind: 'crop', position: [120, 0, 0] });
        await H.start(); H.dev.halt();
        await C.start(); C.dev.halt();
        const goNet = (ms = 400) => {
          for (let t = 0; t < ms; t += 1000 / 60) {
            wire.advance(1000 / 60);
            H.dev.step(1 / 60, { render: false, describe: false });
            C.dev.step(1 / 60, { render: false, describe: false });
          }
        };
        goNet(500);
        const viewObj = H.world.view('vm-1');
        if (viewObj) viewObj.position.set(5, 0, -2);
        goNet(500);
        out.netSim = {
          pulledX: C.world.get('vm-1')?.position.x,
          pulledZ: C.world.get('vm-1')?.position.z,
          nearTicks: C.world.get('crop-near')?.nearTicks ?? 0,
          farTicks: C.world.get('crop-far')?.farTicks ?? 0,
        };
        C.dispose(); H.dispose();

        // 2. Character Root Motion exact displacement { dx, dz, dy? } via control.take & moveDelta
        const E = mk(T.createEngine, 'p2-rm');
        E.use(T.world(), T.colliders(), T.characters());
        await E.start(); E.dev.halt();
        const P = E.players.add({ body: { spawn: { x: 0, z: 0 }, speed: 4, runSpeed: 6 } }).character;
        P.facing = 0.7; P.root.rotation.y = 0.7;
        const hold = E.control.take(P, { owner: 'roll', step: () => ({ dx: 0.5, dz: 0 }) });
        E.dev.step(1 / 60, { render: false, describe: false });
        const afterOne = {
          x: P.root.position.x,
          recX: E.world.get('player').position.x,
          facing: P.facing,
        };
        // Solid wall at x = 2.0 (halfWidth 0.5 -> face at x = 1.5) must block exact root motion
        const wall = E.colliders.add({ shape: 'box', position: [2.0, 0, 0], size: [1, 3, 8], y: 0 });
        for (let i = 0; i < 12; i++) E.dev.step(1 / 60, { render: false, describe: false });
        const blockedX = P.root.position.x;
        hold.remove();
        wall.remove();
        out.rootMotion = { afterOne, blockedX };

        // 3. astar.js scalar lineClear + parallel-array MinHeap
        const obs = [
          E.colliders.add({ shape: 'box', position: [5, 0, 0], size: [3, 2, 6], y: 0 }),
          E.colliders.add({ shape: 'segment', position: [2, 0, -4], to: [2, 0, 4], thickness: 0.2 }),
        ];
        const path = await pathNow(E, [0, 0, 0], [10, 0, 0], { radius: 0.4 });
        const blocked = await pathNow(E, [0, 0, 0], [5, 0, 0], { radius: 0.4 });
        let clips = 0;
        for (let i = 0; path && i + 1 < path.length; i++) {
          const a = path[i], b = path[i + 1], n = Math.ceil(Math.hypot(b.x - a.x, b.z - a.z) / 0.1);
          for (let k = 0; k <= n; k++) if (!E.colliders.walkableAt(a.x + (b.x - a.x) * k / n, a.z + (b.z - a.z) * k / n, 0.4)) clips++;
        }
        obs.forEach(h => h.remove());
        out.astar = {
          found: !!path && path.length >= 2,
          startOk: !!path && Math.hypot(path[0].x, path[0].z) < 1e-4,
          endOk: !!path && Math.hypot(path.at(-1).x - 10, path.at(-1).z) < 0.8,
          clips,
          unreachableNull: blocked === null,
        };
        E.dispose();

        // 4. VegetationDraw pre-packed impostor card cache & block copy updates
        const V = mk(T.createEngine, 'p2-veg');
        V.use(T.vegetation({ chunkSize: 16, viewDistance: 11, density: 1 }));
        V.vegetation.define('pine', {
          geometry: new THREE.BoxGeometry(0.6, 2, 0.6),
          positions: [[2, 2, 1, 0.3], [5, 4, 1.1, 1.2], [-3, 3, 0.9, 0.5]],
          lodDistance: 1, lodBand: 0,
          maxRing: 4,
        });
        await V.start(); V.dev.halt();
        for (let i = 0; i < 6; i++) V.dev.step(1 / 60, { render: false, describe: false });
        const draw = V.gfx.vegetation;
        const kind = draw.kind('pine');
        const sp = V.vegetation.get('pine');
        // Attach a mock impostor bake target so _packCards + updateCards run headlessly on WebGL/stub
        const mockCardMesh = {
          visible: false,
          geometry: {
            instanceCount: 0,
            userData: { capacity: 2048 },
            attributes: {
              aCenter: { array: new Float32Array(2048 * 3), needsUpdate: false, ranges: [], clearUpdateRanges() { this.ranges.length = 0; }, addUpdateRange(s, c) { this.ranges.push([s, c]); } },
              aShape: { array: new Float32Array(2048 * 3), needsUpdate: false, ranges: [], clearUpdateRanges() { this.ranges.length = 0; }, addUpdateRange(s, c) { this.ranges.push([s, c]); } },
              aTint: { array: new Float32Array(2048 * 3), needsUpdate: false, ranges: [], clearUpdateRanges() { this.ranges.length = 0; }, addUpdateRange(s, c) { this.ranges.push([s, c]); } },
            },
          },
          removeFromParent() {},
        };
        kind.impostor = { bake: { radius: 1, bottom: 0 }, mesh: mockCardMesh, dirty: true, opts: {}, src: null };
        let chunkCount = 0;
        for (const [c, rec] of draw.meshes) {
          if (!rec.ims.pine) continue;
          chunkCount++;
          c.ring = 1; kind.far = 'cards';   // inside maxRing, with cards as the far level (the mock stands in for the bake): updateCards collects the chunk
          draw.change(c, 'pine');
        }
        draw.updateCards();
        const packedCount = mockCardMesh.geometry.instanceCount;
        const cardRanges = mockCardMesh.geometry.attributes.aCenter.ranges.length;
        const hasChunkCache = [...draw.meshes.values()].some(rec => rec.cards?.pine?.center instanceof Float32Array);
        // Clear mock before dispose so dispose does not touch mock geometry/material
        kind.impostor = null;
        V.dispose();
        out.vegCards = { chunkCount, packedCount, cardRanges, hasChunkCache };

        return out;
      });

      check('views.pull and simulate near/far in-place writes sync over dirty-set net',
        r.netSim.pulledX === 5 && r.netSim.pulledZ === -2 && r.netSim.nearTicks > 0 && r.netSim.farTicks > 0, JSON.stringify(r.netSim));
      check('Character Root Motion { dx, dz } steps exact distance without walkSpeed clamp, preserves facing, syncs record, and stops at walls',
        Math.abs(r.rootMotion.afterOne.x - 0.5) < 1e-4
        && Math.abs(r.rootMotion.afterOne.recX - 0.5) < 1e-4
        && Math.abs(r.rootMotion.afterOne.facing - 0.7) < 1e-6
        && r.rootMotion.blockedX < 1.5, JSON.stringify(r.rootMotion));
      check('astar.js routes around box + thin fence with zero wall clips and returns null for blocked goal',
        r.astar.found && r.astar.startOk && r.astar.endOk && r.astar.clips === 0 && r.astar.unreachableNull, JSON.stringify(r.astar));
      check('VegetationDraw pre-packs per-chunk Float32Array cards and updates card buffer ranges',
        r.vegCards.chunkCount > 0 && r.vegCards.packedCount > 0 && r.vegCards.cardRanges === 1 && r.vegCards.hasChunkCache, JSON.stringify(r.vegCards));
    },
  },
];
