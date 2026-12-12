// engine.ground is one facade for the engine's life; the provider behind it changes. Everything that copies the ground (vegetation chunks, painted grid tiles, the
// boxes rigid stands on the ground, the path system's fine raster) must notice a new provider even when neither provider has a staticVersion: ground.revision()
// counts provider changes, and every copy follows it. Run: threedog test "ground revision"
const J = JSON.stringify;

export const specs = [
  {
    name: 'ground revision: a second provider without staticVersion rebuilds vegetation chunks, grid tiles, rigid standing boxes and the path raster (threads test page)',
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { mk, createEngine, all: T, THREE } = threedogThreads, out = {};
        const E = mk(createEngine, 'ground-rev', { threads: 0 });
        E.use(T.world(), T.colliders(), T.rigid(), T.characters({ npcs: false }), T.vegetation({ chunkSize: 16, viewDistance: 27 }), T.grids());
        // two providers with different heights and no staticVersion: only the count of provider changes tells them apart
        const A = { height: () => 2, slope: () => 0, type: () => 'lawn' }, B = { height: () => 7, slope: () => 0, type: () => 'lawn' };
        E.ground.set(A);
        E.vegetation.define('post', { geometry: new THREE.ConeGeometry(0.4, 1, 4), positions: [[3, 4]], rule: { sink: 0 } });
        await E.start(); E.dev.halt();
        const step = async n => { for (let i = 0; i < n; i++) { E.dev.step(1 / 60, { render: false, describe: false }); await new Promise(res => setTimeout(res, 1)); } };
        const g = E.grids.add('rev', { cell: 1, origin: [20, 20], size: [3, 3] });
        g.layer('soil', { tiles: { color: () => 0x886644 } }).set([1, 1], { tilled: true });
        const tileY = () => E.scene.getObjectByName('grid:rev.soil[0,0]')?.geometry.attributes.position.getY(0);
        E.colliders.add({ shape: 'box', position: { x: 5, z: -5 }, size: [2, 6, 2] });
        const boxY = () => { for (const [o, c] of E.rigid._onGround) if (o.x === 5) return c.translation().y; return null; };
        // a short path (fine A*, threads 0) round a box: its corner point takes its height from the fine raster's cached tiles
        E.colliders.add({ shape: 'box', position: { x: 0, z: 0 }, size: [6, 6, 6] });
        const path = async () => {
          let got = null; E.characters.findPath({ x: -8, y: E.ground.height(-8, -8), z: -8 }, { x: 8, y: E.ground.height(8, 8), z: 8 }, p => { got = p ?? []; });
          for (let i = 0; i < 60 && !got; i++) await step(1);
          return got && got.length > 2 ? +got[1].y.toFixed(2) : null;
        };
        await step(10);
        const rev0 = E.ground.revision?.(), gen0 = E.vegetation.host.gen;
        out.a = { tile: tileY(), box: boxY(), path: await path() };
        E.ground.set(B);
        await step(10);
        out.b = { tile: tileY(), box: boxY(), path: await path() };
        out.rev = { before: rev0, after: E.ground.revision?.() };
        out.gen = { before: gen0, after: E.vegetation.host.gen };
        E.dispose();
        return out;
      });
      check('the setup was real: on ground A the tile, the box and the path stood at 2', Math.abs(r.a.tile - 2.03) < 0.01 && Math.abs(r.a.box - 5) < 0.01 && r.a.path === 2, J(r));
      check('ground.revision() changes with the provider', r.rev.before !== undefined && r.rev.after !== r.rev.before, J(r));
      check('vegetation chunks are placed again on the new ground', r.gen.after > r.gen.before, J(r));
      check('painted grid tiles redraw at the new height', Math.abs(r.b.tile - 7.03) < 0.01, J(r));
      check('rigid stands its world boxes on the new ground', Math.abs(r.b.box - 10) < 0.01, J(r));
      check('the path raster no longer answers the old ground', r.b.path === 7, J(r));
    },
  },
];
