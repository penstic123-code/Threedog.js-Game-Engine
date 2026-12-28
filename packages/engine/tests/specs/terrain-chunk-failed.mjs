// A chunk job that always throws is tried again, then reported (terrain:chunkFailed + error 'terrain-chunk-failed'), counted, and never left
// pending; terrain.retry() sends it again. start() is not awaited: the game may never become ready around a broken chunk, and the report must
// come anyway (before, a broken rule left the loading screen waiting without a word).
// Actual terrain, placement, streaming, fixed ticks and release jobs. Only the worker transport is controlled.
async function terrainFixture() {
  const T = await import('three/webgpu');
  const { Commits } = await import('../../core/threads/Commits.js');
  const { Jobs } = await import('../../core/threads/Jobs.js');
  const { ChunkManager } = await import('../../modules/terrain/ChunkManager.js');
  const { Vegetation } = await import('../../modules/vegetation/Vegetation.js');
  const { TerrainDraw } = await import('../../modules/terrain/draw.js');
  const { chunkHandler } = await import('../../modules/terrain/chunkJob.js');
  const sent = [], failed = [], local = chunkHandler();
  const lane = { broadcast: local, size: 1, dispose() {}, run(job) { return new Promise((resolve, reject) => sent.push({ job, resolve, reject })); } };
  const e = { scene: new T.Scene(), ready: true, time: { tick: 0, freeze() {} }, threads: { lane: () => lane }, assets: { onSwap() {} },
    events: { emit() {} }, _runtime: {}, _hookErrors: new Set() };
  const q = e._commits = new Commits(e, { report: (_host, err) => failed.push(err) });
  const jobs = e.jobs = new Jobs(e);
  const m = e.terrain = new ChunkManager(e, { chunkSize: 8, resolution: 2 }, {});
  m.density = 1;
  const plants = new Vegetation(e, {}, { track() {} });
  const draw = material => new TerrainDraw(e, m, { material, effects: false, config: { get: () => ({}) } });
  const tick = t => { e.time.tick = t; q.tick(t); };
  const fill = rings => {
    m._viewChunks = rings;
    m._stream.follow([{ x: 0, z: 0 }], m.chunkSize, rings);
    for (const c of m._want) m._take(local(m._job(c, true, [])));
    m._want = [];
    tick(e.time.tick + 500);
    return m.chunks.get('0,0');
  };
  return { e, q, m, jobs, sent, failed, plants, T, local, draw, tick, fill };
}

export const specs = [
  {
    name: '[guard] terrain: a failed collision fallback can recover once and released terrain leaves no mesh',
    url: '/tests/threads/',
    notRealWebGPU: 'Node chunk jobs, fixed ticks and CPU scene ownership',
    async run({ check }) {
      const { m, e, q, tick, local, failed, jobs, draw, T } = await terrainFixture();
      const open = () => { const c = m._queue(0, 0, '0,0'); c.state = 'pending'; return c; };
      m._stream.centers.push({ cx: 0, cz: 0 });
      const bad = new Error('height'), build = m.generator.buildChunk;
      const miss = c => {
        m.generator.buildChunk = () => { throw bad; };
        try { tick(c.ticket.due); } finally { m.generator.buildChunk = build; }
      };
      const c = open(), result = local(m._job(c, true, []));
      miss(c);
      check('a failed fallback consumes the ticket without publishing collision', failed[0] === bad && !c.solid && !q.pending && !m.chunkCollision(0, 0));
      m._take(result); m._take(result);
      check('the late answer books once and waits for a fixed step', c.state === 'ready' && !c.solid && q.pending === 1);
      tick(e.time.tick + 1);
      check('collision is readable on that step', !!m.chunkCollision(0, 0)?.positions.length && q.stats.applied === 1 && !q.pending);
      m.rebuild();
      const retired = open(), old = local(m._job(retired, true, []));
      miss(retired); m.rebuild();
      const latest = open();
      m._take(old);
      check('a reply after rebuild cannot rebook an old coordinate', !retired.solid && latest.state === 'pending' && q.pending === 1);
      latest.state = 'failed'; m.stats.failed = 1;
      tick(latest.ticket.due);
      check('a reported failed chunk is not solid', !latest.solid && !m.chunkCollision(0, 0) && !q.pending);
      const retry = m.retry();
      m._take(local(m._job(latest, true, []))); tick(e.time.tick + 1);
      check('retry after the deadline restores exactly once', retry === 1 && latest.solid && !!m.chunkCollision(0, 0) && !q.pending);
      const material = new T.MeshBasicMaterial(), view = draw(material);
      let released = 0, borrowed = 0;
      material.addEventListener('dispose', () => borrowed++);
      view.meshes.get(latest).mesh.geometry.addEventListener('dispose', () => released++);
      m._stream.follow([], 8, 1);
      check('the old picture awaits its release job', !m.chunks.size && view.meshes.size === 1 && jobs.pending === 1);
      view.dispose(); jobs.run({ deterministic: true });
      check('removing the draw part first releases the old mesh once and leaves borrowed material alone',
        !e.scene.children.length && !view.meshes.size && released === 1 && !borrowed);
      material.dispose(); m.dispose();
    },
  },
  {
    name: '[guard] terrain: regrowth shares worker capacity and stale vegetation replies cannot retire a new collider',
    url: '/tests/threads/',
    notRealWebGPU: 'Node chunk handler and controlled asynchronous lane',
    async run({ check }) {
      const { m, e, q, sent, jobs, tick, local, fill, plants, failed, T } = await terrainFixture();
      const home = { x: 0, z: 0 }, c = fill(2), count = m.chunks.size;
      const geometry = new T.BoxGeometry(), base = { geometry, rule: { perChunk: 4 } };
      const ready = () => m.readyAt(home, { rings: 0 });
      let peak = 0, total = 0;
      const batch = async () => {
        peak = Math.max(peak, m.inFlight);
        for (const { job, resolve } of sent.splice(0)) { total++; resolve(local(job)); }
        await Promise.resolve(); jobs.run({ deterministic: true }); m._pump();
      };
      const drain = async () => { for (let i = 0; i < 100 && (sent.length || jobs.pending || m._want.length); i++) await batch(); };
      plants.define('oak', base); m._pump();
      plants.define('fir', base); m.density = 0.8; m._pump();
      check('the overlapping changes stay bounded and a base species holds readiness', m.inFlight <= m.maxInFlight && !ready());
      const ground = m._queue(4, 0, '4,0'); m._want.push(ground); m._wantSorted = false;
      await batch();
      check('a new ground job gets a slot before queued regrowth drains', ground.state !== 'queued' && total < count);
      await drain();
      check('stale replies coalesce, both kinds are present, no readiness debt remains',
        peak <= m.maxInFlight && total <= count + m.maxInFlight + 1 && !!c.plants.oak && !!c.plants.fir && ready() && !sent.length && !m.inFlight);
      tick(e.time.tick + 100);
      const near = x => plants.define('post', { geometry, nearOnly: true, positions: [[x, x]], rule: { collider: 0.5, colliderHeight: 2 } });
      const first = near(1);
      m._bookNear(); m._setLevel(c, 0); m._pump();
      const old = sent.shift(), n = q.pending;
      first.remove(); first.remove(); m._pump();
      check('retiring a species clears its tickets without sending empty jobs', n > 0 && !q.pending && !sent.length && !c.near.has('post'));
      const second = near(2);
      m._bookNear(); m._setLevel(c, 0); m._pump();
      const fresh = c.near.get('post');
      old.reject(new Error('retired detail'));
      await Promise.resolve();
      check('a failed old worker cannot cancel the replacement', c.near.get('post') === fresh && !c.detailDone.has('post') && ready());
      m._setLevel(c, 0); m._pump(); await drain();
      check('the replacement is drawn first with collision held', c.plants.post?.n === 1 && !c.colliders.post && ready());
      tick(fresh.ticket.due);
      check('the new collider appears on its original tick', c.colliders.post?.[0] === 2 && fresh.done);
      second.remove(); m._pump(); await drain();
      check('removal after commit leaves no collider or placement request', !c.plants.post && !c.colliders.post && !c.near.has('post') && ready());
      const last = near(3);
      m._bookNear(); m._setLevel(c, 0); m._pump();
      const place = m.generator.place, bad = new Error('placement');
      m.generator.place = () => { throw bad; };
      try { tick(c.near.get('post').ticket.due); } finally { m.generator.place = place; }
      await drain();
      check('a placement after a missed deadline stays held for one fixed step', failed.includes(bad) && !c.colliders.post && q.pending === 1);
      tick(e.time.tick + 1);
      check('the late tree now blocks and the queue is empty', c.colliders.post?.[0] === 3 && !q.pending);
      last.remove();
      geometry.dispose(); plants.detach(); m.dispose();
    },
  },
  {
    name: '[guard] terrain and vegetation reject invalid chunk sizes before streaming',
    url: '/tests/threads/',
    notRealWebGPU: 'Node chunk arithmetic and option checks',
    async run({ check }) {
      const { createTerrain, terrain } = await import('../../modules/terrain/index.js');
      const { vegetation } = await import('../../modules/vegetation/index.js');
      const { GroundChunks } = await import('../../modules/vegetation/groundChunks.js');
      const rejects = f => { try { f(); } catch (err) { return /chunkSize|viewDistance/.test(err.message); } return false; };
      for (const chunkSize of [0, -1, Infinity, NaN, '4', null]) {
        const o = { chunkSize };
        check(`chunkSize ${chunkSize} refused by both factories and the pure terrain generator`,
          rejects(() => terrain(o)) && rejects(() => vegetation(o)) && rejects(() => createTerrain(o)));
      }
      const g = new GroundChunks({}, {}, { chunkSize: 0.5, viewDistance: 2 });
      check('fractional chunks keep the margin in rings', g._viewChunks === 5 && createTerrain({ chunkSize: 0.5 }).CHUNK === 0.5);
      check('a bad live distance leaves the last range in place', rejects(() => { g.viewDistance = Infinity; }) && g.viewDistance === 2 && g._viewChunks === 5);
      g.viewDistance = 1;
      check('a valid change still works, an overflowing range never reaches the loops', g._viewChunks === 3 &&
        rejects(() => terrain({ chunkSize: Number.MIN_VALUE })) && rejects(() => vegetation({ viewDistance: 1e20 })));
    },
  },
  {
    name: '[守] 地形块失败：重试后报告（事件 + 错误码）、计数、不卡在加载中，retry() 重新排队',
    url: '/tests/terrain-edit/index.html',
    expectErrors: /terrain-chunk-failed|terrain chunk|bad rule/,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, terrain } = threedogTerrain;
        const F = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'terrain-failed', threads: false });
        const errs = [], failed = [];
        F.use(terrain({ height: (x, z) => { if (x > 40 && x < 70) throw new Error('bad rule'); return 0; }, viewDistance: 100 }));
        F.events.on('terrain:chunkFailed', d => failed.push(d));
        F.events.on('engine:error', d => errs.push(String(d?.code ?? '') + ' ' + String(d?.message ?? d)));
        F.start().catch(err => errs.push('start ' + String(err?.message ?? err)));
        // headless start runs no loop of its own: step (frame hooks only while loading) until every chunk settled (ready or failed), or give up
        const busy = () => [...F.terrain.chunks.values()].some(c => c.state === 'pending' || c.state === 'queued');
        for (let i = 0; i < 400 && (!failed.length || busy()); i++) { F.dev.step(1 / 60, { describe: false, render: false }); await new Promise(res => setTimeout(res, 0)); }
        const out = {
          failed: failed.length, stat: F.terrain.stats.failed,
          pending: [...F.terrain.chunks.values()].filter(c => c.state === 'pending').length,
          coded: errs.some(s => s.includes('terrain-chunk-failed')), errs: errs.slice(0, 3),
        };
        out.retried = F.terrain.retry();
        out.statAfter = F.terrain.stats.failed;
        // failed again, then walked away from: the count is of failed chunks loaded now, not of every failure so far
        for (let i = 0; i < 400 && (!F.terrain.stats.failed || busy()); i++) { F.dev.step(1 / 60, { describe: false, render: false }); await new Promise(res => setTimeout(res, 0)); }
        out.statAgain = F.terrain.stats.failed;
        F.view.focus.set(4000, 0, 4000); F.dev.step(1 / 60, { describe: false, render: false });
        out.statGone = F.terrain.stats.failed;
        F.dispose();
        return out;
      });
      const s = JSON.stringify(r);
      check('失败的块发出 terrain:chunkFailed 并计数', r.failed > 0 && r.stat > 0, s);
      check('报告带错误码 terrain-chunk-failed', r.coded, s);
      check('没有块卡在 pending', r.pending === 0, s);
      check('retry() 把失败的块重新排队，计数清零', r.retried > 0 && r.statAfter === 0, s);
      check('失败的块被释放后不再计数', r.statAgain > 0 && r.statGone === 0, s);
    },
  },
];
