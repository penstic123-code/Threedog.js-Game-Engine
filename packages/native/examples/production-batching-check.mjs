// One field of interchangeable, opaque pieces. All variants use the same Native
// backend, quality, camera, geometry and transforms. No game content.
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { parseArgs } from 'node:util';
import { captureRun } from './captureRun.mjs';
import { readFile, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { decodeImage } from '../../tools/lib/image.mjs';
const { values, positionals } = parseArgs({ allowPositionals: true, options: { baseline: { type: 'boolean' }, out: { type: 'string' } } });
const before = !!values.baseline;
const mode = positionals[0] ?? (before ? 'single' : 'auto');
assert.ok(positionals.length <= 1 && ['auto', 'single', 'three'].includes(mode), 'Choose auto, single or three');
assert.ok(!before || mode === 'single', '--baseline requires unbatched single mode');
const label = before ? 'before' : mode + (process.env.THREEDOG_NATIVE_ALIAS === 'off' ? '-dedicated' : '');
await captureRun(values.out ?? 'out/R13/field', measure, { exclusive: before });

async function measure(out) {
  const width = 1280, height = 720;
  const scene = new T.Scene();
  scene.background = new T.Color(0xdaf1ff);
  const camera = new T.OrthographicCamera(-24,24,13.5,-13.5,0.1,160);
  camera.position.set(12,23,46); camera.lookAt(16,1,16);
  const e = createEngine({ scene, camera, width, height, headless:true, saveDir:out+'/saves', streaming:true, lights:false,
    frameGen:false, batching: mode !== 'single' ? {} : false, quality:{ preset:'high', rt:false, ddgi:false, upscaler:'off', log:false, exposure:{ ev100: Math.log2(1000 / 1.2) } } });
  const sun = new T.DirectionalLight(0xfff8ef, 3);
  sun.position.set(20,24,-5); sun.castShadow=true; sun.shadow.mapSize.set(1024,1024);
  Object.assign(sun.shadow.camera,{ left:-50, right:50, top:50,bottom:-50, far:110 }); sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun,new T.HemisphereLight(0xe3f3ff, 0x665544, 1.25));
  const geometry = new T.BoxGeometry(0.85,1,0.85);
  const mat = new T.MeshStandardMaterial({color:0x2f7b89,roughness:0.55});
  const size = 32, count = size*size;
  const field = mode === 'three' ? new T.InstancedMesh(geometry, mat, count) : null;
  const handles = [];
  e.stream.radius = 100;
  for (let i=0;i<count;i++) {
    const x = i%size+0.5, z = Math.floor(i/size)+0.5;
    const y = Math.round(16*(2.6+1.25*Math.cos((x+z)/4)+Math.sin(z/3)))/16;
    const obj = new T.Mesh(geometry,mat);
    // The backend can still merge adjacent draws with scene batching disabled.
    if (mode === 'single') obj.userData.batch = false;
    obj.scale.y = y; obj.position.set(x,y/2,z); obj.updateMatrix();
    obj.castShadow = obj.receiveShadow = true;
    if (field) field.setMatrixAt(i,obj.matrix);
    else handles.push(e.stream.add({ position:obj.position, build:()=>obj }));
  }
  if (field) { field.castShadow=field.receiveShadow=true; scene.add(field); }
  const pct = (values, p) => {
    const a = values.filter(Number.isFinite).sort((a,b)=>a-b);
    return a.length ? +a[Math.ceil(p*a.length)-1].toFixed(3) : null;
  };
  try {
    await e.start();
    for (let i=0;i<200 && handles.some(h=>!h.built);i++) {
      await runFrames(e,1);
      await new Promise(r=>setImmediate(r));
    }
    assert.ok(handles.every(h=>h.built));
    await runFrames(e,24);
    const times=[],gpu=[];
    for(let i=0;i<48;i++){
      const t=performance.now();
      await runFrames(e,1);
      times.push(performance.now()-t);
      const frame = e.renderer.frame.describe();
      if (mode === 'single') assert.equal(frame.scene.mergedDraws, 0, 'single mode merged draws');
      gpu.push(frame.gpuMs);
    }
    const f=e.renderer.frame.describe(), b=e.gfx.batching, stats=b.stats;
    const result = {label,mode,width,height,count,adapter:e.quality.caps.adapter,renderer:e.quality.describe().path,
      stepMedian:pct(times,.5),stepP95:pct(times,.95),gpuMedian:pct(gpu,.5),gpuP95:pct(gpu,.95),
      stats,records:f.scene,memory:f.memory,passes:f.passes?.length,frame:Object.keys(f),timing:{times,gpu} };
    await writeFile(out+'/'+label+'.json',JSON.stringify(result,null,2));
    console.log(label,JSON.stringify({step:result.stepMedian,p95:result.stepP95,gpu:result.gpuMedian,b:stats.batches,n:stats.instances,fast:f.scene.fast,js:f.scene.js,mem:f.memory}));
    e.writePng(out+'/'+label+'.png');
    const { data } = await decodeImage(await readFile(out+'/'+label+'.png'));
    let dark = 0, light = 0;
    for (let i=0; i<data.length; i+=4) {
      if (data[i+1] < 160) dark++;
      if (data[i+1] > 175) light++;
    }
    assert.ok(dark > width*height/10 && light > width*height/10, 'keep contrasting surfaces and lit background in the comparison');
    if (mode !== 'auto') assert.equal(stats.instances,0);
    if (mode === 'auto') {
      assert.equal(stats.instances,count);
      const first = handles[0].object;
      assert.equal(first.matrixAutoUpdate,false);
      assert.equal(b.of(first).length,1);
      const swapped = new T.Scene();
      e.scene=swapped;
      assert.equal(first.matrixAutoUpdate,true);
      assert.equal(b.stats.instances,0);
      assert.ok(!scene.hasEventListener('childadded',b._add));
      assert.ok(swapped.hasEventListener('childadded',b._add));
      const group = new T.Group();
      group.userData.batch=true;
      const geo = new T.BoxGeometry(), surface = new T.MeshStandardMaterial();
      for(let i=0;i<12;i++){const m=new T.Mesh(geo,surface); m.position.x=i;group.add(m);}
      swapped.add(group);
      await runFrames(e,2);
      assert.equal(b.stats.instances,12);
      e.scene = scene;
      assert.equal(group.children.length,12);
      assert.ok(group.children.every(m=>m.layers.mask===1 && !m.userData.batched));
      assert.equal(b.stats.instances,0);
      assert.ok(!swapped.hasEventListener('childadded',b._add));
      assert.equal(b.held.size,0);
      geo.dispose(); surface.dispose();
    }
  } finally {
    await e.dispose();
    assert.equal(scene.hasEventListener('childadded',e.gfx.batching._add),false);
  }
}
