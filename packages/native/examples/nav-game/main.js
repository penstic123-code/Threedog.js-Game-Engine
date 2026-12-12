// Native check game for the navbuild lane (examples/navbuild-check.mjs): a level with a wall that has a narrow and a wide gap, a body size that first appears
// at run time (cut in the build worker), then more colliders than the first obstacle pool holds (the mesh is cut again with twice the room). Prints one JSON line.
//   node bin/run.mjs examples/nav-game --headless --frames 0        (NAV_THREADS=0: no workers, the cut runs on the main thread)
import * as THREE from 'three';
import { createEngine, world, colliders, characters, level, nav } from 'threedog';

const threads = process.env.NAV_THREADS === undefined ? undefined : Number(process.env.NAV_THREADS);
const E = createEngine({ saveKey: 'nav-game', ...(threads === undefined ? {} : { threads }) });
const mat = new THREE.MeshBasicMaterial(), g = new THREE.Group();
// a big floor (Recast's cut is long enough to see) with a wall across z = 0: a 1.2 m gap at x = -10, a 4 m one at x = 10
const floor = new THREE.Mesh(new THREE.PlaneGeometry(240, 240, 120, 120).rotateX(-Math.PI / 2), mat); floor.name = 'floor'; g.add(floor);
for (const [n, a, b] of [['col_a', -120, -10.6], ['col_b', -9.4, 8], ['col_c', 12, 120]]) { const w = new THREE.Mesh(new THREE.BoxGeometry(b - a, 3, 1), mat); w.name = n; w.position.set((a + b) / 2, 1.5, 0); g.add(w); }
E.use(world(), colliders(), characters({ npcs: true }), level({ scene: g }), nav({ agentRadius: 0.8 }));
await E.start();
for (let i = 0; i < 400 && !E.nav.ready; i++) await new Promise(r => setTimeout(r, 50));
const step = () => E.dev.step(1 / 60, { render: false, describe: false });
const sleep = ms => new Promise(r => setTimeout(r, ms));
step();

// the longest gap between two turns of the event loop while `work` runs: a cut on the main thread is one gap as long as the cut
async function gapOf(work) {
  let gap = 0, last = performance.now(), live = true;
  const ping = new MessageChannel();
  ping.port1.onmessage = () => { const t = performance.now(); gap = Math.max(gap, t - last); last = t; if (live) ping.port2.postMessage(0); };
  ping.port2.postMessage(0);
  const out = await work();
  live = false; ping.port1.close(); ping.port2.close();
  return { gapMs: +gap.toFixed(1), ...out };
}

const out = { meshesAtLoad: E.describe().nav.meshes };
const first = await gapOf(async () => {
  const syncBefore = E.nav.findPath([-10, 0, -6], [-10, 0, 6], { radius: 0.2, detailed: true }).status;
  let got = null, frames = 0;
  E.characters.findPath([-10, 0, -6], [-10, 0, 6], (path, status) => { got = { path, status }; }, { radius: 0.2 });
  for (let i = 0; i < 1200 && !got; i++) { step(); frames++; await sleep(1); }
  return { syncBefore, status: got?.status, frames, path: JSON.stringify((got?.path ?? []).map(p => [+p.x.toFixed(3), +p.z.toFixed(3)])) };
});
Object.assign(out, { size: first, syncAfter: E.nav.findPath([-10, 0, -6], [-10, 0, 6], { radius: 0.2, detailed: true }).status, lateBuilds: E.describe().nav.lateBuilds });

// 1200 thin posts in a corner, then a plug across the wide gap: the 1025th obstacle is refused and the pool doubles
const v0 = E.nav.version, cap0 = E.describe().nav.capacity;
for (let i = 0; i < 1200; i++) E.colliders.add({ shape: 'circle', position: [-100 + (i % 40) * 0.6, 0, -100 + Math.floor(i / 40) * 0.4], radius: 0.05 });
E.colliders.add({ shape: 'box', position: [10, 0, 0], size: [5, 3, 1.5] });
const grow = await gapOf(async () => {
  for (let i = 0; i < 1200 && E.nav.version === v0; i++) { step(); await sleep(1); }
  return {};
});
const plugged = E.nav.findPath([10, 0, -6], [10, 0, 6], { detailed: true }).status;
Object.assign(out, { grow: { ...grow, cap0, cap: E.describe().nav.capacity, obstacles: E.describe().nav.obstacles, versionMoved: E.nav.version !== v0, plugged } });
out.workers = E.describe().threads?.lanes?.navbuild?.workers ?? 0;
console.log('nav-game ' + JSON.stringify(out));
await E.dispose();
