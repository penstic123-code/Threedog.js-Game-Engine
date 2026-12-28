#!/usr/bin/env node
// The default lightmap directory on native: a game whose public/light/main/manifest.json exists (where `threedog bake lightmap` writes without --scene) gets it mounted
// by itself at start(), with no lightmap option, as the browser build does; a game without one asks for nothing and mounts nothing. Also: a baked mesh the game takes out
// of the scene is let go by the move check (no reference kept).
// The directory is the committed analytic fixture (engine/public/fixtures/lightmap/quads/) copied into a scratch game folder (devRoot): no bake, no ray tracing needed.
//   node examples/lightmap-auto-check.mjs
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { join, resolve } from 'node:path';
import { cpSync, mkdirSync } from 'node:fs';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';

isolateTestSession();
const HERE = import.meta.dirname, OUT = tempProject('3dog-lmauto-'), FIXTURE = resolve(HERE, '../../engine/public/fixtures/lightmap/quads');
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { QUADS, quadGeometry, ALBEDO } = await import('../../engine/tests/fixtures/lightmap/scene.mjs');
const { DEFAULT_DIR } = await import('../../engine/render/lightmapFormat.js');
const fails = [];
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) fails.push(msg); };

const baked = join(OUT, 'baked'), bare = join(OUT, 'bare');
cpSync(FIXTURE, join(baked, 'public', DEFAULT_DIR), { recursive: true });
mkdirSync(bare, { recursive: true });

async function run(devRoot) {
  const engine = createEngine({ tools: true, title: 'lightmap-auto', name: 'lightmap-auto-check', width: 64, height: 64, headless: true, picture: false, devRoot,
    quality: { preset: 'low', rt: false, exposure: { ev100: exposureToEv100(1) } } });
  const geometry = quadGeometry(THREE), material = new THREE.MeshLambertMaterial({ color: new THREE.Color(ALBEDO, ALBEDO, ALBEDO) });
  for (const q of QUADS) { const m = new THREE.Mesh(geometry, material); m.name = q.name; m.position.set(q.x, 0, q.z); m.userData.static = true; engine.add(m); }
  await engine.start();
  await engine._lightmap?.whenReady;
  for (let f = 0; f < 4; f++) await engine.dev.step(1 / 60);
  const out = { has: engine.host.hasFile(DEFAULT_DIR + 'manifest.json'), lm: engine.describe().render.lightmap ?? null, mounted: !!engine._lightmap };
  if (out.mounted) {   // a baked mesh taken out of the scene is let go by the move check within a round (11 meshes, 4 a frame)
    const set = engine._lightmap, quad = engine.scene.getObjectByName('rep0'); quad.removeFromParent();
    for (let f = 0; f < 8; f++) await engine.dev.step(1 / 60);
    out.letGo = { entries: set._entries.size, ring: set._ring.length, onPage: set._onPage.flat().length, held: set._entries.has(quad) || set._ring.includes(quad) || set._onPage.some(l => l.includes(quad)) };
  }
  await engine.dispose?.();
  return out;
}

const a = await run(baked);
check(a.has && a.mounted && a.lm?.meshes === 11 && a.lm.loaded === 2 && a.lm.fallback === 0,
  `public/${DEFAULT_DIR} present: mounted at start without a lightmap option, ${JSON.stringify(a.lm && { meshes: a.lm.meshes, loaded: a.lm.loaded, fallback: a.lm.fallback })}`);
check(a.letGo && !a.letGo.held && a.letGo.entries === 10 && a.letGo.ring === 10 && a.letGo.onPage === 10, `a baked mesh removed from the scene is let go: ${JSON.stringify(a.letGo)}`);
const b = await run(bare);
check(!b.has && !b.mounted, `no public/${DEFAULT_DIR}: nothing mounted, nothing asked for (hasFile ${b.has}, lightmap ${JSON.stringify(b.lm)})`);
console.log(fails.length ? `${fails.length} FAILED` : 'all passed');
process.exit(fails.length ? 1 : 0);
