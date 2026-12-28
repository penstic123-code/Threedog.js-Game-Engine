import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three/webgpu';
import { captureScene } from '../render/giBake.js';
import { seeThrough } from '../render/giBricks.js';
import { visIndexOf } from '../render/probeVisIndex.js';
import { warmVisibility } from '../render/probeVisibility.js';

for (const glassFirst of [true, false]) {
  const scene = new THREE.Scene(), wall = new THREE.MeshStandardMaterial();
  const glass = new THREE.MeshPhysicalMaterial({ transmission: 1 }), off = new THREE.MeshBasicMaterial({ transparent: true, visible: false });
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), glassFirst ? [glass, wall, off] : [wall, glass, off]);
  for (const [i, group] of mesh.geometry.groups.entries()) group.materialIndex = i % 3;
  scene.add(mesh);
  const label = glassFirst ? 'glass first' : 'wall first';
  test('probe colour keeps opaque groups, ' + label, () => {
    const { hidden } = captureScene({ e: { scene, gfx: {} } }, new THREE.Box3());
    const mask = hidden();
    assert.deepEqual(mask.map(o => o.uuid), [glass.uuid]);
  });
  test('probe distance keeps the mixed mesh in the spatial query, ' + label, () => {
    scene.updateMatrixWorld(true);
    const near = visIndexOf(scene).query([-2, -2, -2, 2, 2, 2], seeThrough);
    assert.ok(near?.includes(mesh));
  });
  test('probe warmup skips only glass and restores on failure, ' + label, () => {
    let during;
    const renderer = new Proxy({ shadowMap: {}, render() {
      during = [mesh.visible, wall.visible, glass.visible, off.visible];
      throw new Error('stop at draw');
    } }, { get: (o, key) => o[key] ?? (() => {}) });
    assert.throws(() => warmVisibility(renderer, scene, new THREE.Vector3(), seeThrough), /stop at draw/);
    assert.deepEqual(during, [true, true, false, false]);
    assert.deepEqual([mesh.visible, wall.visible, glass.visible, off.visible, mesh.frustumCulled], [true, true, true, false, true]);
  });
}
