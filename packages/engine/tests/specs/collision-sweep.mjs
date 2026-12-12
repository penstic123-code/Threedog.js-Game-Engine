// Zones and auto pickups judge a mover on the segment it travelled this step (core/base/sweep.js), not on the point it ended at.
// A placement (placeAt) and a time skip are not travel: only where the thing ends up is judged.
const SETUP = `   // run in the page: ev() serialises its function, so the shared helpers go in as text

  const P = engine.players.local.character, p0 = { x: P.position.x, y: P.position.y, z: P.position.z };
  const put = (x, z) => { P.root.position.set(x, p0.y, z); };   // a move outside the mover: what a fast body does between two steps, with no placement event
  const step = () => engine.dev.step(1 / 60, { render: false });
  let n = 0;
  const zone = (x, w = 0.2) => {
    const hits = { enter: 0, exit: 0 }, id = 'sweep-zone-' + n++;
    const h = engine.world.add({ id, kind: 'zone', position: [x, p0.y - 2, p0.z], trigger: { shape: 'box', size: [w, 10, 10] } });
    const subs = [engine.events.on('trigger:enter', e => { if (e.zone === id) hits.enter++; }), engine.events.on('trigger:exit', e => { if (e.zone === id) hits.exit++; })];
    return { z: { remove: () => { subs.forEach(x => x.remove()); h.remove(); } }, hits };
  };
  return { P, p0, put, step, zone };
`;
export const specs = [
  {
    name: 'trigger fast mover enters: a thin zone jumped over in one step still fires enter once, then exit',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { P, p0, put, step, zone } = new Function('engine', S)(engine);
        const { z, hits } = zone(p0.x + 30);
        put(p0.x, p0.z); step();           // first sighting
        put(p0.x + 60, p0.z); step();      // 60 m in a step: over the zone
        const afterJump = { ...hits };
        step();
        const out = { afterJump, after: { ...hits } };
        z.remove(); put(p0.x, p0.z); step();
        return out;
      }, SETUP);
      check('enter fired on the step that crossed it, once', r.afterJump.enter === 1, JSON.stringify(r));
      check('exit follows on the next step, no second enter', r.after.enter === 1 && r.after.exit === 1, JSON.stringify(r));
    },
  },
  {
    name: 'teleport through zone no enter: placeAt over a zone is a placement, only the end point counts',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { P, p0, put, step, zone } = new Function('engine', S)(engine);
        const { z, hits } = zone(p0.x + 30);
        put(p0.x, p0.z); step();
        P.placeAt([p0.x + 60, p0.y, p0.z]); step();
        const out = { ...hits };
        z.remove(); P.placeAt([p0.x, p0.y, p0.z]); step();
        return out;
      }, SETUP);
      check('no enter and no exit for a zone the placement skipped over', r.enter === 0 && r.exit === 0, JSON.stringify(r));
    },
  },
  {
    name: 'skip ends inside enters once: a time skip does not sweep the way, the end point is judged once',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { P, p0, put, step, zone } = new Function('engine', S)(engine);
        const between = zone(p0.x + 20), target = zone(p0.x + 40, 4);
        put(p0.x, p0.z); step();
        put(p0.x + 40, p0.z);              // moved while time skipped: passes `between`, ends inside `target`
        await engine.time.skip({ seconds: 5 });
        step(); step(); step();
        const out = { between: { ...between.hits }, target: { ...target.hits } };
        between.z.remove(); target.z.remove(); put(p0.x, p0.z); step();
        return out;
      }, SETUP);
      check('the zone passed during the skip did not fire', r.between.enter === 0, JSON.stringify(r));
      check('the zone it ended in fired enter once', r.target.enter === 1 && r.target.exit === 0, JSON.stringify(r));
    },
  },
  {
    name: 'pickup swept at 120 m/s: an auto pickup the taker crossed in one step is taken, one off the line is not',
    url: '/?cutscene=skip',
    async run({ check, ev }) {
      const r = await ev(async S => {
        const { P, p0, put, step, zone } = new Function('engine', S)(engine);
        const got = [];
        engine.world.define('sweepGift', { parts: { pickup: { give: (e, { pickup }) => { got.push(pickup.id); return 1; } } } });
        engine.ops.allow(() => {
          engine.world.add({ kind: 'sweepGift', position: [p0.x + 30, p0.y, p0.z], id: 'sw-on', pickup: { auto: true } });
          engine.world.add({ kind: 'sweepGift', position: [p0.x + 30, p0.y, p0.z + 9], id: 'sw-off', pickup: { auto: true } });
        });
        put(p0.x, p0.z); step();
        put(p0.x + 62, p0.z); step();     // 120 m/s is 2 m a step: this one is 62 m
        const out = { got: [...got] };
        engine.ops.allow(() => { engine.world.remove('sw-on'); engine.world.remove('sw-off'); }); put(p0.x, p0.z); step();
        return out;
      }, SETUP);
      check('the crossed pickup was taken, the one 9 m off the line was not', r.got.join() === 'sw-on', JSON.stringify(r));
    },
  },
];
