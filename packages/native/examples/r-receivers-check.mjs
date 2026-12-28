// Real Native raster. In-place changes, no scene rebuild or user invalidation.
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';
import assert from 'node:assert/strict';
const force=process.argv.includes('--force');
const e=createEngine({[managedScene]:true,headless:true,argv:[],width:320,height:180,
  quality:{rt:false,upscaler:'off',...(force?{ddgi:true}:{})}});
const {scene,camera}=e;
const color=scene.background=new T.Color(0x713591);
const unlit=new T.MeshBasicMaterial(),lit=new T.MeshLambertMaterial();
const group=new T.Group(),mesh=new T.Mesh(new T.BoxGeometry(),unlit);
scene.add(group); group.add(mesh);camera.position.z=3;
settleDaylight(e);
try {
  await e.start();
  const step=async expected=>{
    await runFrames(e,3);
    assert.equal(scene.background,color);
    assert.equal(scene.background.getHex(),0x713591);
    assert.equal(!!e.renderer.engineGI?.ddgi,!!e.quality.ddgiOn && (expected||force));
    if(e.quality.ddgiOn) assert.equal(e.renderer.raytracing.probes,expected||force);
  };
  await step(false);
  mesh.material=lit; await step(true);
  group.visible=false; await step(false);
  group.visible=true; await step(true);
  scene.overrideMaterial=unlit; await step(false);
  scene.overrideMaterial=null; mesh.material=[unlit,lit]; await step(true);
  mesh.material=unlit; await step(false);
  console.log('PASS receiver transitions',{force,capable:e.quality.ddgiOn});
}finally{await e.dispose();lit.dispose();unlit.dispose()}
