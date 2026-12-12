// Group D1 (docs/plans/done/research/2026-11-10-health-check-d.md): correctness and error-pointer fixes, one test item each so one throw stops no other.
export const specs = [
  {
    name: '[guard] group D1 item 6: vegetation.plantOf(hit) returns the full VegetationHit and cut takes it',
    url: '/tests/terrain-edit/',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { createEngine, vegetation, colliders, level, THREE } = threedogTerrain;
        const wait = () => new Promise(res => setTimeout(res, 5));
        const E = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'd1-plantof' });
        const root = new THREE.Group(), m = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2)); m.name = 'ground_lawn'; m.userData.groundType = 'lawn'; root.add(m);
        E.use(level({ scene: root }), vegetation({ chunkSize: 16, viewDistance: 43, area: { min: [-20, -20], max: [20, 20] } }), colliders());
        E.vegetation.define('bush', { geometry: new THREE.ConeGeometry(0.5, 1, 5), rule: { perChunk: 30, maxSlope: 1, sink: 0, biomes: { lawn: 1 } } });
        await E.start();
        E.view.focus.set(0, 0, 0); for (let i = 0; i < 300 && E.stream.sources().length && !E.vegetation.host.readyAt({ x: 0, z: 0 }); i++) { E.dev.step(1 / 60); await wait(); } E.dev.step(2.2);
        const H = E.vegetation.host;
        let im = null, c = null;
        for (const k of H.chunks.values()) { const x = E.gfx.vegetation.meshes.get(k)?.ims.bush; if (x && x.count) { im = x; c = k; break; } }
        const out = { found: !!im };
        if (im) {
          const a = im.instanceMatrix.array, i = 0, want = [c.cx * H.chunkSize + a[i * 16 + 12], a[i * 16 + 13], c.cz * H.chunkSize + a[i * 16 + 14]];
          const hit = E.vegetation.plantOf({ object: im, instanceId: i });
          out.keys = hit && Object.keys(hit).sort().join();
          out.same = !!hit && hit.species === 'bush' && hit.cx === c.cx && hit.cz === c.cz && hit.id === im.userData.plants.ids[i] && hit.position.distanceTo(new THREE.Vector3(...want)) < 1e-4;
          const near = E.vegetation.instanceAt({ x: want[0], z: want[2] }, { radius: 0.05 });
          out.likeInstanceAt = !!near && near.id === hit.id && near.cx === hit.cx && near.cz === hit.cz;
          E.vegetation.cut(hit.species, hit.cx, hit.cz, hit.id);
          out.gone = !E.vegetation.instanceAt({ x: want[0], z: want[2] }, { radius: 0.05 });
        }
        out.notVegetation = E.vegetation.plantOf({ object: new THREE.Mesh(), instanceId: 0 });
        E.dispose();
        return out;
      });
      check('plantOf gives { species, cx, cz, id, position } equal to instanceAt, and cut(hit...) fells it',
        r.found && r.keys === 'cx,cz,id,position,species' && r.same && r.likeInstanceAt && r.gone && r.notVegetation === null, JSON.stringify(r));
    },
  },
];
