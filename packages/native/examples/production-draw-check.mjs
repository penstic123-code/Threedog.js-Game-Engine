// Programmatic Native, CLI startup, runtime replacement, and a failed scripted frame.
import assert from 'node:assert/strict';
import { createEngine, THREE as T, runFrames } from 'threedog-native/core';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
const options={headless:true,width:96,height:64,warp:true,renderProfile:'unlit-flat',
  quality:{preset:'low',ddgi:false,rt:false,upscaler:'off',log:false}};
const root=fileURLToPath(new URL('../',import.meta.url));
await mkdir(root+'out/R13',{recursive:true});
const tmp=await mkdtemp(root+'out/R13/draw-');
const foreign=await import(new URL('../node_modules/three/build/three.module.js',import.meta.url));
const wrong=createEngine({...options, saveDir:tmp});
try {
  wrong.scene.add(new foreign.Mesh());
  await assert.rejects(wrong.start(),e=>e.code==='THREEDOG_NATIVE_DUAL_THREE');
  assert.notEqual(wrong.phase,'ready');
} finally { await wrong.dispose(); }
const e=createEngine({...options,saveDir:tmp});
try {
  const scene=e.scene;
  const mesh=new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial({color:0xff5533}));
  scene.add(mesh);
  e.camera.position.set(0,0,3);
  e.camera.lookAt(0,0,0);
  await e.start();
  const traverse=scene.traverse;
  let checks=0;
  scene.traverse=function(f){if(String(f).includes('assertSingleThreeObject')) checks++; return traverse.call(this,f);};
  const pipeline=e.renderer.drawingPipeline;
  pipeline.verify=true;
  await runFrames(e,3);
  assert.equal(checks,0);assert.ok(pipeline.stats.verified>0);
  assert.deepEqual(e.faults.describe().last,[]);
  const saved=mesh.material;
  mesh.material=new foreign.MeshBasicMaterial();
  assert.throws(()=>pipeline._gatherFor(scene),e=>e.code==='THREEDOG_NATIVE_DUAL_THREE');
  mesh.material=saved;
  await runFrames(e,1);
  mesh.material.dispose();mesh.geometry.dispose();
} finally {await e.dispose();}
const fixture=tmp+'/main.mjs';
await writeFile(fixture,`import {runGame} from 'threedog-native/core';
await runGame({ ...${JSON.stringify(options)},draw:()=>{throw Error('simulated drawing error')} },()=>{});`);
const r=spawnSync(process.execPath,[root+'bin/threedog-native.mjs',fixture,'--headless','--frames','2','--save-dir',tmp],{encoding:'utf8',cwd:root,windowsHide:true,timeout:30000});
assert.notEqual(r.status,0);
assert.match(r.stdout+r.stderr,/Scripted draw failed.*simulated drawing error/);
console.log('PASS incompatible scene at startup, material replacement, projection equality, no separate guard traversal, failed CLI run');
