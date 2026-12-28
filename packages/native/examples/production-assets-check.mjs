// Concurrent file loads must have the same ownership rules as manifest models.
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import assert from 'node:assert/strict';
const folder=resolve('out/R13');
await mkdir(folder,{recursive:true});
const root=await mkdtemp(join(folder,'assets-')), path=join(root,'prop.gltf');
const points=new Float32Array([-0.3,0,0, 0.3,0,0, 0,0.8,0]);
const write=name=>writeFile(path,JSON.stringify({asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],
 nodes:[{mesh:0,name}],meshes:[{primitives:[{attributes:{POSITION:0},material:0}]}],materials:[{name:'surface'}],
 buffers:[{byteLength:points.byteLength,uri:'data:application/octet-stream;base64,'+Buffer.from(points.buffer).toString('base64')}],
 bufferViews:[{buffer:0,byteLength:points.byteLength}],
 accessors:[{bufferView:0,componentType:5126,count:3,type:'VEC3',min:[-.3,0,0],max:[.3,.8,0]}]}));
const parse=GLTFLoader.prototype.parseAsync;
let parses=0, setups=0;
GLTFLoader.prototype.parseAsync=function(...args){parses++;return parse.apply(this,args);};
const e=createEngine({headless:true,width:160,height:90,warp:true,saveDir:root,assets:{bake:false,root},
 renderProfile:'unlit-flat',quality:{preset:'low',rt:false,ddgi:false,upscaler:'off',log:false}});
const get=o=>o.getObjectByProperty('isMesh',true);
const load=()=>e.assets.model(path);
const watch=resource=>{let n=0;resource.addEventListener('dispose',()=>n++);return ()=>n;};
try {
  await write('first');
  e.assets.onModel(()=>setups++);
  await e.start();
  const start=performance.now();
  const copies=await Promise.all(Array.from({length:31},load));
  copies[0].position.y=42;
  get(copies[0]).name='private';
  copies.push(await load());
  const gs=new Set(copies.map(x=>get(x).geometry)),ms=new Set(copies.map(x=>get(x).material));
  const first={models:copies.length,parses,geometries:gs.size,materials:ms.size,setups,loadMs:+(performance.now()-start).toFixed(2)};
  console.log(JSON.stringify(first));
  assert.ok(copies.at(-1).position.y===0 && get(copies.at(-1)).name==='first');
  assert.equal(new Set(copies).size,copies.length);
  assert.equal(first.setups,32);
  assert.equal(parses,1);
  assert.equal(gs.size,1);
  assert.equal(ms.size,1);
  const firstGeo=watch(get(copies[0]).geometry);
  const local=get(copies[0]).material.clone(), shared=get(copies[1]).material;
  get(copies[0]).material=local;local.color.set(0x134256);
  assert.notEqual(shared.color.getHex(),local.color.getHex());
  for (const [i,m] of copies.entries()) {
    m.position.set(i%8,Math.floor(i/8),0);
    m.userData.batch=true;e.scene.add(m);
  }
  e.camera.position.set(4,2,10);e.camera.lookAt(4,2,0);
  await runFrames(e,2);
  assert.equal(e.gfx.batching.stats.instances,31);
  await write('replacement');
  await e.assets.reload(path);
  const newer=await load();
  await runFrames(e,2);
  assert.equal(get(newer).name,'replacement');
  assert.equal(parses,2);
  assert.equal(firstGeo(),1);
  assert.ok(copies.every(m=>get(m).geometry===get(newer).geometry));
  const freed=watch(get(newer).geometry);
  copies.forEach(m=>e.assets.release(m));
  assert.equal(freed(),0);
  assert.equal(e.gfx.batching.stats.instances,0);
  e.assets.release(newer);
  assert.equal(freed(),1);
  assert.equal(e.assets.tasks().length,0);
  local.dispose();
  await writeFile(path,'broken');
  const failed=await Promise.allSettled([load(),load()]);
  assert.ok(failed.every(r=>r.status==='rejected'));
  await write('afterError');
  const clean=await load();
  assert.equal(get(clean).name,'afterError');
  assert.equal(e.assets.release(clean),true);
  assert.equal(e.assets.tasks().length,0);
  console.log('PASS independent model transforms, shared leases, local paint, batching, reload, failure, retry and final disposal');
} finally {
  GLTFLoader.prototype.parseAsync=parse;
  await e.dispose();
}
