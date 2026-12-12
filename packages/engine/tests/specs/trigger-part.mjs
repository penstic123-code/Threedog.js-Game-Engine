// The trigger part of world records (modules/triggers): the zone is the record. A11: it moves with the record; A5: its save identity is the record id, not a label and a
// creation order; A4: its cooldown is a saved named timer, so a time skip covers it; a level's trigger_xxx marker becomes a record when the level loads.
// A zone is judged for a walker: a plain world record named in `trigger.who`, so no character or camera is needed.
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'trigger follows record: the zone is centered on its record, moving the record moves the zone (A11)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'trigger-follow');
        E.use(T.world(), T.triggers());
        return E.start().then(() => {
          E.dev.halt();
          const log = [];
          E.events.on('trigger:enter', e => log.push('+' + e.zone));
          E.events.on('trigger:exit', e => log.push('-' + e.zone));
          const step = () => E.dev.step(0.1, { render: false });
          E.ops.allow(() => {
            E.world.add({ id: 'walker', kind: 'thing', position: [0, 0, 0] });
            E.world.add({ id: 'aura', kind: 'thing', position: [300, 0, 300], trigger: { shape: 'sphere', radius: 3, who: ['walker'] } });
          });
          step(); const away = log.splice(0).join();
          E.ops.allow(() => E.world.move('aura', [1, 0, 1])); step(); const onto = log.splice(0).join();
          E.ops.allow(() => E.world.move('aura', [300, 0, 300])); step(); const off = log.splice(0).join();
          const out = { away, onto, off };
          E.dispose();
          return out;
        });
      });
      check('far from the walker: nothing; the record moved onto it: enter; moved away: exit', r.away === '' && r.onto === '+aura' && r.off === '-aura', JSON.stringify(r));
    },
  },
  {
    name: 'trigger key is id: a zone with the same tag added in front does not take another zone\'s saved state (A5)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const build = async front => {
          const E = mk(T.createEngine, 'trigger-key');
          E.use(T.world(), T.triggers());
          await E.start(); E.dev.halt();
          E.ops.allow(() => {
            E.world.add({ id: 'walker', kind: 'thing', position: [0, 0, 0] }, { initial: true });
            // the same label, created before the one that gets used: the old save key ('door', 'door#1') counted creation order and would hand the used state over
            if (front) E.world.add({ id: 'door-front', kind: 'thing', position: [500, 0, 0], trigger: { tag: 'door', once: true, radius: 2, who: ['walker'] } }, { initial: true });
            E.world.add({ id: 'door-a', kind: 'thing', position: [0, 0, 0], trigger: { tag: 'door', once: true, radius: 2, who: ['walker'] } }, { initial: true });
          });
          await E.session.newGame();   // authored after start: part of the new-game state from here on
          return E;
        };
        const E1 = await build(false);
        E1.dev.step(0.1, { render: false });   // door-a fires and is used
        const saved = E1.saves.collect(), used1 = E1.world.get('door-a').trigger.used;
        E1.dispose();
        const E2 = await build(true);
        await E2.saves.apply(saved, 'trigger-key');
        const out = { used1, a: !!E2.world.get('door-a').trigger.used, front: !!E2.world.get('door-front').trigger.used };
        E2.dispose();
        return out;
      });
      check('the used zone comes back used by its id, the same-tag zone in front stays armed', r.used1 === true && r.a === true && r.front === false, JSON.stringify(r));
    },
  },
  {
    name: 'trigger cooldown skip: the cooldown is a named timer, so a time skip past it re-arms the zone (A4)',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk } = threedogThreads, T = threedogThreads.all;
        const E = mk(T.createEngine, 'trigger-cool');
        E.use(T.world(), T.triggers());
        await E.start(); E.dev.halt();
        let enters = 0;
        E.events.on('trigger:enter', () => enters++);
        const step = () => E.dev.step(0.1, { render: false });
        E.ops.allow(() => {
          E.world.add({ id: 'walker', kind: 'thing', position: [0, 0, 0] });
          E.world.add({ id: 'gate', kind: 'thing', position: [0, 0, 0], trigger: { radius: 2, cooldown: 30, who: ['walker'] } });
        });
        step(); const first = enters;
        E.ops.allow(() => E.world.move('walker', [50, 0, 0])); step();
        const left = E.time.left('gate/trigger');
        E.ops.allow(() => E.world.move('walker', [0, 0, 0])); step(); const cooling = enters;
        E.ops.allow(() => E.world.move('walker', [50, 0, 0])); step();
        await E.time.skip({ seconds: 40 });
        const leftAfter = E.time.left('gate/trigger');
        E.ops.allow(() => E.world.move('walker', [0, 0, 0])); step(); const after = enters;
        E.dispose();
        return { first, left, cooling, leftAfter, after };
      });
      check('enter once, cooling after the exit (timer ~30 s), no enter while it runs, none left after the skip, enter again', r.first === 1 && r.left > 25 && r.left <= 30 && r.cooling === 1 && r.leftAfter === 0 && r.after === 2, JSON.stringify(r));
    },
  },
  {
    name: 'trigger from level marker: a trigger_xxx marker becomes the record <level>/trigger_xxx with the tag xxx, and the zone works',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, level } = threedogThreads, T = threedogThreads.all, { THREE } = threedogThreads;
        const E = mk(T.createEngine, 'trigger-marker');
        E.use(T.world(), T.triggers(), level());
        await E.start(); E.dev.halt();
        const g = new THREE.Group(); g.name = 'lv';
        const f = new THREE.Mesh(new THREE.BoxGeometry(40, 0.2, 40), new THREE.MeshBasicMaterial()); f.name = 'ground'; g.add(f);
        const m = new THREE.Object3D(); m.name = 'trigger_door'; m.position.set(5, 1, 5); m.scale.set(2, 1, 2); g.add(m);
        await E.level.load(g);
        const rec = E.world.get('lv/trigger_door'), log = [];
        E.events.on('trigger:enter', e => log.push(e.zone + ':' + e.tag));
        E.ops.allow(() => {
          E.world.add({ id: 'walker', kind: 'thing', position: [5, 1, 5] });
          E.world.set('lv/trigger_door', { trigger: { ...rec.trigger, who: ['walker'] } });
        });
        E.dev.step(0.1, { render: false });
        const out = { kind: rec?.kind, tag: rec?.trigger.tag, shape: rec?.trigger.shape, size: rec?.trigger.size, zone: rec?.zone ?? null, log };
        E.dispose();
        return out;
      });
      check('the marker is a trigger record of the level (box 4 x 2 x 4 from its scale) and entering it says the tag',
        r.kind === 'trigger' && r.tag === 'door' && r.shape === 'box' && r.size?.join() === '4,2,4' && r.log.join() === 'lv/trigger_door:door', JSON.stringify(r));
    },
  },
  {
    name: 'trigger effect data: a record whose onEnter / onExit is effect data runs it; a level-marker zone takes the content tag effect; the record wins over content',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, level } = threedogThreads, T = threedogThreads.all, { THREE } = threedogThreads;
        const E = mk(T.createEngine, 'trigger-effects');
        E.use(T.world(), T.triggers(), level(), T.content());
        await E.start(); E.dev.halt();
        const g = new THREE.Group(); g.name = 'lv';
        const f = new THREE.Mesh(new THREE.BoxGeometry(40, 0.2, 40), new THREE.MeshBasicMaterial()); f.name = 'ground'; g.add(f);
        const m = new THREE.Object3D(); m.name = 'trigger_door'; m.position.set(5, 1, 5); g.add(m);
        await E.level.load(g);   // the marker zone exists before content commits
        await E.content.load({ triggers: { door: { fromLevel: true, onEnter: { setFlag: 'fromContent' }, onExit: { setFlag: 'leftDoor' } }, both: { position: { x: -10, z: -10 }, onEnter: { setFlag: 'contentLost' } } } });
        const flag = f => E.content.test({ flag: f }), out = {};
        E.ops.allow(() => {
          E.world.add({ id: 'walker', kind: 'thing', position: [100, 1, 100] });
          E.world.set('lv/trigger_door', { trigger: { ...E.world.get('lv/trigger_door').trigger, who: ['walker'], radius: 2 } });
          E.world.add({ id: 'rec', kind: 'thing', position: [-10, 1, -10], trigger: { who: ['walker'], radius: 2, tag: 'both', onEnter: { setFlag: 'recordWon' }, onExit: [{ setFlag: 'recLeft' }] } });
          E.world.add({ id: 'rec2', kind: 'thing', position: [30, 1, 30], trigger: { who: ['walker'], radius: 2, tag: 'none', onEnter: 'my.event' } });
        });
        const evs = []; E.events.on('my.event', () => evs.push(1));
        const at = (x, z) => { E.ops.allow(() => E.world.set('walker', { position: [x, 1, z] })); E.dev.step(0.1, { render: false }); };
        at(5, 5); out.marker = flag('fromContent'); at(100, 100); out.markerExit = flag('leftDoor');
        at(-10, -10); out.recordWon = flag('recordWon'); out.contentLost = flag('contentLost'); at(100, 100); out.recLeft = flag('recLeft');
        at(30, 30); out.event = evs.length;
        E.dispose();
        return out;
      });
      check('record effect data runs, the level-marker zone runs the content tag effect, the record beats content, an event name still emits',
        r.marker && r.markerExit && r.recordWon && !r.contentLost && r.recLeft && r.event === 1, JSON.stringify(r));
    },
  },
];
