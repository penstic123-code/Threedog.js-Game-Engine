// [guard] A swap is finished when queries can trust it: what feeds a provider has fed it before engine.use returns. And a hold ends only through the handle that took it.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const PAGE = '/tests/threads/';
const levelIndex = readFileSync(fileURLToPath(new URL('../../modules/level/index.js', import.meta.url)), 'utf8');

export const specs = [
  {
    name: '[guard] Provider complete: the line after a replaces sees the level walls; a feeder that fails rolls the swap back and is not counted as done',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, level, colliders, world, THREE } = threedogThreads, out = {};
        const quiet = [console.error, console.warn];
        console.error = console.warn = () => {};
        const g = new THREE.Group(), mat = new THREE.MeshBasicMaterial();
        const floor = new THREE.Mesh(new THREE.BoxGeometry(40, 0.2, 40), mat), wall = new THREE.Mesh(new THREE.BoxGeometry(2, 4, 2), mat);
        floor.name = 'ground'; wall.name = 'col_wall'; wall.position.set(5, 2, 0);
        g.add(floor, wall);
        const E = mk(createEngine, 'pcomplete');
        E.use(colliders(), level({ scene: g }), world());
        await E.start();
        E.dev.step(0.1);
        const wallUp = () => !E.colliders.walkable({ x: 5, z: 0 });
        out.before = wallUp();
        E.use(colliders(), { replaces: 'colliders' });
        out.nextLine = wallUp();
        const boxes = () => E._modules.get('colliders').describe(E).boxes;
        out.once = boxes();
        // frozen, with no step between: one that comes late is complete at once too
        E.time.freeze('pc');
        E.unuse('colliders');
        E.use(colliders());
        out.late = wallUp();
        // a provider that cannot take the walls fails its install: the old one comes back, walls and all
        const bad = colliders();
        const inner = bad.install;
        bad.install = (e, ctx) => { const api = inner.call(bad, e, ctx); api.add = () => { throw new Error('no boxes here'); }; return api; };
        try { E.use(bad, { replaces: 'colliders' }); } catch (err) { out.threw = err.message; }
        out.rolledBack = wallUp() && boxes() === out.once;
        [console.error, console.warn] = quiet;
        return out;
      });
      check('the wall stood before', r.before);
      check('the line after a replaces sees it, with no step between', r.nextLine);
      check('a collision module that comes late while frozen sees it too', r.late);
      check('a provider that refuses the walls fails its use(), naming why', /no boxes here/.test(r.threw ?? ''), r.threw);
      check('after that failure the old one stands with the walls once', r.rolledBack, JSON.stringify(r));
      check('level has no hook that re-feeds walls: the module plan does (no fixed / frame / skip)', !/^\s*(fixed|frame|skip)\(\) \{ addColliders/m.test(levelIndex));
    },
  },
  {
    name: '[guard] Provider complete: an old halt handle leaves a later hold standing',
    url: '/?threedog-headless',
    async run({ check, ev }) {
      const r = await ev(() => {
        const old = engine.dev.halt('pc-halt');
        old.remove();
        const now = engine.dev.halt('pc-halt');
        old.remove();
        const held = engine.dev.halted && engine.mod.get('halt').has('pc-halt');
        now.remove();
        // the same class, for a camera pose
        const first = engine.dev.pose({ position: [0, 5, 5] });
        first.remove();
        const second = engine.dev.pose({ position: [0, 5, 5] });
        first.remove();
        const shown = engine.cameras.live()?.name === 'pose';
        second.remove();
        return { held, free: !engine.mod.get('halt').has('pc-halt'), shown, gone: engine.cameras.live()?.name !== 'pose' };
      });
      check('an old handle does not end the later hold of the same name', r.held);
      check('the later handle ends it', r.free);
      check('an old pose handle leaves a later pose up', r.shown);
      check('the later pose handle ends it', r.gone);
    },
  },
];
