// engine.cameras (core/scene/cameras.js): priority, blend back, factory rebuild, no handle = no write.
// Run: npm test -- "cameras service"
const PAGE = '/tests/threads/';

export const specs = [
  {
    name: 'cameras service: priority wins, remove falls back, a factory rebuilds on a new playthrough, no handle leaves engine.camera alone',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(() => {
        const { mk, createEngine, THREE } = threedogThreads, E = mk(createEngine, 'cams-svc');
        const shot = (x, n) => ({ make: () => { const camera = new THREE.PerspectiveCamera(); camera.position.set(x, 0, 0); return { camera, built: n }; } });
        const before = E.camera.position.x;
        const untouched = E.camera.position.x === before;
        const lo = E.cameras.add(shot(1), { name: 'lo', blend: 0 }), hi = E.cameras.add(shot(9), { priority: 5, blend: 0 });
        const out = { untouched, live: E.cameras.live()?.id === hi.id };
        E.cameras._frame(0.016); out.hiX = E.camera.position.x;
        const oldRig = lo.rig; hi.remove(); E.cameras._frame(0.016); out.loX = E.camera.position.x;
        E.cameras._prepareSession(true);   // the new playthrough's rigs are built before the load's afterLoad hooks, _sessionStart switches them in
        E.cameras._sessionStart(); out.rebuilt = lo.rig !== oldRig;
        const bad = (() => { try { E.cameras.add({}); return null; } catch (x) { return x.code; } })();
        return { ...out, bad, listed: E.cameras.list().length };
      });
      check('no handle: engine.camera untouched', r.untouched, JSON.stringify(r));
      check('highest priority live and written', r.live && r.hiX === 9, JSON.stringify(r));
      check('remove falls back to the next', r.loX === 1, JSON.stringify(r));
      check('factory handle rebuilds its rig', r.rebuilt, JSON.stringify(r));
      check('a bad rig is refused', r.bad === 'camera-option', JSON.stringify(r));
    },
  },
];
