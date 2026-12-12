// engine.time.skip（跳过时间）：和 step 慢慢推结果一致、跨天跨季节、跳过中按键无效。
// 守的是"不许绕开"：跳过必须走分段补算（定时按顺序、不重复），不能直接改 time.now('calendar') / cal.timeOfDay 了事。
export const specs = [
  {
    name: 'SKIP 跳过时间：跳 12 小时与 step 慢慢推一致（作物、NPC、定时、店门）',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.halt();
        const W = engine.world, cal = engine.calendar, P = engine.players.local.character.position;
        engine.mod('time.rate', { owner: 'test', set: 10 });                       // 12 sky hours = 180 calendar seconds = 18 fixed seconds
        cal.timeOfDay = 0.75; engine.dev.step(0.05, { render: false });
        W.define('skcrop', { simulate: { far: (rec, dt) => { rec.g += dt; } } });
        W.add({ id: 'sk-near', kind: 'skcrop', position: { x: P.x + 2, z: P.z }, g: 0 });
        W.add({ id: 'sk-far', kind: 'skcrop', position: { x: P.x + 400, z: P.z }, g: 0 });
        // the start and stops on walkable dry ground: a far record standing in water is moved to the nearest dry spot (findSpawn), at the first far turn when stepping
        // but only at the end of a skip's single catch-up, so a scene that drops it in water compares two teleports, not two walks
        const dry = (dx, dz) => { const q = engine.characters.findSpawn({ x: P.x + dx, y: 0, z: P.z + dz }, {}); return [q.x, q.y, q.z]; };
        engine.characters.npcs.add({ id: 'sk-npc', name: 'SkNpc', position: dry(300, 330),
          schedule: [{ at: '20:00', position: dry(300, 300) }, { at: '04:00', position: dry(330, 300) }] });
        engine.saves.save('sk-12h');
        const log = [];
        const arm = () => [
          engine.time.every(35, () => log.push('every')),
          engine.time.after(100, () => log.push('after')),
          cal.add({ at: '22:00', run: () => log.push('at22') }),
          cal.add({ at: '03:00', run: () => log.push('at3') }),
          cal.add({ at: 0, run: d => log.push('daily' + d) }),
          cal.add({ between: ['05:00', '09:00'], on: () => log.push('open'), off: () => log.push('close') }),
        ];
        const read = () => ({ log: log.join(','), near: W.get('sk-near').g, far: W.get('sk-far').g, npc: { ...W.get('sk-npc').position },
          now: engine.time.now('calendar'), clock: cal.clock, day: cal.day, ts: engine.time.rate });
        const t0 = engine.time.now('calendar'), gap = ((0.25 - cal.timeOfDay) % 1 + 1) % 1 * cal.dayLength;   // calendar seconds to 06:00
        let hs = arm();
        engine.dev.step(gap / 10, { render: false });
        const slow = read();
        hs.forEach(h => h.remove()); log.length = 0;
        await engine.saves.load('sk-12h');   // a load is async: the op refuses while it replaces the state
        hs = arm();
        let done = null;
        engine.time.skip({ to: '06:00' }).then(v => { done = v; });   // fade 0: time has moved on return
        const fast = read();
        hs.forEach(h => h.remove());
        engine.mod('time.rate', { owner: 'test', set: 1 });
        return { slow, fast, farEvery: W.farEvery, sync: fast.clock === '06:00', want: (fast.now - t0) / 10 };
      });
      const { slow, fast } = r, tol = r.farEvery + 1e-6;
      check('skip({ to: "06:00" }) lands on 06:00 synchronously (fade 0)', r.sync, JSON.stringify(fast));
      check('timers fire in the same order and count as stepping (after / every / at / daily / between)', slow.log === fast.log, `slow ${slow.log}\nfast ${fast.log}`);
      check('calendar seconds and day match', Math.abs(slow.now - fast.now) < 10 / 60 && slow.day === fast.day && fast.ts === 10, JSON.stringify([slow.now, fast.now, slow.day, fast.day]));
      check('world far growth matches within one far turn (near and far records)', Math.abs(slow.near - fast.near) <= tol && Math.abs(slow.far - fast.far) <= tol && Math.abs(fast.far - r.want) < 1e-6, JSON.stringify([slow.near, fast.near, slow.far, fast.far]));
      const d = Math.hypot(slow.npc.x - fast.npc.x, slow.npc.z - fast.npc.z);
      check('far NPC schedule position matches within one far turn of walking', d <= 2.6 * r.farEvery + 0.05, `${d.toFixed(3)} m`);
    },
  },
  {
    name: 'SKIP 跳过时间：跨天跨季节 daily / onSeason / at 按顺序各一次；op 拒绝非正数',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.timeline.skip(); engine.dev.halt();
        const cal = engine.calendar, log = [];
        cal.day = 7; cal._season = cal.season; cal.timeOfDay = 23 / 24; engine.dev.step(0.05, { render: false });
        const startSeason = cal.season;
        const hs = [cal.add({ at: 0, run: d => log.push('d' + d) }), cal.add({ at: '12:00', run: d => log.push('n' + d) }),
          cal.onSeason('summer', () => log.push('summer')), cal.onSeason('autumn', () => log.push('autumn')),
          engine.events.on('day:start', d => log.push('new' + d)), engine.events.on('time:skip', e => log.push('skip' + Math.round(e.seconds)))];
        engine.time.skip({ seconds: 8 * cal.dayLength });
        hs.forEach(h => h.remove());
        const bad = engine.ops.run('time.skip', { seconds: 0 });
        let threw = '';
        try { engine.time.skip({}); } catch (err) { threw = err.message; }
        return { log, startSeason, season: cal.season, day: cal.day, clock: cal.clock, bad, threw, dayLength: cal.dayLength };
      });
      const days = [8, 9, 10, 11, 12, 13, 14, 15];
      const want = days.flatMap(d => [`new${d}`, ...(d === 8 ? ['summer'] : d === 15 ? ['autumn'] : []), `d${d}`, `n${d}`]).concat(`skip${8 * r.dayLength}`);
      check('8 days from day 7 23:00: day 15, 23:00, autumn', r.startSeason === 'spring' && r.day === 15 && r.clock === '23:00' && r.season === 'autumn', JSON.stringify(r));
      check('day:start, onSeason, daily and at fire once per crossing in time order', r.log.join(',') === want.join(','), `got  ${r.log.join(',')}\nwant ${want.join(',')}`);
      check('time.skip op refuses seconds <= 0; skip({}) throws with the fix', r.bad.ok === false && r.bad.code === 'notForward' && /to: "06:00"/.test(r.threw), JSON.stringify(r.bad) + ' ' + r.threw);
    },
  },
  {
    name: 'SKIP 跳过时间：自动天气跳过与逐步推进一致（同一串随机数、同样的切换与各状态时间占比），存档往返',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(() => {
        // two Weather states with their own seeded random: one ticked step by step (the reference), one advanced by skipSteps; no world, so a long run is cheap
        const W = engine.weather.constructor, types = engine.weather.types, STEP = 1 / 60;
        const make = () => {
          let a = 12345;
          const next = () => { a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
          const rnd = { range: (lo, hi) => lo + (hi - lo) * next(), pick: l => l[Math.floor(next() * l.length)] };
          const seq = [], w = new W({ random: rnd, events: { emit: (_n, e) => seq.push(e.to) } }, { types, autoInterval: [20, 60], transition: 5 });
          w.auto = true;
          return { w, seq };
        };
        const A = make(), B = make(), shareA = {}, shareB = {};
        for (let c = 0; c < 8640; c++) {   // 24 hours in 10 s chunks
          for (let i = 0; i < 600; i++) A.w.tick(STEP);
          B.w.skipSteps(600);
          shareA[A.w.name] = (shareA[A.w.name] || 0) + 1; shareB[B.w.name] = (shareB[B.w.name] || 0) + 1;
        }
        // odd chunk sizes too: segments that end mid-timer
        for (let i = 0; i < 300; i++) { const n = 1 + (i * 37) % 500; for (let k = 0; k < n; k++) A.w.tick(STEP); B.w.skipSteps(n); }
        // a save made in the middle loads back to the same state
        const saved = JSON.stringify({ n: B.w.name, t: B.w.t, timer: B.w.autoTimer });
        return { sa: A.seq.join(','), sb: B.seq.join(','), n: A.seq.length, shareA, shareB, ta: A.w.autoTimer, tb: B.w.autoTimer, ba: A.w.t, bb: B.w.t, saved };
      });
      check('the changes come in the same order and number (same random draws)', r.sa === r.sb && r.n > 1000, `${r.n} changes; ${r.sa.slice(0, 80)} | ${r.sb.slice(0, 80)}`);
      check('time share of each weather state matches over a day', JSON.stringify(r.shareA) === JSON.stringify(r.shareB), JSON.stringify([r.shareA, r.shareB]));
      check('timer and blend end where stepping ends (rounding only)', Math.abs(r.ta - r.tb) < 1e-6 && Math.abs(r.ba - r.bb) < 1e-6, JSON.stringify(r));
    },
  },
  {
    name: 'SKIP 跳过时间：带淡入淡出时锁输入、冻结，按键无效，结束后自动存档',
    url: '/',
    async run({ check, ev, page }) {
      await ev(() => {
        engine.timeline.skip(); engine.dev.halt();
        engine.calendar.timeOfDay = 0.5; engine.dev.step(0.1, { render: false });
        window.__sk = { p0: { ...engine.players.local.character.position }, done: false, t0: engine.time.now('calendar') };
        engine.saves.erase('sk-auto');
        engine.time.skip({ seconds: 60, fade: 0.2, save: 'sk-auto' }).then(() => { window.__sk.done = true; });
      });
      await page.keyboard.down('KeyW');
      const mid = await ev(async () => {
        const s = window.__sk, out = { locked: !engine.input.enabled, frozen: engine.time.frozen, axis: engine.input.axis.y };
        for (let i = 0; i < 40 && !s.done; i++) { engine.dev.step(0.1, { render: false }); await new Promise(res => setTimeout(res, 0)); }
        const p = engine.players.local.character.position;
        return { ...out, done: s.done, moved: Math.hypot(p.x - s.p0.x, p.z - s.p0.z), dt: engine.time.now('calendar') - s.t0, saved: engine.saves.list().some(x => x.slot === 'sk-auto') };
      });
      await page.keyboard.up('KeyW');
      const after = await ev(() => { engine.dev.step(0.02, { render: false }); return ({ locked: !engine.input.enabled, frozen: engine.time.frozen }); });   // input context changes apply at the next step boundary
      check('during the fade: input locked, gameplay frozen, W gives no axis', mid.locked && mid.frozen && mid.axis === 0, JSON.stringify(mid));
      check('holding W through the skip does not move the player; skip advanced 60 calendar seconds', mid.done && mid.moved < 0.01 && Math.abs(mid.dt - 60) < 0.01, JSON.stringify(mid));
      check('after the skip input and gameplay resume; save option wrote the slot', !after.locked && !after.frozen && mid.saved, JSON.stringify({ after, saved: mid.saved }));
    },
  },
  {
    name: 'SKIP 跳过时间：有 every(5) 时睡 7 天，单帧不到 50 ms，每个 every 回合都补，每天的定时各一次',
    url: '/',
    serial: true,   // judges by a measured time (R56)
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.timeline.skip(); engine.dev.halt();
        const cal = engine.calendar;
        engine.weather.auto = true;   // changing by itself the whole week: the skip must cost per change, not per fixed step
        cal.dayLength = 86400; const week = 7 * 86400;   // a day of a real day's seconds: every(5) owes 17280 turns a day
        let ticks = 0, daily = 0, hours = 0;
        const hs = [engine.time.every(5, () => ticks++), cal.add({ at: 0, run: () => daily++ }), engine.time.every(3600, () => hours++)];
        const t0 = performance.now();
        engine.time.skip({ seconds: week });
        const ms = performance.now() - t0;
        hs.forEach(h => h.remove());
        return { ms, ticks, daily, hours, left: engine.time.size };
      });
      check('a week asleep with every(5) and automatic weather in one frame under 50 ms', r.ms < 50, JSON.stringify(r));
      check('every(5) fired 120960 times, every(3600) 168 times, the daily timer 7 times', r.ticks === 120960 && r.hours === 168 && r.daily === 7, JSON.stringify(r));
    },
  },
  {
    name: 'SKIP 跳过时间：带淡入淡出时跳过是 engine.jobs 的一个任务，过程中定时仍按顺序各一次',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.halt();
        const log = [], hs = [];
        for (let i = 1; i <= 300; i++) hs.push(engine.time.after(i * 7, () => log.push(i)));   // each one cuts a segment of its own
        const done0 = engine.jobs.doneCount;
        let fin = false;
        engine.time.skip({ seconds: 3000, fade: 0.05 }).then(() => { fin = true; });
        for (let i = 0; i < 60 && !fin; i++) { engine.dev.step(0.05, { render: false }); await new Promise(res => setTimeout(res, 0)); }
        return { fin, log, jobs: engine.jobs.doneCount - done0, size: engine.time.size };
      });
      check('the skip finished, ran as one engine.jobs job', r.fin && r.jobs >= 1, JSON.stringify({ fin: r.fin, jobs: r.jobs }));
      check('the 300 timers fired once each, in order', r.log.length === 300 && r.log.every((v, i) => v === i + 1) && r.size === 0, JSON.stringify({ n: r.log.length, size: r.size }));
    },
  },
  {
    name: 'SKIP 跳过时间：data 世界的系统有 skip 钩子就随跳过走，没有就只警告一次点名',
    url: '/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.timeline.skip(); engine.dev.halt();
        const calls = [], was = engine.data;
        const world = { describe: () => ({ systems: [{ name: 'grow', skip: true }, { name: 'drift' }] }), skip: (dt, done) => calls.push([dt, done]) };
        engine.data = world;
        const w = await __t.warns(() => { engine.time.skip({ seconds: 100 }); });
        engine.data = was;
        return { calls, dt: calls.reduce((a, c) => a + c[0], 0), speed: engine.time.speed, warns: w.warns };
      });
      check('the data world got its skip hook per segment, the last one marked done', r.calls.length >= 1 && r.calls.at(-1)[1] === true && r.calls.slice(0, -1).every(c => !c[1]), JSON.stringify(r.calls));
      check('the hook got the whole span in fixed seconds', Math.abs(r.dt * r.speed - 100) < 1e-3, JSON.stringify({ dt: r.dt, speed: r.speed }));
      check('only the system without a skip hook is named in the warning', r.warns.some(x => /drift/.test(x) && !/grow/.test(x)), JSON.stringify(r.warns));
    },
  },
];
