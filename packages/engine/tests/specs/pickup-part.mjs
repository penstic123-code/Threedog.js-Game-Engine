// The pickup part of a world record (modules/gameplay/pickups.js): the respawn count is the definition, the respawn is a saved timer that runs far away and
// follows time.skip, a give function lives in the kind and works again after a load. Run: npm test -- pickup
export const specs = [
  {
    name: 'pickup respawn restores count: a bag that took part leaves the rest; the respawn brings back the full count, not the remainder',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, I = engine.inventory, who = 'pk-bot', p = engine.players.local.character.position, out = {};
        I.define('pk-bean', { name: 'bean', stack: 3 });
        const bag = I.of(who); bag.capacity = 1;   // an empty bag of one slot of 3: a pickup of 5 fits in part (the player's own bag already holds start items)
        engine.ops.allow(() => { W.add({ id: who, kind: 'bot', position: [p.x + 0.5, p.y, p.z] }, { save: false }); W.add({ id: 'pk-r1', kind: 'pickup', position: [p.x + 0.5, p.y, p.z], pickup: { give: 'pk-bean', count: 5, respawn: 60 } }); });
        const take = () => engine.ops.run('pickup.take', { id: 'pk-r1' }, { actor: who });
        out.first = take().ok; out.left = W.get('pk-r1').pickup.left; out.bag = bag.count('pk-bean');
        bag.change('pk-bean', -3);
        out.second = take().ok; out.gone = W.get('pk-r1').pickup.gone === true; out.timer = engine.time.left('pk-r1/respawn') > 0;
        out.takenTwice = bag.count('pk-bean');
        await engine.time.skip({ seconds: 70 });
        const d = W.get('pk-r1').pickup;
        out.back = { gone: d.gone === true, left: d.left, count: d.count, timer: engine.time.left('pk-r1/respawn') };
        engine.ops.allow(() => { W.remove('pk-r1'); W.remove(who); });
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('the first take puts 3 in the bag and leaves 2 on the ground', r.first && r.bag === 3 && r.left === 2, J);
      check('the second take (the last 2) starts the respawn: gone, with a named timer', r.second && r.gone && r.timer && r.takenTwice === 2, J);
      check('after the time is up it is back with its full count 5 and no remainder (A1)', r.back.gone === false && r.back.left === undefined && r.back.count === 5 && r.back.timer === 0, J);
    },
  },
  {
    name: 'pickup respawn skip: a far pickup respawns on time.skip too (nobody near), and a skip shorter than the time only shortens it',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const W = engine.world, p = engine.players.local.character.position, out = {};
        engine.inventory.define('pk-far', { name: 'far' });
        engine.ops.allow(() => { W.add({ id: 'pk-r2', kind: 'pickup', position: [p.x + 0.5, p.y, p.z], pickup: { give: 'pk-far', respawn: 100 } }); });
        engine.ops.run('pickup.take', { id: 'pk-r2' });
        engine.ops.allow(() => W.move('pk-r2', { x: p.x + 5000, z: p.z }));   // far from every stream source and from the simulation center
        await engine.time.skip({ seconds: 40 });
        out.mid = [W.get('pk-r2').pickup.gone === true, Math.round(engine.time.left('pk-r2/respawn'))];
        await engine.time.skip({ seconds: 70 });
        out.end = [W.get('pk-r2').pickup.gone === true, engine.time.left('pk-r2/respawn')];
        engine.ops.allow(() => W.remove('pk-r2'));
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('a skip shorter than the respawn leaves it gone with 60 s left', r.mid[0] && r.mid[1] === 60, J);
      check('a skip past it brings it back although it is far away', r.end[0] === false && r.end[1] === 0, J);
    },
  },
  {
    name: 'pickup function give after load: the give function lives in the kind, so a pickup from a save is taken again; a bad part is refused at add',
    url: '/tests/net/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, world, pickups } = threedogCoop, out = {};
        const mk = key => { const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: key });
          e.use(world(), pickups({ takers: () => [] })); return e; };
        const got = [];
        const kind = e => e.world.define('gift', { parts: { pickup: { give: (en, { actor, pickup }) => { got.push(actor + ':' + pickup.id); return 1; } } } });
        const a = mk('pkf-a'); kind(a); await a.start();
        a.ops.allow(() => a.world.add({ id: 'pkf-1', kind: 'gift', position: [1, 0, 0], pickup: { radius: 3 } }));
        const data = a.saves.collect(); a.dispose();
        const b = mk('pkf-b'); kind(b); await b.start();
        out.applied = await b.saves.apply(data);
        b.ops.allow(() => b.world.add({ id: 'bot', kind: 'bot', position: [1, 0, 0] }, { save: false }));
        const t = b.ops.run('pickup.take', { id: 'pkf-1' }, { actor: 'bot' });
        out.take = t.ok; out.got = got.join(); out.gone = !b.world.get('pkf-1');
        const refused = f => { try { b.ops.allow(f); return ''; } catch (x) { return x.code ?? x.message; } };
        out.noGive = refused(() => b.world.add({ id: 'pkf-2', kind: 'bot', position: [0, 0, 0], pickup: {} }));
        out.badRadius = refused(() => b.world.add({ id: 'pkf-3', kind: 'gift', position: [0, 0, 0], pickup: { radius: -1 } }));
        out.badKey = refused(() => b.world.add({ id: 'pkf-4', kind: 'gift', position: [0, 0, 0], pickup: { respwan: 5 } }));
        out.kept = !b.world.get('pkf-2') && !b.world.get('pkf-3');
        b.dispose();
        return out;
      });
      const J = JSON.stringify(r);
      check('the pickup came back from the save and the kind\'s give function took it', r.applied && r.take && r.got === 'bot:pkf-1' && r.gone, J);
      check('a pickup with no item and no give function on its kind, a bad radius and an unknown key are refused at add', r.noGive === 'pickup-misuse' && r.badRadius === 'pickup-misuse' && r.badKey && r.kept, J);
    },
  },
];
