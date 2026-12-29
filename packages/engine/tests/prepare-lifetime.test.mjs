import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Prepare } from '../render/prepare.js';

for (const stage of ['scan', 'upload', 'compile', 'success']) test('batch warmup releases instance data only: ' + stage, async () => {
  const geometry = new T.BoxGeometry(), material = new T.MeshStandardMaterial(), texture = new T.Texture();
  const shapes = new T.Group(), instance = new T.InstancedMesh(geometry, material, 1);
  shapes.add(new T.Mesh(geometry, material), instance);
  let freed = 0, borrowed = 0;
  instance.addEventListener('dispose', () => freed++);
  for (const part of [geometry, material, texture]) part.addEventListener('dispose', () => borrowed++);
  const fail = at => { if (stage === at) throw new Error(at); };
  Object.defineProperty(material, 'map', { enumerable: true, get() { fail('scan'); return texture; } });
  const prepare = new Prepare({ ready: true, camera: new T.PerspectiveCamera(), renderer: { initTexture() { fail('upload'); } },
    gfx: { batching: { warmup: () => shapes } }, _runtime: {} });
  prepare._compile = async () => fail('compile');
  const run = () => prepare.run(new T.Group(), true);
  if (stage === 'scan' || stage === 'upload') assert.throws(run, new RegExp(stage));
  else await run();
  assert.deepEqual([freed, borrowed], [1, 0]);
});
