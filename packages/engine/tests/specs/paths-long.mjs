// Long paths (collision step 5): a goal beyond ~100 m goes over the portal graph of 64 m blocks (modules/characters/pathCoarse.js) and answers its first stretches
// as 'partial'; the caller asks again from where the answer ends. Held here: a 5 km way round a ridge, the main-thread cost bounds, terrain edits dropping portal
// blocks, and threads on / off giving the same hops. The contract is the answer, not the step it lands on: with threads on the route is searched in the worker and
// lands when it lands, so tests compare statuses and points, never ticks. Runs in the threads test page (page functions below are plain code the runner serialises).
const PAGE = '/tests/threads/';

// Page side: a halted engine with colliders and characters on flat ground, and a follower that asks again from the end of each answer
const page = () => {
  window.longWorld = async ({ threads = 0, key = 'long', setup } = {}) => {
    const { createEngine, world, colliders, characters, mk } = threedogThreads;
    const E = mk(createEngine, key + threads, { threads });
    E.use(world(), colliders(), characters({ npcs: false }));
    await E.start(); E.dev.halt();
    setup?.(E);
    return E;
  };
  // a wall along z = 0 from x -400 to 400 with a 3 m gap at x 30.5..33.5 and a 12 m one at x 294..306; walk z -150 -> 150 with this radius (the coarse layer's body classes, design section 16)
  window.gapWalk = async (radius, threads) => {
    const E = await longWorld({ threads, key: 'gap' + radius, setup: E => {
      for (const [a, b] of [[-400, 30.5], [33.5, 294], [306, 400]]) E.colliders.add({ shape: 'box', position: [(a + b) / 2, 0, 0], size: [b - a, 6, 2] });
    } });
    const f = await longFollow(E, { x: 32, y: 0, z: -150 }, { x: 32, y: 0, z: 150 }, { opts: radius === undefined ? undefined : { radius }, every: threads ? 1 : 40 });
    E.dispose();
    const pts = f.points, last = pts.at(-1);
    let cross = null;
    for (let i = 1; i < pts.length; i++) if (pts[i - 1].z < 0 && pts[i].z >= 0) cross = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * (0 - pts[i - 1].z) / (pts[i].z - pts[i - 1].z);
    return { last: f.hops.at(-1).status, end: last ? Math.hypot(last.x - 32, last.z - 150) : Infinity, cross, hops: f.hops.map(h => h.status).join(), points: JSON.stringify(pts) };
  };
  window.longLen = pts => { let d = 0; for (let i = 1; i < pts.length; i++) d += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z); return d; };
  window.longStep = (E, n = 1) => { for (let i = 0; i < n; i++) E.dev.step(1 / 60, { render: false, describe: false }); };
  /** Ask, step until answered, ask again from the end of the answer until 'ok' (or no way); { hops, steps, points } */
  // every: steps between two waits for the page's message queue (a worker's reply comes through it; a game frame waits every step, a test may wait less often)
  window.longFollow = async (E, from, to, { max = 300, opts, every = 40 } = {}) => {
    const hops = [], points = []; let at = from, steps = 0;
    for (let k = 0; k < max; k++) {
      let got = null; const s0 = steps; E.characters.findPath(at, to, (path, status) => { got = { path, status }; }, opts);
      while (!got && steps < 30000) { window.longStep(E); steps++; if (steps % every === 0) await new Promise(r => setTimeout(r, 0)); }
      if (!got?.path?.length) { hops.push({ status: got?.status ?? 'unanswered' }); break; }
      hops.push({ status: got.status, n: got.path.length, tick: E.time.tick, took: steps - s0 });
      for (const p of got.path) points.push({ x: +p.x.toFixed(2), z: +p.z.toFixed(2) });
      at = got.path.at(-1);
      if (got.status === 'ok') break;
    }
    return { hops, steps, points };
  };
};
const len = pts => { let d = 0; for (let i = 1; i < pts.length; i++) d += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z); return d; };

export const specs = [
  {
    name: 'paths: long path 5 km crosses ridge -- a goal 5 km off behind a wall with one gap is reached through the gap, in hops of "partial" answers, threads 0 and 2 alike (threads test page)',
    url: PAGE,
    timeout: 300000,
    async run({ check, ev }) {
      await ev(page);
      const [r, w] = await ev(async () => {
        // a ridge along z = 0 from x -1500 to 1500 with a 40 m gap at x 400..440; start 2.5 km south of it, goal 2.5 km north. Threads 0 (graph built and searched here) and 2 (in the worker)
        const one = async threads => {
          const E = await longWorld({ threads, key: 'ridge', setup: E => {
            E.colliders.add({ shape: 'box', position: [-550, 0, 0], size: [1900, 6, 4] });
            E.colliders.add({ shape: 'box', position: [970, 0, 0], size: [1060, 6, 4] });
          } });
          const t0 = performance.now();
          const f = await longFollow(E, { x: 0, y: 0, z: -2500 }, { x: 0, y: 0, z: 2500 }, { every: threads ? 1 : 40 });
          const ms = performance.now() - t0, stats = E.characters._pathStats();
          E.dispose();
          return { ...f, points: f.points, ms: +ms.toFixed(0), blocks: stats.blocks, built: stats.built, first: f.hops[0].took };
        };
        return [await one(0), await one(2)];
      });
      const pts = r.points, last = pts.at(-1);
      let cross = null;
      for (let i = 1; i < pts.length; i++) if (pts[i - 1].z < 0 && pts[i].z >= 0) cross = pts[i - 1].x + (pts[i].x - pts[i - 1].x) * (0 - pts[i - 1].z) / (pts[i].z - pts[i - 1].z);
      const ideal = 2 * Math.hypot(420, 2500), J = JSON.stringify({ hops: r.hops.length, statuses: [...new Set(r.hops.map(h => h.status))], cross, len: +len(pts).toFixed(0), last, steps: r.steps, ms: r.ms, blocks: r.blocks, built: r.built });
      for (const [t, x] of [[0, r], [2, w]]) console.log(`   5 km round a ridge, threads ${t}: first answer after ${x.first} steps; ${x.hops.length} hops, ${x.steps} steps, ${x.ms} ms wall, ${x.built} portal blocks built (threads 2: sampled), path ${len(x.points).toFixed(0)} m (straight round the gap: ${ideal.toFixed(0)} m)`);
      check('the follower reaches the goal: the last answer is ok and ends on it', r.hops.at(-1).status === 'ok' && Math.hypot(last.x, last.z - 2500) < 1.5, J);
      check('every answer on the way is partial (a long way is never one answer)', r.hops.slice(0, -1).every(h => h.status === 'partial') && r.hops.length > 10, J);
      check('the wall is crossed once, through the gap', cross !== null && cross > 395 && cross < 445, J);
      check('the way is no more than 10% longer than straight round the gap', len(pts) < ideal * 1.1, J);
      check('threads 2 (route searched in the worker): the same hops and points (the steps may differ)', JSON.stringify(w.points) === JSON.stringify(r.points) && w.hops.map(h => h.status).join() === r.hops.map(h => h.status).join(), JSON.stringify({ hops: w.hops.length, first: w.first, last: w.points.at(-1) }));
    },
  },
  {
    name: 'paths: path main thread bounded -- every fixed step spends a few slices only, with many far and unreachable asks, on a worker and on none (threads test page)',
    url: PAGE,
    serial: true,   // judges by a measured time (R56)
    async run({ check, ev }) {
      await ev(page);
      const r = await ev(async () => {
        // 60 boxes scattered over 600 m, a walled pocket at (230, 230) inside one block (goal inside: unreachable), asks of every length
        const run = async threads => {
          const E = await longWorld({ threads, key: 'bound', setup: E => {
            let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
            for (let i = 0; i < 60; i++) E.colliders.add({ shape: 'box', position: [(rnd() * 2 - 1) * 300, 0, (rnd() * 2 - 1) * 300], size: [4 + rnd() * 20, 6, 4 + rnd() * 20] });
            for (const [x, z, w, d] of [[230, 215, 30, 2], [230, 245, 30, 2], [215, 230, 2, 32], [245, 230, 2, 32]]) E.colliders.add({ shape: 'box', position: [x, 0, z], size: [w, 6, d] });
          } });
          // what a step costs with no ask at all: the engine's own, so the path system's share is the difference
          const idle = []; for (let s = 0; s < 120; s++) { const t0 = performance.now(); window.longStep(E); idle.push(performance.now() - t0); }
          const answers = [], sent = [];
          const ask = (a, b, tag) => { sent.push(tag); E.characters.findPath(a, b, (path, status) => answers.push({ tag, status, n: path?.length ?? 0 })); };
          let seed = 9; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
          const pt = s => ({ x: (rnd() * 2 - 1) * s, z: (rnd() * 2 - 1) * s });
          for (let i = 0; i < 20; i++) ask(pt(40), pt(40), 'near');
          for (let i = 0; i < 20; i++) ask(pt(280), pt(280), 'far');
          for (let i = 0; i < 6; i++) ask(pt(60), { x: 230 + (rnd() - 0.5) * 8, z: 230 + (rnd() - 0.5) * 8 }, 'pocket');
          const steps = []; let spent = 0;
          for (let s = 0; s < 3000 && answers.length < sent.length; s++) {
            const t0 = performance.now(); window.longStep(E); steps.push(performance.now() - t0); spent = Math.max(spent, E.characters._pathStats().spent);
            if (s % 20 === 0) await new Promise(res => setTimeout(res, 2));
          }
          const by = tag => answers.filter(a => a.tag === tag).map(a => a.status);
          const q = (a, p) => { const c = [...a].sort((x, y) => x - y); return +c[Math.min(c.length - 1, Math.floor(c.length * p))].toFixed(2); };
          const out = { threads, spent, n: sent.length, answered: answers.length, near: by('near'), far: by('far'), pocket: by('pocket'), steps: steps.length, med: q(steps, 0.5), p90: q(steps, 0.9), worst: q(steps, 1), idleMed: q(idle, 0.5), idleP90: q(idle, 0.9), idleWorst: q(idle, 1), left: E.characters._pathStats().queued };
          E.dispose();
          return out;
        };
        return [await run(2), await run(0)];
      });
      const J = JSON.stringify(r);
      for (const x of r) console.log(`   threads ${x.threads}: ${x.n} asks answered in ${x.steps} steps; most slices in a step ${x.spent}; step median ${x.med} ms, p90 ${x.p90}, worst ${x.worst} (the same steps with no ask: ${x.idleMed}, ${x.idleP90}, ${x.idleWorst})`);
      for (const x of r) {
        const t = `threads ${x.threads}`;
        check(`${t}: every ask is answered`, x.answered === x.n && x.left === 0, J);
        check(`${t}: an unreachable goal inside a walled pocket is noPath, not a hang`, x.pocket.every(s => s === 'noPath'), J);
        check(`${t}: far asks answer partial or ok, near ones ok or noPath`, x.far.every(s => s === 'partial' || s === 'ok' || s === 'noPath') && x.near.every(s => s === 'ok' || s === 'noPath'), J);
        // the guarantee is the count (a slice is about a millisecond, the step spends at most 3), checked exactly; the times below are what it comes to, judged by median and p90 because one
        // step of a loaded machine can take 100 ms for no reason of ours (it was 238 ms worst before the work was sliced)
        check(`${t}: no step spends more than 3 slices of path work with 46 asks in flight`, x.spent <= 3, J);
        check(`${t}: the median step costs under 3 ms more than an idle one, p90 under 6 ms more`, x.med - x.idleMed < 3 && x.p90 - x.idleP90 < 6, J);
      }
    },
  },
  {
    name: 'paths: terrain edit drops portals -- ground:change forgets the blocks it touches, and the next long ask goes round the edited ground (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      await ev(page);
      const r = await ev(async () => {
        const E = await longWorld({ key: 'edit' });
        const from = { x: -400, y: 0, z: 0 }, to = { x: 400, y: 0, z: 0 };
        const before = await longFollow(E, from, to);
        const blocksBefore = E.characters._pathStats().blocks;
        // the ground between x -50 and 50 turns too steep to walk for 300 m north and south of the line, and says so
        const steep = (x, z) => Math.abs(x) < 50 && Math.abs(z) < 300;
        E.ground.set({ height: () => 0, slope: (x, z) => steep(x, z) ? 9 : 0, type: () => 'default' });
        E.events.emit('ground:change', { x0: -50, z0: -300, x1: 50, z1: 300 });
        const blocksAfter = E.characters._pathStats().blocks;
        const after = await longFollow(E, from, to);
        // 传送口在 1 m 栅格上取样，测量分辨率是半格：判定区每边内收 0.5 m，角里半格以内的擦边不算进入
        const HALF = 0.5, inside = (x, z) => Math.abs(x) < 50 - HALF && Math.abs(z) < 300 - HALF;
        const enters = after.points.some(p => inside(p.x, p.z)), around = Math.max(...after.points.map(p => Math.abs(p.z)));
        E.dispose();
        return { before: before.hops.at(-1).status, after: after.hops.at(-1).status, blocksBefore, blocksAfter, enters, around, lenBefore: longLen(before.points), lenAfter: longLen(after.points) };
      });
      const J = JSON.stringify(r);
      check('the straight way is open before the edit', r.before === 'ok' && r.lenBefore < 810, J);
      check('the edit drops the portal blocks it covers (and only them)', r.blocksAfter < r.blocksBefore && r.blocksAfter > 0, J);
      check('the next way never enters the edited ground and goes round it', r.after === 'ok' && !r.enters && r.around > 290, J);
    },
  },
  {
    name: 'paths: path threads on off same -- long asks over scattered boxes give the same hops (status and points; the step may differ) with workers and without, across a collider change (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      await ev(page);
      const run = async threads => ev(async threads => {
        const E = await longWorld({ threads, key: 'same', setup: E => {
          let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
          for (let i = 0; i < 80; i++) E.colliders.add({ shape: 'box', position: [(rnd() * 2 - 1) * 500, 0, (rnd() * 2 - 1) * 500], size: [4 + rnd() * 30, 6, 4 + rnd() * 30], rotation: rnd() });
        } });
        let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const log = [];
        for (let k = 0; k < 6; k++) {
          const a = { x: (rnd() * 2 - 1) * 450, z: (rnd() * 2 - 1) * 450 }, b = { x: (rnd() * 2 - 1) * 450, z: (rnd() * 2 - 1) * 450 };
          if (k === 3) E.colliders.add({ shape: 'box', position: [0, 0, 0], size: [60, 6, 60] });   // the walkable state changes between asks
          const f = await longFollow(E, a, b, { max: 60 });
          log.push(JSON.stringify(f.hops.map(({ tick, took, ...h }) => h)), JSON.stringify(f.points));   // tick and took left out: the step an answer lands on is not promised
        }
        const out = { log, size: E.threads.size };
        E.dispose();
        return out;
      }, threads);
      const a = await run(0), b = await run(2);
      check('workers on: the same hops (status, points) as without', a.log.join('\n') === b.log.join('\n') && b.size === 2, JSON.stringify({ same: a.log.join('\n') === b.log.join('\n'), size: b.size, first: a.log.slice(0, 2).join().slice(0, 200) }));
      check('the asks found ways (not all noPath)', a.log.some((l, i) => i % 2 === 0 && /"ok"|"partial"/.test(l)), a.log.join().slice(0, 300));
    },
  },
  {
    name: 'paths: big body avoids narrow gap long path -- a wide body (r 1.5 m) asked 300 m across a wall goes round to the 12 m gap, not the 3 m one beside its line, threads 0 and 2 alike (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      await ev(page);
      const [r, w] = await ev(async () => [await gapWalk(1.5, 0), await gapWalk(1.5, 2)]);
      const J = JSON.stringify({ r: { hops: r.hops, cross: r.cross }, w: { hops: w.hops, cross: w.cross } });
      check('the wide body reaches the goal', r.last === 'ok' && r.end < 2, J);
      check('it crosses the wall at the 12 m gap (x 294..306), never the 3 m one', r.cross > 294 && r.cross < 306, J);
      check('threads 2: the same hops and points (the steps may differ)', w.points === r.points && w.hops === r.hops, J);
    },
  },
  {
    name: 'paths: small body takes narrow gap -- the default body and a 1 m one go through the 3 m gap beside their line (threads test page)',
    url: PAGE,
    async run({ check, ev }) {
      await ev(page);
      const [a, b] = await ev(async () => [await gapWalk(undefined, 0), await gapWalk(1, 0)]);
      const J = JSON.stringify({ a: { hops: a.hops, cross: a.cross }, b: { hops: b.hops, cross: b.cross } });
      check('the default body reaches the goal through the 3 m gap (x 30.5..33.5)', a.last === 'ok' && a.cross > 30.5 && a.cross < 33.5, J);
      check('a 1 m body (2 m wide) fits it too', b.last === 'ok' && b.cross > 30.5 && b.cross < 33.5, J);
    },
  },
];
