#!/usr/bin/env node
// Maintainer script (lives under engine/tests so it may import the engine by relative path; no index.html, so `threedog test` skips it), not part of `npm test`: can Rapier alone carry walking collision for 10k-30k trees (docs/plans/2026-12-08-api-gameplay-review.md C6 "实测")?
//   node packages/engine/tests/walk-bench/walk-bench.mjs [--trees=10000,30000] [--chars=0,1,20] [--steps=1800] [--paths=100] [--spacing=10]
// Pure Node, no browser: it times only the physics work of one fixed step (60 Hz), the part engine.dev.budget attributes to the 'physics' / 'collider' stages.
//   (a) collision: the Collision module itself (grid + resolve(), what the simple mover calls each step)
//   (b) rapier:    Rapier alone, as characters/movers/rapier.js drives it (kinematic capsule + KinematicCharacterController + world.step()), every tree a resident static cylinder
//   (c) rapier-near: Rapier with only the trees of 64 m chunks within R of any anchor (rigid/sync.js streaming: nearest first, the chunk under an anchor at once), M1 of docs/plans/2026-12-08-collision-nav-design.md
//        --backend=rapier-near [--R=40] [--chars=1,4 = anchors] [--speed=4,20,60] [--per=0 (colliders built per step, 0 = one whole chunk per step as sync.js does today)] [--sub=1 (world.step calls per step)]
//   path:          characters/astar.js findPath over Collision.walkableAt, the A* path of engine.characters.findPath
// Every (trees, chars, backend) cell runs in its own child process so memory numbers do not inherit each other. Prints one JSON line per cell (raw numbers).
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const arg = (k, d) => (process.argv.find(a => a.startsWith(`--${k}=`)) ?? `--${k}=${d}`).split('=')[1];
const self = fileURLToPath(import.meta.url);

if (process.argv.includes('--one')) await one(); else main();

function main() {
  const trees = arg('trees', '10000,30000').split(',').map(Number), chars = arg('chars', '0,1,20').split(',').map(Number);
  const pass = ['steps', 'paths', 'spacing', 'R', 'speed', 'per', 'sub'].map(k => `--${k}=${arg(k, { steps: 1800, paths: 100, spacing: 10, R: 40, speed: 4, per: 0, sub: 1 }[k])}`);
  const cells = [];
  if (arg('backend', '') === 'rapier-near') for (const c of chars) cells.push([`--mode=walk`, `--n=${trees[0]}`, `--chars=${c}`, `--backend=rapier-near`]);   // one group per run: --R= --speed= --per= --sub= take one value each
  else for (const n of trees) { for (const c of chars) for (const b of ['collision', 'rapier']) cells.push([`--mode=walk`, `--n=${n}`, `--chars=${c}`, `--backend=${b}`]); cells.push([`--mode=path`, `--n=${n}`]); }
  for (const cell of cells) {
    const r = spawnSync(process.execPath, ['--max-old-space-size=8192', self, '--one', ...cell, ...pass], { encoding: 'utf8', maxBuffer: 1 << 26 });
    console.log((r.stdout.trim().split('\n').pop()) || `FAILED ${cell.join(' ')}: ${r.stderr.slice(-400)}`);
  }
}

// ---- one cell ----
async function one() {
  const mode = arg('mode', 'walk'), n = +arg('n', 10000), chars = +arg('chars', 1), backend = arg('backend', 'collision'), steps = +arg('steps', 1800), paths = +arg('paths', 100);
  // Deterministic scene: trees on a jittered grid, 1 per sp*sp m2 (default sp = 10: 1 per 100 m2, a thick forest), trunk radius 0.4 m, 6 m tall
  const sp = +arg('spacing', 10), side = Math.sqrt(n) * sp, TR = 0.4, CR = 0.4;
  let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const trees = []; const per = Math.ceil(Math.sqrt(n));
  for (let i = 0; i < n; i++) trees.push({ x: ((i % per) + 0.15 + 0.7 * rnd()) * sp - side / 2, z: (Math.floor(i / per) + 0.15 + 0.7 * rnd()) * sp - side / 2 });
  const rss0 = process.memoryUsage().rss;
  const out = { mode, trees: n, side: Math.round(side) };
  if (mode === 'path') return pathCell(out, trees, TR, CR, paths, rss0);
  out.chars = chars; out.backend = backend;

  // independent penetration oracle: spatial hash of tree centres, never shared with either backend
  const H = new Map(), key = (i, j) => i * 100003 + j;
  for (const t of trees) { const k = key(Math.floor(t.x / 8), Math.floor(t.z / 8)); (H.get(k) ?? H.set(k, []).get(k)).push(t); }
  const deepest = (x, z) => { let d = 0; const i0 = Math.floor(x / 8), j0 = Math.floor(z / 8); for (let i = i0 - 1; i <= i0 + 1; i++) for (let j = j0 - 1; j <= j0 + 1; j++) for (const t of H.get(key(i, j)) ?? []) d = Math.max(d, TR + CR - Math.hypot(x - t.x, z - t.z)); return d; };

  const dt = 1 / 60, speed = +arg('speed', 4), near = backend === 'rapier-near', RN = +arg('R', 40), PER = +arg('per', 0), SUB = +arg('sub', 1);
  const walkers = Array.from({ length: chars }, () => ({ x: (rnd() - 0.5) * 200, y: 0, z: (rnd() - 0.5) * 200, tx: 0, tz: 0, retarget: 0, hist: [], moved: 0, stuck: 0 }));
  // start on a free spot (not inside a trunk)
  for (const w of walkers) while (deepest(w.x, w.z) > 0) { w.x += 1.3; w.z += 0.7; }
  const heading = w => { // the engine's walker asks "where do I want to go", here: a target 60-120 m away, re-picked every 6 s or on arrival
    if (w.retarget-- <= 0 || Math.hypot(w.tx - w.x, w.tz - w.z) < 2) { const a = rnd() * 6.283, d = 60 + 60 * rnd(); w.tx = Math.max(-side / 2 + 5, Math.min(side / 2 - 5, w.x + Math.cos(a) * d)); w.tz = Math.max(-side / 2 + 5, Math.min(side / 2 - 5, w.z + Math.sin(a) * d)); w.retarget = 360; }
    const dx = w.tx - w.x, dz = w.tz - w.z, l = Math.hypot(dx, dz) || 1; return [dx / l * speed * dt, dz / l * speed * dt];
  };

  let build0 = performance.now(), stepFn, freeFn, streamFn;
  if (backend === 'collision') {
    const { Collision } = await import('../../modules/collision/Collision.js');
    const engine = { control: { movement: { slopeRatio: 1, radius: CR, height: 1.8 } }, ground: { has: () => true, height: () => 0, water: () => -Infinity, slope: () => 0 } };
    const col = new Collision(engine);
    for (const t of trees) col.add({ shape: 'circle', position: [t.x, 0, t.z], radius: TR, height: 6, occluder: false });
    out.buildMs = ms(build0);
    stepFn = w => { const [dx, dz] = heading(w); const p = w; p.x += dx; p.z += dz; col.resolve(p, CR); };
  } else {
    const R = (await import('@dimforge/rapier3d-compat')).default; await R.init();
    const world = new R.World({ x: 0, y: -9.81, z: 0 });
    world.createCollider(R.ColliderDesc.cuboid(side, 0.5, side).setTranslation(0, -0.5, 0));
    // the engine builds one cylinder per trunk (rigid/sync.js), same shape here
    if (!near) for (const t of trees) world.createCollider(R.ColliderDesc.cylinder(3, TR).setTranslation(t.x, 3, t.z));
    if (near) { // streamer: 64 m chunks, nearest first, chunk under an anchor (d <= URGENT) at once, drop beyond R + TREE_KEEP, as rigid/sync.js syncTrees
      const CH = 64, URGENT = 4, KEEP = 8, chunks = new Map(), res = new Map();
      for (const t of trees) { const k = Math.floor(t.x / CH) + ',' + Math.floor(t.z / CH); (chunks.get(k) ?? chunks.set(k, { cx: Math.floor(t.x / CH), cz: Math.floor(t.z / CH), trees: [] }).get(k)).trees.push(t); }
      const dist = (c, w) => Math.hypot(Math.max(c.cx * CH - w.x, 0, w.x - (c.cx + 1) * CH), Math.max(c.cz * CH - w.z, 0, w.z - (c.cz + 1) * CH));
      const st = out.stream = { created: 0, removed: 0, createMs: 0, lagMax: 0 };
      const make = (e, n) => { let m = 0; while (m < n && e.next < e.c.trees.length) { const t = e.c.trees[e.next++]; e.cols.push(world.createCollider(R.ColliderDesc.cylinder(3, TR).setTranslation(t.x, 3, t.z))); m++; } return m; };
      streamFn = (unlimited) => {
        const t0 = performance.now(); let made = 0, gone = 0, budget = unlimited ? Infinity : PER, wholeChunks = unlimited ? Infinity : 1;
        const want = [], keep = new Set();
        for (const [k, c] of chunks) { let d = Infinity; for (const w of walkers) d = Math.min(d, dist(c, w)); if (d <= RN + KEEP) keep.add(k); if (d <= RN) want.push({ k, c, d }); }
        want.sort((a, b) => a.d - b.d);
        for (const k of [...res.keys()]) if (!keep.has(k)) { const e = res.get(k); for (const c of e.cols) { world.removeCollider(c, false); gone++; } res.delete(k); }
        let lag = 0;
        for (const { k, c, d } of want) {
          let e = res.get(k); if (!e) res.set(k, e = { c, cols: [], next: 0 });
          if (e.next >= c.trees.length) continue;
          if (d <= URGENT) { made += make(e, Infinity); continue; }
          if (PER === 0 && !unlimited) { if (wholeChunks > 0) { made += make(e, Infinity); wholeChunks--; } else lag += c.trees.length - e.next; }
          else { const m = make(e, budget); made += m; budget -= m; if (e.next < c.trees.length) lag += c.trees.length - e.next; }
        }
        st.created += made; st.removed += gone; st.lagMax = Math.max(st.lagMax, lag);
        const ct = performance.now() - t0; st.createMs += ct; return { made, gone, ms: ct, resident: [...res.values()].reduce((a, e) => a + e.cols.length, 0) };
      };
      streamFn(true);   // chunks around the anchors at start are resident before the clock starts (a loaded game)
      st.created = st.removed = st.createMs = 0;
    }
    out.buildMs = ms(build0);
    const flags = R.QueryFilterFlags.EXCLUDE_DYNAMIC | R.QueryFilterFlags.EXCLUDE_SENSORS;
    for (const w of walkers) { // the NPC setup of movers/rapier.js
      w.body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(w.x, 0, w.z));
      w.col = world.createCollider(R.ColliderDesc.capsule(0.5, CR).setTranslation(0, 0.9, 0), w.body);
      w.ctl = world.createCharacterController(0.02); w.ctl.enableAutostep(0.35, 0.15, false); w.ctl.setMaxSlopeClimbAngle(Math.atan(1)); w.ctl.enableSnapToGround(0.35);
    }
    let t1 = performance.now(); world.step(); out.firstStepMs = ms(t1);   // builds the broad phase of every static collider
    out.worldStepTimes = [];
    stepFn = w => { const [dx, dz] = heading(w); w.ctl.computeColliderMovement(w.col, { x: dx, y: 0, z: dz }, flags); const m = w.ctl.computedMovement(); w.x += m.x; w.y += m.y; w.z += m.z; w.body.setNextKinematicTranslation({ x: w.x, y: w.y, z: w.z });   /* dy 0 while grounded, as movers/rapier.js does */ };
    freeFn = () => { const t = performance.now(); for (let k = 0; k < SUB; k++) world.step(); out.worldStepTimes.push(performance.now() - t); };
  }
  out.sceneMs = ms(build0); out.rssMB = Math.round((process.memoryUsage().rss - rss0) / 1048576);

  const times = [], moveTimes = [], swapTimes = [], resident = []; let swapMade = 0, swapSteps = 0, goneSteps = 0, pen = 0, penMax = 0, ok = true;
  for (let s = 0; s < steps + 120; s++) {
    const t0 = performance.now();
    for (const w of walkers) stepFn(w);
    const sr = streamFn?.(false);   // chunk swap for the new positions, then the step below pays the broad phase for them
    const tm = performance.now() - t0;
    freeFn?.();
    const total = performance.now() - t0;
    if (s >= 120) {   // 2 s warm-up (JIT, first broadphase) not counted
      times.push(total); moveTimes.push(tm);
      if (sr) { resident.push(sr.resident); if (sr.made) { swapTimes.push(total); swapMade += sr.made; swapSteps++; } if (sr.gone) goneSteps++; }
      for (const w of walkers) { const d = deepest(w.x, w.z); if (d > 0.05) { pen++; penMax = Math.max(penMax, d); }
        w.hist.push(w.x, w.z); if (w.hist.length > 240) { const px = w.hist[w.hist.length - 240], pz = w.hist[w.hist.length - 239]; if (Math.hypot(w.x - px, w.z - pz) < 0.5) w.stuck++; } }
    }
  }
  if (near) { out.R = RN; out.speed = speed; out.per = PER; out.sub = SUB; out.residentMedian = q(resident, .5); out.residentMax = Math.max(...resident);
    out.swapSteps = swapSteps; out.swapCreatedPerSwapStepMean = +(swapMade / Math.max(1, swapSteps)).toFixed(1); out.swapRemovedSteps = goneSteps;
    out.swapStepTotal = swapTimes.length ? { medianMs: q(swapTimes, .5), p99Ms: q(swapTimes, .99), maxMs: Math.max(...swapTimes) } : null;
    out.streamCreateMsPerCollider = +(out.stream.createMs / Math.max(1, out.stream.created)).toFixed(5); }
  if (backend !== 'collision') out.worldStepTimes = out.worldStepTimes.slice(120);
  const sum = a => ({ medianMs: q(a, .5), p99Ms: q(a, .99), worst1pctMeanMs: worst(a), maxMs: Math.max(...a) });
  out.fixedStep = sum(times); out.moveOnly = sum(moveTimes); if (out.worldStepTimes) { out.worldStep = sum(out.worldStepTimes); delete out.worldStepTimes; }
  out.penetrationSamples = pen; out.penetrationMaxM = +penMax.toFixed(3);
  out.stuckSamples = walkers.reduce((a, w) => a + w.stuck, 0); out.sampleCount = steps * chars;
  if (process.argv.includes("--debug")) for (const w of walkers) console.error("walker", w.x.toFixed(2), w.z.toFixed(2), "target", w.tx.toFixed(1), w.tz.toFixed(1), "stuck", w.stuck, "nearest", (H.get(key(Math.floor(w.x/8), Math.floor(w.z/8))) ?? []).map(t => Math.hypot(t.x-w.x,t.z-w.z).toFixed(2)).sort()[0]);
  out.pass = pen === 0;   // stuckSamples is informational: a walker aiming straight at a trunk centre stalls until it re-picks its target, in either backend (no steering here)
  console.log(JSON.stringify(out));
}

async function pathCell(out, trees, TR, CR, paths, rss0) {
  const { Collision } = await import('../../modules/collision/Collision.js');
  const { findPath, astarDefaults } = await import('../../modules/characters/astar.js');
  const engine = { control: { movement: { slopeRatio: 1, radius: CR, height: 1.8 } }, ground: { has: () => true, height: () => 0, water: () => -Infinity, slope: () => 0 } };
  const col = new Collision(engine);
  const b0 = performance.now(); for (const t of trees) col.add({ shape: 'circle', position: [t.x, 0, t.z], radius: TR, height: 6, occluder: false }); out.buildMs = ms(b0);
  const half = out.side / 2 - 10; let seed = 777; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
  const free = () => { for (;;) { const x = (rnd() * 2 - 1) * half, z = (rnd() * 2 - 1) * half; if (col.walkableAt(x, z, CR)) return [x, z]; } };
  const walkable = (x, z, y) => col.walkableAt(x, z, CR, y);
  const times = [], lens = []; let found = 0, nulls = 0;
  const d = astarDefaults(CR); out.astar = d;
  for (let i = 0; i < paths; i++) {   // start/goal 60-150 m apart: the distance an NPC errand covers
    const [sx, sz] = free(); let gx, gz; do { [gx, gz] = free(); } while (Math.hypot(gx - sx, gz - sz) < 60 || Math.hypot(gx - sx, gz - sz) > 150);
    const t = performance.now(); const p = findPath(walkable, sx, sz, gx, gz, { radius: CR }); times.push(performance.now() - t);
    if (p) { found++; lens.push(p.length); } else nulls++;
  }
  out.paths = paths; out.found = found; out.noPath = nulls; out.waypointsMedian = q(lens, .5);
  out.findPathMs = { median: q(times, .5), p99: q(times, .99), max: Math.max(...times), total: times.reduce((a, b) => a + b, 0) };
  out.rssMB = Math.round((process.memoryUsage().rss - rss0) / 1048576);
  console.log(JSON.stringify(out));
}

function ms(t) { return +(performance.now() - t).toFixed(1); }
function q(a, p) { const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(4); }
function worst(a) { const s = [...a].sort((x, y) => y - x), k = Math.max(1, Math.ceil(s.length * 0.01)); return +(s.slice(0, k).reduce((x, y) => x + y, 0) / k).toFixed(4); }
