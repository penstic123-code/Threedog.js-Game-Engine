import assert from 'node:assert/strict';
import test from 'node:test';
import * as T from 'three/webgpu';
import { defineTerms, releaseResponse, responseOwner } from '../packages/engine/render/terms.js';
import { diffuseHooks, surfaceSample } from '../packages/engine/render/lighting.js';
import { materialPatches } from '../packages/engine/render/patches.js';

function engine() {
  const e = { gfx: {} };
  defineTerms(e);
  return e;
}

test('whole batch and instance share only a temporary material inside a selected tree', () => {
  const e = engine(), root = new T.Group(), source = new T.MeshStandardMaterial();
  const geometry = new T.BoxGeometry();
  const batch = new T.BatchedMesh(2, 64, 128, source);
  batch.addInstance(batch.addGeometry(geometry));
  const instances = new T.InstancedMesh(geometry, source, 2);
  const other = new T.Mesh(geometry, source);
  const matrix = instances.instanceMatrix;
  root.add(batch, instances);
  const h = e.gfx.terms.overrideDiffuseResponse({ shade: 0x223344 }, { root });
  assert.equal(batch.material, instances.material);
  assert.equal(responseOwner(batch.material), 'local');
  assert.equal(other.material, source);
  assert.deepEqual(materialPatches(source), []);
  let disposed = 0;
  batch.material.addEventListener('dispose', () => disposed++);
  assert.throws(() => e.gfx.terms.overrideDiffuseResponse({ bands: 2 }, { mesh: batch }));
  h.remove();
  h.remove();
  assert.equal(disposed, 1);
  assert.equal(batch.material, source);
  assert.equal(instances.material, source);
  assert.equal(instances.instanceMatrix, matrix);
  assert.equal(batch.instanceCount, 1);
  e.gfx.terms.overrideDiffuseResponse({ bands: 3 }, { root });
  const replacement = new T.MeshPhongMaterial();
  batch.material = replacement;
  releaseResponse(e);
  assert.equal(batch.material, replacement);
  assert.equal(instances.material, source);
});

test('shade selects one directional, validates before binding and leaves shared arrays intact', () => {
  const light = new T.DirectionalLight();
  const e = engine(), slots = [new T.MeshStandardNodeMaterial(), new T.MeshBasicMaterial()];
  const mesh = new T.InstancedMesh(new T.BoxGeometry(), slots, 1);
  for (const spec of [{ shade: null }, { shade: 0, strength: -1 }, { shade: 1, light: new T.PointLight() }, { shade: 1, bands: 2 }]) {
    assert.throws(() => e.gfx.terms.overrideDiffuseResponse(spec, { mesh }));
    assert.equal(mesh.material, slots);
  }
  const spec = { shade: new T.Color(0.1, 0.2, 0.3), strength: 0.4, light };
  const response = diffuseHooks(spec).surfaceResponse;
  assert.equal(response.shadeLightId, light.id);
  assert.equal(response(surfaceSample()).getNodeType(new T.NodeBuilder(null, null, null)), 'vec3');
  const h = e.gfx.terms.overrideDiffuseResponse(spec, { mesh });
  assert.notEqual(mesh.material[0], slots[0]);
  assert.equal(mesh.material[1], slots[1]);
  h.remove();
  assert.equal(mesh.material, slots);
});
