// A bound material operation must follow the engine it was called on, including later overrides.
import assert from 'node:assert/strict';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { createGfx } from '../../engine/render/gfx.js';
import { registerEngine } from '../../engine/render/materials.js';
import { defineTerms, cloudsPatch } from '../../engine/render/terms.js';
import { materialPatches } from '../../engine/render/patches.js';

function host() {
  const e = { assets: {} };
  e.gfx = createGfx(e);
  defineTerms(e);
  return { e, registration: registerEngine(e) };
}
const first = host(), second = host();
const mat = new MeshStandardNodeMaterial();
const clouds = () => materialPatches(mat).includes('clouds');
try {
  const disabled = second.e.gfx.terms.overrideCloudShadow(false);
  second.e.gfx.applyEffects(mat);
  assert.equal(clouds(), false, 'second engine disabled cloud shadows');
  disabled.remove();
  assert.equal(clouds(), true, 'second engine can restore its term');
  first.e.gfx.applyEffects(mat);
  second.e.gfx.terms.overrideCloudShadow(false);
  assert.equal(clouds(), true, 'previous engine no longer controls transferred material');
  second.e.gfx.applyEffects(mat);
  assert.equal(clouds(), false, 'disabled owner removes previous cloud patch on transfer');
  first.e.gfx.applyEffects(mat);
  assert.equal(clouds(), true, 'transferring back restores owner patch');
  first.e.gfx.terms.overrideCloudShadow(false);
  assert.equal(clouds(), false, 'current engine controls transferred material');
  const shared = { tsl: ({ directDiffuse }) => ({ directDiffuse }) };
  for (const host of [first, second]) {
    host.e.gfx.uniforms = { uTime: { value: 0 } };
    host.e.gfx.terms.overrideCloudShadow(shared);
    const patch = cloudsPatch(host.e);
    assert.equal(patch.uniforms.uTime, host.e.gfx.uniforms.uTime, 'shared shader must bind per-engine uniforms');
    assert.equal(cloudsPatch(host.e), patch, 'same host still reuses compiled term definitions');
  }
  console.log('PASS material ownership');
} finally {
  mat.dispose();
  first.registration.remove();
  second.registration.remove();
}

