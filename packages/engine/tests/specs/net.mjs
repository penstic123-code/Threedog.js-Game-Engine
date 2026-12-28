// net(): optional co-op multiplayer (modules/net). Same format as the other files here.
// Each case builds a host and two clients (headless engines from tests/coop/coop.js) joined by a manual fakeNetwork, and advances
// network time and fixed steps together. Guard items ("do not bypass"): non-peer ops are refused, the actor comes from the connection,
// owner and rate limits hold for raw messages that skip the client code, and a client writing shared state itself is reported.

// in the page: host + 2 clients; go(ms) advances the wire and every engine in 1/60 s steps
const rig = async (wireOpts = {}) => {
  const { fakeNetwork, makeCoop } = threedogCoop;
  const wire = fakeNetwork({ manual: true, latency: 40, ...wireOpts });
  const H = await makeCoop('host', wire.host());
  const ta = wire.connect(), tb = wire.connect();
  const A = await makeCoop('client', ta), B = await makeCoop('client', tb);
  const go = (ms = 300) => { for (let t = 0; t < ms; t += 1000 / 60) { wire.advance(1000 / 60); for (const e of [H, A, B]) e.dev.step(1 / 60, { render: false }); } };
  const bag = (e, id = 'player') => e.inventory.of(id).list().reduce((o, x) => (o[x.id] = (o[x.id] ?? 0) + x.count, o), {});
  const end = () => { for (const e of [H, A, B]) e.dispose(); };
  go(300);
  return { wire, H, A, B, ta, tb, go, bag, end };
};
const RIG = `const rig = ${rig.toString()};`;
// ev() serializes the function; the rig helper is pasted in front of each body
const inPage = body => new Function(`return (async () => { ${RIG} ${body} })()`);

export const specs = [
  {
    name: '[guard] net: step intervals, stationary resends, delayed snapshots and same-step turns',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { fakeNetwork, createEngine, net, world } = threedogCoop;
        const wire = fakeNetwork({ manual: true, latency: 10 }), host = wire.host(), c = wire.connect();
        const out = { up: [], down: [] };
        out.refused = ['posEvery', 'syncEvery', 'keepAlive'].every(k => {
          try { net({ role: 'host', transport: host, [k]: 1.1 }); return false; }
          catch (e) { return e.code === 'net-option'; }
        });
        let positions = 0;
        host.on('message', m => { if (m.t === 'p') positions++; else if (m.a) out.up.push(m.a.x); });
        c.on('message', m => { if (m.a) out.down.push(m.a.x); });
        wire.advance(10);
        const msg = { a: { x: 1 } };
        c.send(msg); msg.a.x++; host.send(msg, c.id); msg.a.x++;
        c.send(msg); msg.a.x++; host.send(msg, c.id); msg.a.x++;
        wire.advance(10);
        c.close();
        const client = wire.connect();
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'net-steps' });
        try {
          E.use(world(), net({ role: 'client', transport: client, posEvery: 7, interpolate: ['npc'], maxSpeed: 2.5 }));
          await E.start(); E.dev.halt();
          const step = () => { wire.advance(17); E.dev.step(1 / 60, { render: false }); };
          wire.advance(10);   // complete the join before sending the first snapshot
          const records = x => ({ npc: { id: 'npc', kind: 'npc', position: { x, y: 0, z: 0 } },
            me: { id: 'me', kind: 'player', position: { x: 0, y: 0, z: 0 } } });
          host.send({ t: 's', n: 0, you: 'me', every: 3, tick: 1, parts: { world: records(0) } }, client.id);
          step();
          for (const n of [1, 2]) host.send({ t: 'd', n, tick: n + 1, parts: { world: { set: records(n === 1 ? 10 : 0), del: [] } } }, client.id);
          for (let i = 0; i < 190; i++) step();
          return { ...out, positions, x: E.world.get('npc').position.x, diffs: E.net.stats.diffs };
        } finally { E.dispose(); host.close(); }
      });
      check('only whole fixed step intervals are accepted', r.refused, JSON.stringify(r));
      check('both directions deliver the value sent at that instant', r.up.join() === '1,3' && r.down.join() === '2,4', JSON.stringify(r));
      check('a second diff can cancel a glide before it starts', r.diffs === 2 && r.x === 0, JSON.stringify(r));
      check('a stationary player still resends at a seven-step cadence', r.positions === 3, JSON.stringify(r));
    },
  },
  {
    name: '[guard] net: disposing the host engine closes its transport (clients see net:close)',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { wire, H, A, B } = await rig();
        let closes = 0; A.events.on('net:close', () => closes++);
        const before = A.net.connected;
        H.dispose();
        for (let t = 0; t < 400; t += 1000 / 60) { wire.advance(1000 / 60); for (const e of [A, B]) e.dev.step(1 / 60, { render: false }); }
        const out = { before, closes, after: A.net.connected };
        for (const e of [A, B]) e.dispose();
        return out;`));
      check('the client was connected, then hears the host leave', r.before === true && r.closes >= 1 && r.after === false, JSON.stringify(r));
    },
  },
  {
    name: 'net: legal op syncs to everyone, op:result after the diff that contains it',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, go, bag, end } = await rig();
        const actors = [A.net.actor, B.net.actor];
        let atResult = null;
        A.events.on('net:result', x => { atResult = { ...x, apples: A.inventory.of().count('apple') }; });
        const sent = A.ops.run('shop.buy', { item: 'apple' });
        go(400);
        const viaLocal = B.ops.run('ui.quickBuy');
        go(400);
        const out = { actors, sent, atResult, hostGuest: bag(H, A.net.actor), aBag: bag(A), bShop: bag(B, 'shop'), bSeesA: bag(B, A.net.actor),
          aSeesHost: bag(A, 'host'), hist: H.ops.recent('shop.buy').map(h => h.source + '/' + h.actor + '/' + h.ok), pending: A.net.pending.size,
          peers: H.net.peers.map(p => p.actor), viaLocal, bBag: bag(B), avatars: B.world.query({ kind: 'player' }).map(r => r.id).sort() };
        end(); return out;`));
      check('clients get actor ids from the host', r.actors.join() === 'guest-1,guest-2', r.actors.join());
      check('client run returns pending with a seq', r.sent.ok && r.sent.pending && r.sent.seq === 1, JSON.stringify(r.sent));
      check('host ran it as the peer', r.hist.join() === 'net/guest-1/true,net/guest-2/true', r.hist.join());
      check('host state: guest bag has the apple, gold spent', r.hostGuest.apple === 1 && r.hostGuest.gold === 7, JSON.stringify(r.hostGuest));
      check('client A sees its own bag as player', r.aBag.apple === 1 && r.aBag.gold === 7, JSON.stringify(r.aBag));
      check('client B sees the shop and the bag of A', r.bShop.apple === 18 && r.bSeesA.apple === 1, JSON.stringify([r.bShop, r.bSeesA]));
      check('the own bag of the host shows up as host on clients', r.aSeesHost.gold === 20, JSON.stringify(r.aSeesHost));
      check('op:result carries seq and host tick, and arrives after the state', r.atResult?.seq === 1 && r.atResult.ok && r.atResult.tick > 0 && r.atResult.apples === 1, JSON.stringify(r.atResult));
      check('a peer op called inside a local op is still sent to the host', r.viaLocal.ok && r.viaLocal.value?.pending && r.bBag.apple === 1, JSON.stringify([r.viaLocal, r.bBag]));
      check('nothing left pending', r.pending === 0, r.pending);
      check('host lists both peers; avatars are world records', r.peers.join() === 'guest-1,guest-2' && r.avatars.join() === 'guest-1,player', r.avatars.join());
    },
  },
  {
    name: 'net: default deny, forged actor, owner and badArgs [guard]',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, go, bag, end } = await rig();
        const results = [];
        A.events.on('net:result', x => results.push(x.name + ':' + x.code));
        B.events.on('net:result', x => results.push('B ' + x.name + ':' + x.code));
        const local = A.ops.run('cheat.gold', { n: 99 });
        const raw = m => A.net._side.send(m);   // a hacked client: skips the client code and writes messages itself
        raw({ t: 'op', seq: 50, name: 'cheat.gold', args: { n: 99 } });
        raw({ t: 'op', seq: 51, name: 'chest.take', args: { item: 'apple' }, actor: 'player' });
        raw({ t: 'op', seq: 52, name: 'shop.buy', args: { item: 'apple', actor: 'player' } });
        raw({ t: 'op', seq: 53, name: 'no.such', args: {} });
        go(300);
        A.ops.run('plot.claim', { id: 'plot-1' }); go(300);
        B.ops.run('plot.water', { id: 'plot-1' });
        B.net._side.send({ t: 'op', seq: 60, name: 'plot.water', args: { id: 'plot-1' }, actor: 'guest-1' });
        A.ops.run('plot.water', { id: 'plot-1' }); go(300);
        const out = { local, results, hostGold: bag(H).gold, guestGold: bag(H, 'guest-1').gold, hostApples: bag(H).apple ?? 0, guestApples: bag(H, 'guest-1').apple ?? 0,
          plotH: H.world.get('plot-1'), plotA: A.world.get('plot-1'), plotB: B.world.get('plot-1'),
          refused: H.ops.recent('cheat.gold').map(h => h.source + '/' + h.actor + '/' + h.code) };
        end(); return out;`));
      check('client refuses a non-peer op locally', !r.local.ok && r.local.code === 'notAllowed', JSON.stringify(r.local));
      check('host refuses it too when sent raw (logged with the peer actor)', r.results.includes('cheat.gold:notAllowed') && r.refused.join() === 'net/guest-1/notAllowed' && r.guestGold === 10 && r.hostGold === 20, JSON.stringify([r.refused, r.guestGold, r.hostGold]));
      check('a forged actor field is ignored: the item goes to the sender', r.results.includes('chest.take:null') && r.guestApples === 1 && r.hostApples === 0, JSON.stringify([r.guestApples, r.hostApples]));
      check('extra args (actor inside args) are refused as badArgs', r.results.includes('shop.buy:badArgs'), r.results.join());
      check('unknown op names are refused', r.results.includes('no.such:unknownOp'), r.results.join());
      check('owner: someone else cannot water a claimed plot, even claiming to be the owner', r.results.filter(x => x === 'B plot.water:notOwner').length === 2, r.results.join());
      check('owner: the owner can; owner shows as player on the machine of the owner', r.plotH.water === 1 && r.plotH.owner === 'guest-1' && r.plotA.owner === 'player' && r.plotB.owner === 'guest-1' && r.plotB.water === 1, JSON.stringify([r.plotH, r.plotA.owner, r.plotB]));
    },
  },
  {
    name: 'net: per-peer rate limit, client guard reports local writes [guard]',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, go, bag, end } = await rig();
        const reasons = {};
        A.events.on('net:result', x => { reasons[x.code] = (reasons[x.code] || 0) + 1; });
        for (let i = 0; i < 60; i++) A.net._side.send({ t: 'op', seq: 100 + i, name: 'shop.sell', args: { item: 'bread' } });
        go(300);
        const burst = { ...reasons };
        go(1500);
        let later = null;
        A.events.on('net:result', x => { if (x.seq === 999) later = x.code; });
        A.net._side.send({ t: 'op', seq: 999, name: 'shop.sell', args: { item: 'bread' } });
        let bOk = 'none';
        B.events.on('net:result', x => { bOk = x.code; });
        B.ops.run('chest.take', { item: 'apple' });
        go(300);
        // a client writing shared state itself (not through an op) is reported, and the host never hears of it
        const { warns } = await __t.warns(() => {
          const h = A.onFixed(() => { A.inventory.of().change('gold', 500, { silent: true }); h.remove(); });
          A.dev.step(1 / 60, { render: false });
        });
        go(200);
        const out = { burst, later, bOk, warns: warns.filter(w => w.includes('net client changed shared state')), hostSeesA: bag(H, 'guest-1').gold };
        end(); return out;`));
      check('a burst over the limit is cut with rateLimited', r.burst.rateLimited === 40 && r.burst.notEnough === 20, JSON.stringify(r.burst));
      check('tokens refill with host steps', r.later === 'notEnough', r.later);
      check('the limit is per peer (B unaffected)', r.bOk === null, String(r.bOk));
      check('client guard reports a local write to shared state', r.warns.length === 1 && r.warns[0].includes('container.change'), r.warns.join(' | '));
      check('the host state is untouched by it', r.hostSeesA === 10, r.hostSeesA);
    },
  },
  {
    name: 'net: drop and reconnect with the key gets a full snapshot and the same actor',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { wire, H, A, B, ta, go, bag, end } = await rig();
        A.ops.run('shop.buy', { item: 'bread' }); go(300);
        ta.drop(); go(100);
        const away = { peers: H.net.peers.map(p => p.actor), avatar: !!H.world.get('guest-1'), offline: A.ops.run('shop.buy', { item: 'apple' }) };
        B.ops.run('chest.put', { item: 'gold', n: 3 }); go(300);
        A.net.reconnect(wire.connect({ key: ta.key })); go(400);
        const out = { away, actor: A.net.actor, bag: bag(A), chest: bag(A, 'chest'), peers: H.net.peers.map(p => p.actor), snaps: A.net.stats.snapshots, avatar: !!H.world.get('guest-1') };
        end(); return out;`));
      check('host sees the peer leave and removes its avatar', r.away.peers.join() === 'guest-2' && !r.away.avatar, JSON.stringify(r.away));
      check('a disconnected client cannot send', r.away.offline.code === 'offline', JSON.stringify(r.away.offline));
      check('reconnect keeps the actor and the bag', r.actor === 'guest-1' && r.bag.bread === 1 && r.bag.gold === 5, JSON.stringify([r.actor, r.bag]));
      check('reconnect brings changes made while away (full snapshot)', r.chest.gold === 3 && r.snaps === 2, JSON.stringify([r.chest, r.snaps]));
      check('the avatar comes back', r.avatar && r.peers.join() === 'guest-2,guest-1', r.peers.join());
    },
  },
  {
    name: 'net: latency, jitter and loss still end consistent; movement clamped and interpolated',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { wire, H, A, B, go, end } = await rig({ latency: 80, jitter: 60, loss: 0.2, seed: 7 });
        const acts = [['shop.buy', { item: 'apple' }], ['chest.put', { item: 'apple' }], ['chest.take', { item: 'apple' }], ['shop.sell', { item: 'apple' }], ['shop.buy', { item: 'bread' }]];
        for (let i = 0; i < 60; i++) { const [n, a] = acts[i % acts.length]; (i % 2 ? A : B).ops.run(n, { ...a }); go(50); }
        // own movement: A walks 1 m per step; then tries to teleport 1000 m
        for (let i = 0; i < 30; i++) { const h = A.onFixed(() => { const p = A.world.get('player').position; A.world.move('player', { x: p.x + 0.1, z: p.z }); h.remove(); }); go(1000 / 60); }
        wire.loss = 0; go(1500);
        const walked = H.world.get('guest-1').position.x, bSeesA = B.world.get('guest-1').position.x;
        const h = A.onFixed(() => { A.world.move('player', { x: 1000, z: 0 }); h.remove(); }); go(250);
        const jump = H.world.get('guest-1').position.x - walked;
        go(1500);
        const norm = (e, me) => { const sw = id => !me ? id : id === me ? 'player' : id === 'player' ? 'host' : id, out = {};
          for (const [id, c] of e.inventory._containers.map) out[sw(id)] = Object.fromEntries(c.list().map(x => [x.id, x.count]).sort());
          return JSON.stringify(Object.keys(out).sort().map(k => [k, out[k]])); };
        const hostView = me => norm(H, me), recs = e => JSON.stringify([...e.world.records.values()].filter(r => r.kind === 'plot'));
        const out = { a: norm(A, null) === hostView('guest-1'), b: norm(B, null) === hostView('guest-2'), plots: recs(A) === recs(H) && recs(B) === recs(H),
          gaps: A.net.stats.gaps + B.net.stats.gaps, walked, jump, bSeesA, detail: [norm(A, null), hostView('guest-1')] };
        end(); return out;`));
      check('containers match the host on both clients', r.a && r.b, JSON.stringify(r.detail));
      check('world records match', r.plots, '');
      check('loss happened and was recovered with snapshots', r.gaps > 0, r.gaps);
      check('walking reaches the host', Math.abs(r.walked - 3) < 0.01, r.walked);
      check('a teleport is clamped by maxSpeed', r.jump > 0 && r.jump < 10, [r.walked, r.jump].join());
      check('the other client ends where the host has it (interpolated)', Math.abs(r.bSeesA - r.walked) < 1e-6, [r.bSeesA, r.walked].join());
    },
  },
  {
    name: 'net: a save part with scope local never travels (host turns its camera, the client keeps its own); world parts still sync',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, ta, wire, go, end } = await rig();
        // one 'view' part (local) and one 'story' part (world) on every machine, each holding a number
        const st = {};
        for (const [n, e] of [['H', H], ['A', A], ['B', B]]) {
          st[n] = { view: 0, story: 0 };
          e.saves.define('view', { scope: 'local', notAtomic: 'test', initial: { yaw: 0 }, save: () => ({ yaw: st[n].view }), load: d => { st[n].view = d.yaw; } });
          e.saves.define('story', { notAtomic: 'test', initial: { n: 0 }, save: () => ({ n: st[n].story }), load: d => { st[n].story = d.n; } });
        }
        go(300);
        A.saves.providers.get('view'); st.A.view = 7;
        st.H.view = 90; st.H.story = 5; go(500);
        const diff = { aView: st.A.view, bView: st.B.view, aStory: st.A.story, bStory: st.B.story };
        // a full snapshot (reconnect) carries world parts only as well
        st.H.view = 120; st.H.story = 6; A.net.reconnect(wire.connect({ key: ta.key })); go(700);
        const full = { aView: st.A.view, aStory: st.A.story, bView: st.B.view };
        const scopes = Object.fromEntries(['cameras', 'audio', 'music', 'stacks', 'players', 'random', 'level', 'rigid', 'world', 'inventory', 'containers', 'vars', 'view', 'story'].map(k => [k, H.saves.providers.get(k)?.scope ?? null]));
        let bad = null; try { H.saves.define('x', { scope: 'mine', save: () => 1, load: () => {} }); } catch (err) { bad = err.code; }
        end(); return { diff, full, scopes, bad };`));
      check('a local part is not overwritten by a diff', r.diff.aView === 7 && r.diff.bView === 0, JSON.stringify(r.diff));
      check('a world part follows the host in a diff', r.diff.aStory === 5 && r.diff.bStory === 5, JSON.stringify(r.diff));
      check('a full snapshot leaves the local part and brings the world part', r.full.aView === 7 && r.full.bView === 0 && r.full.aStory === 6, JSON.stringify(r.full));
      check('the engine parts are classified', ['cameras', 'audio', 'music', 'stacks', 'players', 'random', 'level', 'rigid', 'view'].every(k => r.scopes[k] === 'local' || r.scopes[k] === null) && r.scopes.cameras === 'local' && r.scopes.audio === 'local' && r.scopes.world === 'world' && r.scopes.vars === 'world' && r.scopes.story === 'world', JSON.stringify(r.scopes));
      check('a bad scope is refused', r.bad === 'module-params', r.bad);
    },
  },
  {
    name: 'net: a save loaded on the host puts every client in the loaded state, its own avatar included',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, go, end } = await rig();
        H.saves.save('net-load');
        // A walks 5 m away after the save; the host and B follow
        for (let i = 0; i < 20; i++) { const h = A.onFixed(() => { const p = A.world.get('player').position; A.world.move('player', { x: p.x + 0.25, z: p.z }); h.remove(); }); go(1000 / 60); }
        go(500);
        const walked = { a: A.world.get('player').position.x, h: H.world.get('guest-1').position.x };
        await H.saves.load('net-load');
        const spawn = H.world.get('guest-1').position.x;   // not saved: the host gives the guest its spawn again
        go(1000);
        const out = { walked, spawn, a: A.world.get('player').position.x, h: H.world.get('guest-1').position.x, b: B.world.get('guest-1').position.x };
        end(); return out;`));
      check('A walked away before the load', Math.abs(r.walked.a - 5) < 1e-6 && Math.abs(r.walked.h - 5) < 1e-6, JSON.stringify(r.walked));
      check('after the load the client stands where the host put it, and stays there', r.a === r.spawn && r.h === r.spawn && r.b === r.spawn, JSON.stringify(r));
    },
  },
  {
    name: '[guard] net: the host losing its transport removes every peer and reports connected false',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { H, A, B, go, end } = await rig();
        const seen = []; H.events.on('net:leave', x => seen.push('leave ' + x.actor)); H.events.on('net:close', () => seen.push('close'));
        const before = { connected: H.net.connected, peers: H.net.peers.length };
        H.net._side.t.drop();   // the relay link died (heartbeat timeout or a dropped socket): no leave per peer, one close
        go(300);
        const out = { before, connected: H.net.connected, peers: H.net.peers.length, avatars: H.world.query({ kind: 'player' }).map(r => r.id).sort(),
          holds: ['guest-1', 'guest-2'].filter(id => H.control.has(id, 'net')), seen: [...seen], clients: [A.net.connected, B.net.connected] };
        end(); return out;`));
      check('connected before', r.before.connected === true && r.before.peers === 2, JSON.stringify(r.before));
      check('no peers, no guest records or holds left', r.peers === 0 && r.avatars.join() === '' && r.holds.length === 0, JSON.stringify(r));
      check('connected is false and the game heard net:leave per peer, then net:close', r.connected === false && r.seen.join() === 'leave guest-1,leave guest-2,close', JSON.stringify(r));
      check('the clients were closed too', r.clients.join() === 'false,false', r.clients.join());
    },
  },
  {
    name: 'net: a record whose kind changes on the host is recreated on clients, in diffs and in full snapshots',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { wire, H, A, B, tb, go, end } = await rig();
        const swap = (id, kind) => H.ops.allow(() => { const { position } = H.world.get(id); H.world.remove(id); H.world.add({ id, kind, position: { ...position } }, { save: false }); });
        H.ops.allow(() => H.world.add({ id: 'mob', kind: 'npc', position: [2, 0, 0], hp: 3 }, { save: false }));
        go(300);
        const start = { kind: A.world.get('mob')?.kind, held: A.control.has('mob', 'net') };
        swap('mob', 'plot');   // remove + add between two diffs: one set of the final record
        go(300);
        const diff = { kind: A.world.get('mob')?.kind, hp: A.world.get('mob')?.hp, held: A.control.has('mob', 'net') };
        swap('plot-2', 'npc');
        go(300);
        const back = { kind: A.world.get('plot-2')?.kind, held: A.control.has('plot-2', 'net') };
        // B is away while the kind changes: the reconnect snapshot carries it
        tb.drop(); go(100);
        swap('plot-1', 'npc');
        B.net.reconnect(wire.connect({ key: tb.key })); go(500);
        const full = { kind: B.world.get('plot-1')?.kind, held: B.control.has('plot-1', 'net') };
        end(); return { start, diff, back, full };`));
      check('a mirrored npc is held by net', r.start.kind === 'npc' && r.start.held, JSON.stringify(r.start));
      check('kind change in a diff: the new kind, no old fields, the hold released', r.diff.kind === 'plot' && r.diff.hp === undefined && !r.diff.held, JSON.stringify(r.diff));
      check('a record that becomes an npc is held', r.back.kind === 'npc' && r.back.held, JSON.stringify(r.back));
      check('kind change in a full snapshot', r.full.kind === 'npc' && r.full.held, JSON.stringify(r.full));
    },
  },
  {
    name: '[guard] net: messages queued on a client when its link drops are discarded; requests need a live link',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(inPage(`
        const { wire, H, A, B, ta, go, end } = await rig();
        const results = []; A.events.on('net:result', x => results.push(x.seq + ':' + x.code));
        const others = () => { wire.advance(1000 / 60); for (const e of [H, B]) e.dev.step(1 / 60, { render: false }); };
        const sent = A.ops.run('shop.buy', { item: 'apple' });
        A.net._side.send({ t: 'resync' });
        const inbox = () => A.net._side.inbox.map(m => m.t);
        for (let i = 0; i < 60 && !(inbox().includes('r') && inbox().includes('s')); i++) others();   // the answer and a snapshot arrive, A has not stepped yet
        const queued = inbox();
        ta.drop();
        go(300);
        const out = { sent: sent.seq, queued, results, connected: A.net.connected, synced: A.net._side.synced, offline: A.ops.run('shop.buy', { item: 'apple' }), pending: A.net.pending.size };
        end(); return out;`));
      check('a result and a snapshot were waiting in the inbox', r.queued.includes('r') && r.queued.includes('s'), JSON.stringify(r.queued));
      check('the request completed once, as offline', r.results.join() === r.sent + ':offline', JSON.stringify(r.results));
      check('the stale snapshot did not make the client synced', r.connected === false && r.synced === false, JSON.stringify(r));
      check('a request while offline is refused and nothing is left pending', r.offline.code === 'offline' && r.pending === 0, JSON.stringify([r.offline, r.pending]));
    },
  },
];
