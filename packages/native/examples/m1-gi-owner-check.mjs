import assert from 'node:assert/strict';
import { THREE as T } from 'threedog-native/core';
const { Quality } = await import('../src/quality.js');
const { registerGiPass, unregisterGiPass } = await import('../src/gi/registry.js');
const { setupQualityGI, releaseQualityGI, onQualityLightingJump } = await import('../src/quality/gi.js');
const scene = new T.Scene(), mesh = new T.Mesh();
let disposed = 0, foreign = 0, fail = true;
const project = { custom: { dispose(){ foreign++; } } };
const q = { _written:{shadows:new Map()}, renderer:{engineGI:null}, _was:{engineGI:null}, caps:{path:'raster'}, giPassOpt:'m1owner' };
registerGiPass('m1owner', { requiresRayHardware:false, create(){
  if(fail)throw Error('factory failed');
  return { dispose(){ disposed++; } };
}});
try {
  Quality.prototype._watchScene.call(q,scene);
  assert.equal(setupQualityGI(q,scene),'none');
  scene.add(mesh); q._watch.sync(); assert.ok(q._contentDirty);
  assert.throws(()=>setupQualityGI(q,scene),/factory failed/);
  assert.equal(q.renderer.engineGI,null);
  fail=false;
  assert.equal(setupQualityGI(q,scene),'built');
  q._contentDirty=false;
  scene.remove(mesh); q._watch.sync(); assert.ok(q._contentDirty);
  assert.equal(setupQualityGI(q,scene),'dropped');
  scene.add(mesh); assert.equal(setupQualityGI(q,scene),'built');
  q.renderer.engineGI=project;
  releaseQualityGI(q); releaseQualityGI(q);
  assert.equal(disposed,2); assert.equal(foreign,0); assert.equal(q.renderer.engineGI,project);
  scene.remove(mesh); setupQualityGI(q,scene); assert.equal(q.renderer.engineGI,project);
  scene.add(mesh);
  for (const path of ['raster', 'rays']) {
    let clears = 0;
    registerGiPass('m1owner', { create(context) {
      assert.equal(context.renderer, q.renderer);
      assert.equal(context.scene, scene);
      return { clear() { clears++; } };
    } }, { replace: true });
    q.renderer.engineGI = null;
    q.caps = { path, rayHardware: false };
    assert.throws(() => setupQualityGI(q, scene), /requires ray hardware/);
    assert.equal(q.renderer.engineGI, null);
    q.caps.rayHardware = true;
    q.ddgiOn = path === 'raster';
    assert.equal(setupQualityGI(q, scene), 'built');
    assert.ok(q.renderer.engineGI.custom);
    onQualityLightingJump(q);
    assert.equal(clears, 1);
    releaseQualityGI(q);
  }
  console.log('PASS custom GI late mesh, failure, retry, last removal, replacement and release');
} finally {
  q._watch?.remove(); unregisterGiPass('m1owner'); mesh.geometry.dispose(); mesh.material.dispose();
}
