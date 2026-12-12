// View distance is declared in metres and the collision lag is seconds: neither moves with the chunk size or the fixed step. A chunk is solid before a
// fast source (a car, 60 m/s) arrives, whatever the chunk size.
import { ringsFor, viewMeters, colliderLagSeconds, colliderLag } from '../../core/stream/chunkStream.js';

const PAGE = { url: '/tests/threads/', timeout: 90000 };
// Runs in the page: a terrain with chunks of `size` m and a 150 m view; a source drives along x at `speed` m/s for 6 s. Returns the steps on which the chunk under
// it had no collision, the rings loaded and the view distance the terrain reports
const DRIVE = `async (size, speed) => {
  const T = threedogThreads.all, E = threedogThreads.mk(T.createEngine, 'view-lag', {});
  // rigid: chunk collision is physics' (terrain keeps a chunk full and gives its collision only within rigid's terrainRing, ChunkManager._physical);
  // with no rigid nothing reads it and a chunk far from the camera stays coarse
  E.use(T.world(), T.terrain({ height: () => 0, chunkSize: size, viewDistance: 150 }), T.colliders(), T.rigid());
  await E.start();
  const pos = { x: 5, y: 0, z: 5 }, src = E.stream.addSource(pos, { physics: true });
  const o = { missing: 0, steps: 0, view: E.terrain.viewDistance, rings: 0 };
  for (let i = 0; i < 360; i++) {
    pos.x += speed / 60; E.dev.step(1 / 60, { render: false, describe: false });
    if (i < 30) continue;   // the first half second is the source's own start (the loading screen waits for its ring)
    o.steps++;
    if (!E.terrain.chunkCollision(Math.floor(pos.x / size), 0)) o.missing++;
  }
  for (const k of E.terrain.chunks.keys()) o.rings = Math.max(o.rings, +k.split(",")[0] - Math.floor(pos.x / size));
  src.remove(); E.dispose(); return o;
}`;

export const specs = [
  {
    name: '[guard] stream view distance and collision lag: metres and seconds, the same for chunks of 32 and 64 m and steps of 1/60 and 1/30',
    ...PAGE,
    async run({ check }) {
      const table = size => ({ engine: { ready: true }, chunkMeters: size });
      for (const size of [32, 64]) {
        const n = ringsFor(150, size), covers = viewMeters(n, size) >= 150 && viewMeters(n - 1, size) < 150;
        check(`150 m of view takes the fewest rings that cover it (chunks of ${size} m)`, covers, `rings ${ringsFor(150, size)}`);
        for (const ring of [2, 3, 5]) {
          const s60 = colliderLag(table(size), ring, 1 / 60) / 60, s30 = colliderLag(table(size), ring, 1 / 30) / 30, want = colliderLagSeconds(ring, size);
          check(`lag of ring ${ring} is ${want.toFixed(2)} s at 60 and 30 steps a second (chunks of ${size} m)`, Math.abs(s60 - want) <= 1 / 60 && Math.abs(s30 - want) <= 1 / 30 && s60 <= want && s30 <= want, `${s60} ${s30} ${want}`);
          check(`a chunk of ring ${ring} is solid before a source at 60 m/s arrives (chunks of ${size} m)`, want * 60 <= Math.max(1, ring - 1) * size + 1e-9, `lag ${want}`);
        }
      }
    },
  },
  {
    name: '[guard] stream view distance and collision lag: the ground under a source driving at 60 m/s is always solid, chunks of 32 and 64 m',
    ...PAGE,
    async run({ check, ev }) {
      for (const size of [32, 64]) {
        const r = await ev(({ c, size }) => new Function('return ' + c)()(size, 60), { c: DRIVE, size });
        check(`chunks of ${size} m: terrain reports the 150 m declared and loads the rings it needs`, r.view === 150 && r.rings <= ringsFor(150, size) + 1, JSON.stringify(r));
        check(`chunks of ${size} m: no step with the chunk under a 60 m/s source lacking collision`, r && r.missing === 0 && r.steps > 300, JSON.stringify(r));
      }
    },
  },
];
