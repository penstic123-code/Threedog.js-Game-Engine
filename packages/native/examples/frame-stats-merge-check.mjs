#!/usr/bin/env node
// native.frameStats() when a frame was cut in two by a synchronous read-back (engine.renderer.readPixels() before the picture is drawn): the nodes of the second part
// are appended to the first, and each one's parent has to still be the node it was inside of. It used to shift the parent index by a number that grew with every node
// appended, so a late nested node named a parent past the end of the list; reading that name crashed the process (an intermittent segfault in whatever called describe()).
// WARP, no real GPU needed.
import '../src/register.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { native } = await import('../src/addon.js');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

const engine = createEngine({ tools: true, title: 'stats-merge', name: 'stats-merge', width: 96, height: 96, headless: true, lights: false, warp: true, quality: 'low', saveDir: mkdtempSync(join(tmpdir(), 'stats-merge-')) });
await engine.start();
const box = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardNodeMaterial({ color: 0xcc5533 }));
engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2), box);
engine.camera.position.set(0, 0.3, 1.8); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
const steps = async n => { for (let k = 0; k < n; k++) await engine.dev.step(1 / 60); };
const pairs = () => native.frameStats().passes.map(p => `${p.parent ?? '-'} > ${p.name}`);

try {
  await steps(4);
  const plain = pairs();

  // a read-back while the scene is being drawn (a mesh's onBeforeRender): the frame is submitted in two parts that share one serial. The list of the frame that merged the most is checked
  let cut = [];
  const look = () => { const st = native.frameStats(); if (st.segments < 2) return; const c = pairs(); if (c.length > cut.length) cut = c; };
  box.onBeforeRender = () => { engine.renderer.readPixels(); };   // while the scene node is open
  const h = engine.onBeforeDraw(look);
  for (let k = 0; k < 8; k++) { await steps(1); look(); }
  h.remove(); box.onBeforeRender = () => {};
  check(cut.length >= plain.length, `a frame submitted in parts lists all its nodes (${cut.length} of ${plain.length})`);
  // a node that was open when the frame was cut loses its parent (its time is void, by design); the nodes opened and closed inside one part keep theirs
  const kept = cut.filter(p => !p.startsWith('- >'));
  check(kept.length >= 3, `nodes inside the later part keep a parent (${kept.length})`);
  check(kept.every(p => plain.includes(p)), `every parent is the node it was really inside of (${kept.filter(p => !plain.includes(p)).join(', ') || 'all'})`);
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
