// engine.players: one registry of the people playing (input, body, bag, id). The body is a world record; the bag follows the person.
// Cases: players one local, possess boat bag stays (A3), new game resets body (A2), load body gone falls home, two seats two bags, drive owns jump (A7),
// old save without players part. All on the open-world test page (tests/world), whose first player is 'player' with its own character.
export const specs = [
  {
    name: 'players one local: the page has one player, local / get / list agree, its body is its character record and its home',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        const P = engine.players, me = P.local;
        return { n: P.list().length, same: P.get('player') === me && P.list()[0] === me, id: me.id, body: me.body, home: me.home, isChar: me.character === engine.control.characterOf('player') && !!me.character,
          input: me.input === engine.input, pos: engine.control.position() === me.character.position, part: Object.keys(engine.saves.collect().parts.players ?? {}).join() };
      });
      const J = JSON.stringify(r);
      check('one player, found by local, get and list', r.n === 1 && r.same && r.id === 'player', J);
      check('its body and home are the character record, character is that Character', r.body === 'player' && r.home === 'player' && r.isChar && r.input, J);
      check('control.position() is the local player body; the players part holds { body, home }', r.pos && r.part === 'player', J);
    },
  },
  {
    name: 'possess boat bag stays: the bag, the id and ctx.actor stay with the person; the keys, position and camera go to the boat; remove() goes back',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const out = {}, me = engine.players.local, c = me.character, W = engine.world;
        engine.ops.allow(() => W.add({ id: 'boat_1', kind: 'boat', position: { x: c.position.x + 40, y: 0, z: c.position.z } }));
        engine.ops.allow(() => engine.inventory.of().change('fish', 2));
        let steered = 0;
        const h = me.possess('boat_1', { drive: (boat, input, dt) => { steered++; return null; } });
        out.body = me.body; out.character = me.character; out.charHold = engine.control.of(c);
        out.bagOfMe = engine.inventory.of(me).count('fish'); out.bag = engine.inventory.of().count('fish'); out.bagId = engine.inventory.of().id;
        out.boatX = engine.control.position().x - (c.position.x + 40); out.actor = engine.ops.actor;
        engine.dev.step(0.1, { render: false });
        out.noBoatBag = engine.inventory.of('boat_1').count('fish');
        h.remove();
        const earlier = me.possess('boat_1', { drive: () => { steered++; } });
        me.possess(me.home);
        const latest = me.possess('boat_1');
        earlier.remove(); out.ignored = me.body;
        latest.remove(); out.walk = me._drive === null;
        out.back = me.body; out.charHoldBack = engine.control.of(c)?.owner; out.bagBack = engine.inventory.of().count('fish');
        engine.ops.allow(() => { engine.inventory.of().change('fish', -2); W.remove('boat_1'); });
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('possessing a record: body is the boat, there is no character, the old body is released', r.body === 'boat_1' && r.character === null && r.charHold === null, J);
      check('[guard] the bag stays: inventory.of(player), inventory.of().count and the default bag are the same before and on the boat', r.bagOfMe === 2 && r.bag === 2 && r.bagId === 'player' && r.noBoatBag === 0, J);
      check('position and ctx.actor: where the boat is, but the actor is still the person', Math.abs(r.boatX) < 0.01 && r.actor === 'player', J);
      check('a previous ride cannot end a later ride, returning restores the walking drive', r.ignored === 'boat_1' && r.walk, J);
      check('h.remove() goes back to the body before and gives its keys back', r.back === 'player' && r.charHoldBack === 'player-input' && r.bagBack === 2, J);
    },
  },
  {
    name: 'new game resets body: a new game puts every player back in its home body',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const out = {}, me = engine.players.local;
        engine.ops.allow(() => engine.world.add({ id: 'boat_2', kind: 'boat', position: { x: 5, y: 0, z: 5 } }));
        me.possess('boat_2');
        out.on = me.body;
        await engine.session.newGame();
        out.after = me.body; out.char = me.character === engine.control.characterOf('player') && !!me.character; out.hold = engine.control.of(me.character)?.owner;
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('[guard] after newGame the player is in its home body again, with its keys', r.on === 'boat_2' && r.after === 'player' && r.char && r.hold === 'player-input', J);
    },
  },
  {
    name: 'load body gone falls home: a save in a body that no longer exists puts the player in its home and says possess-gone',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const out = {}, me = engine.players.local;
        engine.ops.allow(() => engine.world.add({ id: 'boat_3', kind: 'boat', position: { x: 5, y: 0, z: 5 } }));
        me.possess('boat_3');
        const data = engine.saves.collect();
        out.saved = data.parts.players.player.body;
        data.parts.players.player.body = 'boat_gone';   // the save names a body this game does not have
        const warns = [], warn = console.warn; console.warn = (...a) => { warns.push(a.join(' ')); };
        try { out.ok = await engine.saves.apply(data); } finally { console.warn = warn; }
        out.body = me.body; out.warned = warns.some(w => w.includes('possess-gone'));
        const again = engine.saves.collect(); again.parts.players.player.body = 'boat_3'; await engine.saves.apply(again);
        out.known = me.body;
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('the part saves the body', r.saved === 'boat_3', J);
      check('[guard] a body that is gone: back in the home body, possess-gone reported, the load still succeeds', r.ok === true && r.body === 'player' && r.warned, J);
      check('a body that exists is taken as saved', r.known === 'boat_3', J);
    },
  },
  {
    name: 'two seats two bags: a second player on its own seat has its own id, bag and body; the first is not touched',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const out = {}, I = engine.inventory;
        const seat = engine.input.addSeat({ keys: { jump: 'KeyU' } });
        const two = engine.players.add({ id: 'p2', input: seat, body: { spawn: { x: 3, z: 3 } } });
        out.ids = engine.players.list().map(p => p.id).join(); out.local = engine.players.local.id; out.actors = engine.localActors().join();
        engine.ops.allow(() => { I.of(two).change('gem', 1); I.of('player').change('coin', 3); });
        out.p2 = [I.of(two).count('gem'), I.of(two).count('coin')]; out.p1 = [I.of().count('gem'), I.of().count('coin')];
        out.bodies = [engine.players.get('player').body, two.body]; out.record = engine.world.get('p2')?.kind;
        out.pos = engine.control.position('p2') === two.character.position;
        const first = engine.players.local, previous = first.character;
        for (const body of ['missing-body', { water: 'bad' }]) {
          try { engine.players.add({ id: first.id, body }); }
          catch { out.kept = (out.kept ?? true) && engine.players.local === first && first.character === previous && engine.control.of(previous)?.owner === 'player-input'; }
        }
        try { engine.players.add({ id: 'third', body: { id: 'p2' } }); }
        catch (err) { out.clash = err.code; }
        const next = engine.players.add({ id: first.id, body: first.body });
        out.stillLocal = engine.players.local === next && next.character === previous && two.character != null;
        two.remove(); seat.remove();
        out.afterRemove = [engine.players.list().length, engine.world.get('p2') ?? null, engine.players.local.id];
        engine.ops.allow(() => { I.of('p2').change('gem', -1); I.of('player').change('coin', -3); });
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('a rejected replacement keeps the first player and reusing a body keeps the local seat', r.kept && r.clash === 'player-body' && r.stillLocal, J);
      check('two players, the first stays local; both act as local actors', r.ids === 'player,p2' && r.local === 'player' && r.actors === 'player,p2', J);
      check('[guard] each person has its own bag; the local default bag is the first player\'s', r.p2.join() === '1,0' && r.p1.join() === '0,3', J);
      check('each has its own body record and position', r.bodies.join() === 'player,p2' && r.record === 'player' && r.pos, J);
      check('removing the second takes its body and record with it and leaves the first', r.afterRemove[0] === 1 && r.afterRemove[1] === null && r.afterRemove[2] === 'player', J);
    },
  },
  {
    name: 'drive owns jump: a game drive decides about jumping; the default walking drive jumps on the jump key',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const out = {}, inp = engine.input, step = n => engine.dev.step(n / 60, { render: false, describe: false });
        step(30);
        const press = () => { inp.simulate('jump'); step(6); inp.simulate('jump', false); };
        out.bound = inp.keysOf('jump').length > 0;
        const me = engine.players.local, spawn = me.character.position.clone();
        engine.players.add({ id: 'player', body: { spawn: { x: spawn.x, z: spawn.z } }, drive: () => null });
        step(30);
        const quiet = engine.players.local.character; press(); out.noJump = quiet.grounded;
        engine.players.add({ id: 'player', body: { spawn: { x: spawn.x, z: spawn.z } } });   // the default drive
        step(30);
        const walker = engine.players.local.character; press(); out.jumped = !walker.grounded || walker.vy > 0;
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('[guard] the page binds jump', r.bound, J);
      check('a drive of the game that never jumps keeps the player on the ground (the jump key is the drive\'s to read)', r.noJump === true, J);
      check('the default drive jumps on the jump key', r.jumped === true, J);
    },
  },
  {
    name: 'old save without players part: a save from before players loads and leaves the player in the body it is in',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const out = {}, me = engine.players.local;
        engine.ops.allow(() => engine.world.add({ id: 'boat_4', kind: 'boat', position: { x: 5, y: 0, z: 5 } }));
        const data = engine.saves.collect();
        delete data.parts.players; delete data.versions.players;
        me.possess('boat_4');
        out.ok = await engine.saves.apply(data);
        out.body = me.body;
        me.possess('player');
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('[guard] the old save loads', r.ok === true, J);
      // a quick apply leaves a part the save lacks as it is (session.load gives it the new-game state, core/saves/session.js): either way a body that exists
      check('the part is missing: nothing breaks, the player stays in the body it was in', r.body === 'boat_4' && r.ok, J);
    },
  },
  {
    name: 'late players part: a save loaded before the first players.add keeps its players part and hands it over when the part is defined',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async () => {
        engine.dev.halt();
        const out = {}, P = engine.players, me = P.local;
        engine.ops.allow(() => engine.world.add({ id: 'boat_5', kind: 'boat', position: { x: 9, y: 0, z: 9 } }));
        // the state of a game that adds its first player late: the part is not defined while the save loads
        P._part.remove(); P._part = null;
        const data = engine.saves.collect();
        data.parts.players = { player: { body: 'boat_5', home: 'player' } }; data.versions.players = 1;
        out.ok = await engine.saves.apply(data);
        out.kept = engine.saves.collect().parts.players?.player?.body;   // unattached data rides in later saves
        P._defineSave();   // what the first players.add does
        await new Promise(r => setTimeout(r, 300));   // the late data loads in a turn of its own
        out.body = me.body;
        me.possess('player');
        engine.dev._unhalt();
        return out;
      });
      const J = JSON.stringify(r);
      check('[guard] the save loads while no players part exists', r.ok === true, J);
      check('the players data is kept, not dropped, and the part defined later is handed it: the player is in the saved body', r.kept === 'boat_5' && r.body === 'boat_5', J);
    },
  },
  {
    name: 'players ops-guard: players.add and remove emit no ops-guard warning; raw world.add still warns and players.add inside op can() still throws',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(() => {
        engine.dev.halt();
        const warns = [], orig = console.warn;
        console.warn = (...a) => { warns.push(String(a[0])); };
        const guardWarns = () => warns.filter(w => w.includes('outside a fixed step or an op'));
        let addRemoveWarns = -1, rawWarns = -1, canErr = null, leakedPlayer = false, leakedBody = false;
        try {
          const seat = engine.input.addSeat({ keys: { jump: 'KeyU' } });
          const p = engine.players.add({ id: 'p_guard', input: seat, body: { spawn: { x: 2, z: 2 } } });
          p.remove();
          seat.remove();
          addRemoveWarns = guardWarns().length;

          // Raw world mutation outside fixed/op/allow must still emit ops-guard
          engine.world.add({ id: 'raw_guard_crate', kind: 'crate', position: [0, 0, 0] }, { save: false });
          rawWarns = guardWarns().length - addRemoveWarns;
          engine.ops.allow(() => engine.world.remove('raw_guard_crate'));

          // players.add inside an op can() must still throw canWrote without leaking state
          const h = engine.ops.define('test.canAddPlayer', {
            can: e => { e.players.add({ id: 'p_can', body: { spawn: { x: 4, z: 4 } } }); return true; },
            run() {},
          });
          try { engine.ops.run('test.canAddPlayer'); } catch (err) { canErr = err.message; } finally { h.remove(); }
          leakedPlayer = !!engine.players.get('p_can');
          leakedBody = !!engine.world.get('p_can') || !!engine.control.characterOf('p_can');
        } finally {
          console.warn = orig;
          engine.dev._unhalt();
        }
        return { addRemoveWarns, rawWarns, canErr, leakedPlayer, leakedBody };
      });
      const J = JSON.stringify(r);
      check('[guard] players.add and player.remove after start emit 0 ops-guard warnings', r.addRemoveWarns === 0, J);
      check('[guard] raw engine.world.add outside fixed/op/allow still triggers ops-guard', r.rawWarns === 1, J);
      check('[guard] players.add inside op can() still throws canWrote without leaking player or record',
        /can changed state \(world\.add\)/.test(r.canErr || '') && !r.leakedPlayer && !r.leakedBody, J);
    },
  },
];
