// The procedural town (picture/gen/townLayout -> district -> buildings, parts from examples/procedural-town/models.js) drawn through engine.gen's chunk table
// (modules/gen/genChunks.js on core/stream/chunkStream.js). Guards: every main-thread step of gen is an engine.jobs step and a frame's jobs time stays inside the
// one budget; a house that sticks out of its cell is not culled while the cell is off screen; the town's parts become batched draws.
// Also measures the two numbers the design asks for (cold start: first ring ready; cold generation of the whole square kilometre) and prints them in the check labels (npm test -- --verbose).
// Run: npm test -- "gen town"
const url = '/tests/gen-town/';

export const specs = [
  {
    name: 'gen town: walking a stream source through the town, every main-thread gen step runs in engine.jobs and a frame stays inside the jobs budget',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames } = threedogGenTown, E = make({ threads: false, saveKey: 'gen-town-budget' });
        await E.start();
        const G = E.gen;
        // what runs in a jobs step is what the budget paid for: count gen work that does not
        let inStep = false, jobsMs = 0, maxStep = 0, updMs = 0, maxUpd = 0, outside = 0, steps = 0;
        const step = E.jobs._step.bind(E.jobs);
        E.jobs._step = j => { const t = performance.now(); inStep = true; try { step(j); } finally { inStep = false; const d = performance.now() - t; jobsMs += d; maxStep = Math.max(maxStep, d); steps++; } };
        // every step a kind's generator takes on the main thread: it must be inside a jobs step, and each one is timed (a kind that yields more often has shorter steps)
        let genMax = 0, genSteps = 0, syncRuns = 0;
        const gsteps = G._local.steps; G._local.steps = m => {
          const it = gsteps(m);
          return { next() { if (!inStep) outside++; const t = performance.now(), r = it.next(); genMax = Math.max(genMax, performance.now() - t); genSteps++; return r; } };
        };
        const now = G.getNow.bind(G); G.getNow = (...a) => { syncRuns++; return now(...a); };   // the collision fallback: on purpose outside jobs, counted
        const update = G.update.bind(G); G.update = (s, c) => { const t = performance.now(); update(s, c); const d = performance.now() - t; updMs += d; maxUpd = Math.max(maxUpd, d); };
        const spent = []; E.onFrame(() => { spent.push(jobsMs); jobsMs = 0; });
        for (let i = 0; i < 36; i++) { E.view.focus.set(-480 + i * 26, 0, -40); await frames(E, 2); }
        await __t.until(() => G.readyAt({ x: 450, z: -40 }), 60000);
        const t = G.describe().chunks.buildings;
        const out = { outside, steps, frames: spent.length, maxFrame: Math.max(...spent), maxStep, maxUpd, budget: E.jobs.frameMs, genMax, genSteps, syncRuns, slowStep: E.jobs.slowStepMs, ran: G.describe().runs, ready: G.readyAt({ x: 450, z: -40 }), loaded: t.loaded, parts: t.parts };
        E.dispose();
        return out;
      });
      check('gen did real work on the main thread (instances ran, chunks loaded)', r.ran > 100 && r.loaded > 20 && r.ready, JSON.stringify(r));
      check('no instance ran outside an engine.jobs step', r.outside === 0, JSON.stringify(r));
      check(`with no worker every step of a generator kind is under slowStepMs (longest ${r.genMax.toFixed(2)} ms of ${r.genSteps} steps, limit ${r.slowStep.toFixed(1)} ms)`, r.genSteps > r.ran && r.genMax <= r.slowStep, JSON.stringify(r));
      // the loop stops starting steps once the budget is spent, so a frame overshoots by at most the step that was under way (and the release floor's one step)
      check(`a frame's jobs time stayed within budget + 2 steps (max frame ${r.maxFrame.toFixed(1)} ms, budget ${r.budget.toFixed(1)} ms, longest step ${r.maxStep.toFixed(1)} ms)`, r.maxFrame <= r.budget + 2 * r.maxStep + 1, JSON.stringify(r));
      check(`the table's own frame hook (follow + cull) stays small (${r.maxUpd.toFixed(2)} ms)`, r.maxUpd < r.budget, JSON.stringify(r));
    },
  },
  {
    name: 'gen town: a house that sticks out of its cell is not culled while the cell is off screen (the sphere is the output\'s, not the cell\'s)',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, THREE } = threedogGenTown, E = make({ saveKey: 'gen-town-edge', kinds: null });
        // one hall in cell (0, 0) from x = 56 to 100: 36 m past the cell's east edge (64)
        const x0 = 56, x1 = 100, z0 = 10, z1 = 30, y1 = 10;
        const position = Float32Array.of(x0, 0, z0, x1, 0, z0, x1, y1, z0, x0, y1, z0, x0, 0, z1, x1, 0, z1, x1, y1, z1, x0, y1, z1);
        E.gen.add({ name: 'hall', cell: 64, show: { distance: 200 }, run: () => ({ shell: { position, index: Uint32Array.of(0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6) }, parts: [], colliders: new Float32Array(0) }) });
        await E.start();
        const T = () => E.gen._tables.get('hall'), c = () => T()?.chunks.get('0,0');
        await __t.until(() => c()?.state === 'ready', 20000);
        // a narrow lens from the north looking down the east end of the hall: the cell's own bounding sphere (centre 32, 32; radius about 45) is nowhere near it
        const cam = new THREE.PerspectiveCamera(8, 1, 1, 300);
        cam.position.set(92, 6, 200); cam.lookAt(92, 6, 20); cam.updateMatrixWorld();
        // the chunk is loaded around the camera's own source at the origin (ring 0); read it as ring 3, past the always-drawn rings, so the frustum decides. Set and read in one synchronous step: no frame follows in between
        const centers = T()._stream.centers; centers.length = 0; centers.push({ cx: 3, cz: 0, R: 4, simple: false });
        T()._stream.cull(cam);
        const cell = new THREE.Sphere(new THREE.Vector3(32, 5, 32), Math.hypot(32, 32, 5));
        const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse), cam.coordinateSystem, cam.reversedDepth);
        const out = { ring: T()._stream.ring(c()), state: c().state, inView: c().inView, cellSeen: frustum.intersectsSphere(cell), holds: c().sphere.containsPoint(new THREE.Vector3(x1, y1, z1)) && c().sphere.containsPoint(new THREE.Vector3(x0, 0, z0)), shown: c().group.visible };
        E.dispose();
        return out;
      });
      check('the lens sees the hall but not the cell\'s own sphere (the test would catch a cell-sized sphere)', !r.cellSeen, JSON.stringify(r));
      check('the chunk\'s sphere holds the whole hall, past the cell edge', r.holds, JSON.stringify(r));
      check('the chunk is drawn: in view, group visible', r.inView && r.shown, JSON.stringify(r));
    },
  },
  {
    name: 'gen town: the town draws (shell + parts), its parts are batched, its houses block walking, and a source leaving takes it away',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make, frames } = threedogGenTown, E = make({ saveKey: 'gen-town-draw' });
        await E.start();
        E.view.focus.set(0, 0, 0);
        await __t.until(() => E.gen.readyAt({ x: 0, z: 0 }), 60000);
        await __t.until(() => E.gen.describe().chunks.buildings.loaded >= 9 && E.gen.describe().chunks.buildings.queued === 0, 60000);
        await frames(E, 30);
        const groups = [], meshes = []; E.scene.traverse(o => { if (o.name?.startsWith('gen:buildings:')) groups.push(o); if (o.isInstancedMesh) meshes.push(o); });
        const st = E.gen.describe().chunks.buildings;
        let blocked = 0, circles = 0; E.ground.forEachCollider(0, 0, 80, () => circles++);
        const out = { groups: groups.length, parts: groups.reduce((n, g) => n + g.children.length, 0), instanced: meshes.reduce((n, m) => n + m.count, 0), circles, st, shells: groups.filter(g => g.children.some(c => c.isMesh && c.geometry.attributes.color)).length };
        E.view.focus.set(4000, 0, 4000);
        await __t.until(() => { let n = 0; E.scene.traverse(o => { if (o.name?.startsWith('gen:buildings:')) n++; }); return n === 0; }, 20000);   // the cells at 4000 m are empty (no town there) and add nothing
        out.left = true;
        E.dispose();
        return out;
      });
      check('chunks are in the scene with a coloured shell', r.groups >= 9 && r.shells >= 5, JSON.stringify(r));
      check('windows, doors and chimneys are placed (a few hundred copies)', r.parts > 100, JSON.stringify(r));
      check('the repeated parts are drawn as instances (batching), not one draw each', r.instanced > 50, JSON.stringify(r));
      check('houses near the source give collision circles to engine.ground', r.circles > 10, JSON.stringify(r));
      check('a source far away takes the chunks out of the scene again', r.left, JSON.stringify(r));
    },
  },
  {
    name: 'gen town: a house blocks walking from the tick its collision is booked even when the gen worker never answers (machine speed does not change what collides)',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make } = threedogGenTown, E = make({ saveKey: 'gen-town-late', headless: true });
        // a gen lane that takes every job and never gives one back: the slowest worker there could be
        const never = { describe: () => ({ where: 'workers' }), run: () => new Promise(() => {}), broadcast() {}, dispose() {} };
        E.gen._lane = never;
        await E.start();
        E.view.focus.set(0, 0, 0);
        const T = () => E.gen._tables.get('buildings');
        for (let i = 0; i < 400 && !(T()?.chunks.get('0,0')?.solid && T().chunks.get('1,0')?.solid); i++) { E.dev.step(1 / 30); await new Promise(res => setTimeout(res, 0)); }
        const c = T().chunks.get('0,0'), circles = []; E.ground.forEachCollider(32, 32, 40, (x, z, rad) => circles.push([x, z, rad]));
        // what the generator itself gives for that cell, made here on this thread
        const own = E.gen.getNow('buildings', [0, 0]).colliders;
        const out = { solid: c.solid, state: c.state, heard: E.gen.describe().runs, own: own.length / 3, mine: [...c.colliders.circles ?? []].join() === [...own].join(), near: circles.length, tick: E.time.tick };
        E.dispose();
        return out;
      });
      check('the chunk is solid at its tick although no worker answered (its output never arrived)', r.solid && r.state !== 'ready', JSON.stringify(r));
      check('its collision circles are in: the very ones the generator gives for that cell', r.own > 0 && r.mine && r.near > 0, JSON.stringify(r));
    },
  },
  {
    name: 'gen town: cold numbers (first ring ready at start; the whole square kilometre generated cold, 256 cells)',
    url,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { make } = threedogGenTown;
        const E = make({ saveKey: 'gen-town-cold' });
        E.view.focus.set(0, 0, 0);
        const t0 = performance.now();
        await E.start();
        await __t.until(() => E.gen.readyAt({ x: 0, z: 0 }), 60000);
        const ring = performance.now() - t0, lane = E.gen.describe().lane;
        E.dispose();
        // a fresh engine: no action table, so every instance of the 16 x 16 cells (and the 8 x 8 districts under them) is generated
        const F = make({ saveKey: 'gen-town-whole' });
        await F.start();
        const t1 = performance.now(), cells = [];
        for (let cz = -8; cz < 8; cz++) for (let cx = -8; cx < 8; cx++) cells.push([cx, cz]);
        const outs = await Promise.all(cells.map(c => F.gen.get('buildings', c)));
        const whole = performance.now() - t1, d = F.gen.describe();
        const out = { ring, whole, lane, runs: d.runs, byKind: d.byKind, windows: outs.reduce((n, o) => n + (o.parts.find(p => p.model === 'townWindow')?.m.length ?? 0) / 16, 0), houses: outs.reduce((n, o) => n + o.colliders.length / 3, 0), cores: navigator.hardwareConcurrency };
        F.dispose();
        return out;
      });
      check(`cold start: the first ring (3 x 3 cells) is in the scene ${r.ring.toFixed(0)} ms after start (gen lane on ${r.lane}, ${r.cores} cores)`, r.ring < 30000, JSON.stringify(r));
      check(`cold generation of 256 building cells (${r.runs} instances, ${r.windows} windows) took ${r.whole.toFixed(0)} ms`, r.whole < 120000 && r.windows > 5000, JSON.stringify(r));
    },
  },
];
