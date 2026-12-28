// Managed sunlight must cover distant subjects without using the camera's
// far plane as the shadow distance or sacrificing first-slice resolution.
import assert from 'node:assert/strict';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';

const e=createEngine({headless:true, width:512, height:288, argv:[], far:3000, near:.1,
  [managedScene]:true, renderProfile:{exposure:'fixed'}, quality:{preset:'high',rt:false,ddgi:false,upscaler:'off',log:false}});
const {scene,camera}=e, sun=e.gfx.lights.sun;
camera.position.set(0,2,0); camera.lookAt(0,2,-1);
const block=new T.Mesh(new T.BoxGeometry(12,12,12),new T.MeshStandardMaterial());
block.position.set(0,0,-270);block.castShadow=block.receiveShadow=true;
const group=new T.Group();group.add(block);scene.add(group);group.visible=false;
const close=block.clone();close.scale.setScalar(.1);close.position.set(0,1,-6);scene.add(close);
const far=()=>e._cascades.maxFar;
const first=()=>e._cascades.breaks[0]*far();
const settle=async()=>{for(let i=0;i<19;i++)await runFrames(e,1)};
settleDaylight(e);
try {
  await e.start(); await settle();
  const node=e._cascades, initial=first();
  assert.equal(far(),120);
  group.visible=true; await settle();
  const extended=far();
  assert.equal(node,e._cascades);
  assert.ok(extended>280 && extended<camera.far);
  assert.ok(Math.abs(first()-initial)<1e-5);
  const h=e.gfx.shadows.add({kind:'cascades',light:sun,maxFar:120});
  await settle();assert.equal(far(),120);
  h.set({maxFar:70});await settle();assert.equal(far(),70);
  h.remove();await settle();assert.equal(far(),extended);
  block.position.z=270;await settle();assert.equal(far(),120);
  block.position.z=-270;camera.far=80;camera.updateProjectionMatrix();await settle();
  assert.equal(far(),80);
  camera.far=3000;camera.updateProjectionMatrix();await settle();
  assert.equal(far(),extended);
  console.log('PASS managed coverage',JSON.stringify({initial,extended,first:first(),cascades:e._cascades.cascades}));
} finally { await e.dispose(); }

