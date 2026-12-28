#!/usr/bin/env node
// Runtime ownership fixture (Batch 40): exercises real Native D3D12 engine under --owner draw vs --owner quality,
// toggling a registered post effect on and off and printing a structured `OWNERSHIP <json>` summary.
import '../../src/register.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const args = process.argv.slice(2);
const opt = flag => {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
};
const owner = opt('--owner') || 'quality';
if (owner !== 'draw' && owner !== 'quality') {
  console.error(`ownership fixture: --owner must be 'draw' or 'quality' (got '${owner}')`);
  process.exit(2);
}
const warp = args.includes('--warp');
const dev = args.includes('--dev');

const THREE = await import('three');
const { createEngine } = await import('../../src/engine.js');
const { runFrames } = await import('../../src/scripted.js');
const { bloom } = await import('@threedog/post-effects');

const workDir = mkdtempSync(join(tmpdir(), `threedog-owner-${owner}-`));
let engine = null;
try {
  const drawFn = owner === 'draw' ? (scene, camera) => engine.renderer.render(scene, camera) : null;
  engine = createEngine({
    title: `ownership-${owner}`,
    width: 320,
    height: 180,
    headless: true,
    warp,
    dev,
    devRoot: workDir,
    saveDir: join(workDir, 'saves'),
    picture: false,
    quality: { preset: 'low', rt: false, upscaler: 'off' },
    ...(drawFn ? { draw: drawFn } : {}),
  });

  const cube = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    new THREE.MeshBasicNodeMaterial({ color: 0x5588bb }),
  );
  engine.scene.add(cube);
  engine.camera.position.set(0, 1, 3.5);
  engine.camera.lookAt(0, 0, 0);

  const fx = engine.gfx.post.add(bloom({ strength: 0.25, threshold: 1.0 }));
  await engine.start();
  await runFrames(engine, 2);

  const rowWhenOn = engine.describe('render').render.post.find(p => p.name === 'bloom') ?? null;
  const capsWhenOn = engine.describe('capabilities').capabilities;

  fx.enabled = false;
  await runFrames(engine, 1);
  const rowWhenOff = engine.describe('render').render.post.find(p => p.name === 'bloom') ?? null;

  const out = {
    owner,
    expectedPipelineOwner: owner === 'draw' ? 'game-draw' : 'quality',
    activePath: capsWhenOn.active.path,
    postExecuted: capsWhenOn.active.postExecuted,
    whenOn: rowWhenOn ? {
      name: rowWhenOn.name,
      requested: rowWhenOn.requested,
      on: rowWhenOn.on,
      held: rowWhenOn.held ?? null,
      pipelineOwner: rowWhenOn.pipelineOwner,
    } : null,
    whenOff: rowWhenOff ? {
      name: rowWhenOff.name,
      requested: rowWhenOff.requested,
      on: rowWhenOff.on,
      held: rowWhenOff.held ?? null,
      pipelineOwner: rowWhenOff.pipelineOwner,
    } : null,
  };

  console.log(`OWNERSHIP ${JSON.stringify(out)}`);
} finally {
  await engine?.dispose();
  rmSync(workDir, { recursive: true, force: true });
}
