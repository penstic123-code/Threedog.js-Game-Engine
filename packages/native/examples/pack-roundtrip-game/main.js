// A Native game with saves, photo capture, an exported grid helper and a virtual generator worker.
import { runGame } from 'threedog-native/core';
import { gen } from 'threedog';
import { join } from 'node:path';
import { BoxGeometry, Mesh, MeshBasicMaterial, Color } from 'three';
import { sampleGrid } from 'threedog/grid';
import gens from 'virtual:threedog-gen';

const args = process.argv.slice(2);
await runGame({ state: { files: true }, threads: 1, saveKey: 'pack-roundtrip', width: 320, height: 180,
  renderProfile: 'unlit-flat', quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } }, async engine => {
  engine.scene.background = new Color(0x1c2d4f);
  engine.scene.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial({color:0xf25d3d})));
  engine.camera.position.set(3,2,4);
  engine.camera.lookAt(0,0,0);
  engine.use(gen({ seed: 3 }));
  engine.gen.add(gens);
  const field = sampleGrid([0, 1, 2, 3], { width: 2, height: 2, size: [1, 1] });
  const progress = { level: 0, height: 0 };
  engine.saves.define('progress', { save: () => ({ ...progress }), load: d => Object.assign(progress, d) });
  await engine.start();
  if (args.includes('--save')) {
    const dir = args.indexOf('--save-dir');
    if (dir >= 0) engine.capturePng(join(args[dir + 1], 'photo.png')).then(
      info => console.log('photo ready', info.frame), err => console.error('photo failed', err));
    Object.assign(progress, { level: 7, height: field(0.5, 0.5) });
    if (!await engine.saves.save('roundtrip')) throw new Error('save failed');
  }
  if (args.includes('--load') && !await engine.saves.load('roundtrip')) throw new Error('load failed');
  const cell = await engine.gen.get('points', [2, 1]);
  console.log(`roundtrip ${JSON.stringify({ ...progress, slots: engine.saves.list().map(s => s.slot), adapter: engine.renderer.backend.adapter ?? null, gen: { points: cell.xs.length, lane: engine.gen.describe().lane, workers: engine.gen.lane().size } })}`);
});
