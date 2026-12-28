import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { Batching } from '../packages/engine/core/stream/Batching.js';
import { thingOf } from '../packages/engine/core/inspect/Inspect.js';
import { Rays } from '../packages/engine/core/scene/Rays.js';

const scene = new T.Scene(), camera = new T.PerspectiveCamera(42,1,.05,100);
const engine = { scene, camera, time: {tick:1,_amb:1}, gfx: { occlusion: {watch:()=>({remove(){}})} } };
const rays = new Rays(engine), down = new T.Vector3(0,-1,0);
const cast = (x, opts) => rays.cast(new T.Vector3(x,8,0),down,opts);
const geometry = new T.BoxGeometry(), material = new T.MeshStandardMaterial();
const im = new T.InstancedMesh(geometry, material, 2);
const batch = new T.BatchedMesh(2,64,96, material);
const shape = batch.addGeometry(geometry);
const id0 = batch.addInstance(shape), id1 = batch.addInstance(shape);
const g = geometry.clone(), count = g.attributes.position.count, weights = new Float32Array(count*4);
for (let i=0; i<count; i++) weights[4*i]=1;
g.setAttribute('skinIndex', new T.Uint16BufferAttribute(new Uint16Array(count*4),4));
g.setAttribute('skinWeight', new T.Float32BufferAttribute(weights,4));
const skinned = new T.SkinnedMesh(g,material);
const bone = new T.Bone();
skinned.add(bone);
skinned.bind(new T.Skeleton([bone]));
bone.position.x = 24;
for (const [m,x,a,b] of [[im,12,0,1],[batch,18,id0,id1]]) {
  for (const [index,y] of [[a,0],[b,3]]) {
    const local = new T.Matrix4().makeRotationZ(0.3).scale(new T.Vector3(0.9,1.3,0.77)).setPosition(x/2,y,0);
    m.setMatrixAt(index, local);
  }
  m.position.x = x/2;
}
scene.add(im,batch,skinned);
scene.updateMatrixWorld();
const own = rays.addStatic(scene, {occluder:true,fixed:true});
for (const [m,x,key] of [[im,12,'instanceId'],[batch,18,'batchId'],[skinned,24]]) {
  const ref = new T.Raycaster(new T.Vector3(x,8,0),down).intersectObject(m)[0];
  assert.ok(ref);
  const mat = m.matrixWorld.clone();
  if (key) {
    const local = new T.Matrix4();
    m.getMatrixAt(ref[key],local);
    mat.multiply(local);
    assert.equal(cast(x,{filter:h=>h[key]!==1})[key],0);
  }
  const normal = ref.face.normal.clone().applyNormalMatrix(new T.Matrix3().getNormalMatrix(mat));
  for (const h of [cast(x), cast(x,{targets:[scene]}), cast(x,{occluders:true})]) {
    assert.ok(h && h.object === m && h.normal.distanceTo(normal) < 1e-6 && Math.abs(h.distance-ref.distance)<1e-7);
    if (key) assert.equal(h[key],ref[key]);
  }
  m.visible = false;
  assert.equal(cast(x),null);
  assert.equal(cast(x,{occluders:true})?.object,m);
  m.visible = true;
}
batch.setVisibleAt(id1,false);
assert.equal(cast(18).batchId,id0);
im.setMatrixAt(1,new T.Matrix4().makeTranslation(29,0,0));
im.instanceMatrix.needsUpdate=true;im.computeBoundingSphere();
assert.equal(cast(35).instanceId,1);
im.dispose();
assert.equal(cast(35),null);
own.remove();own.remove();
batch.dispose();
scene.clear();
const B=engine.gfx.batching=new Batching(engine);
const roots=[];
for(let i=0;i<12;i++) {
  const m = new T.Mesh(geometry,material);
  m.position.x=i*2;m.userData.batch=true;
  roots.push(m);scene.add(m);
}
const before = rays.addStatic(scene, {occluder:true});
assert.equal(cast(6).object,roots[3]);
B.update();scene.updateMatrixWorld();
const [{mesh,index}]=B.of(roots[3]);
assert.equal(B.item(mesh,index),roots[3]);
const after=rays.addStatic(scene);
assert.equal(rays.statics.size,roots.length,'no registration of the renderer proxy');
for (const opts of [{},{targets:[scene]},{occluders:true}]) {
  assert.equal(cast(6,opts).object,roots[3]);
  assert.equal(cast(6,{...opts,filter:h=>h.object!==roots[3]}),null,'filter cannot see the draw proxy');
}
camera.position.set(6,0,6); camera.lookAt(6,0,0);
assert.equal(rays.pick(0,0).object,roots[3]);
before.remove();after.remove();
assert.equal(cast(6),null);
const district=new T.Group(), inside=new T.Group();
district.userData.batch=true;
const solid=new T.MeshStandardMaterial(), parts=[];
district.add(inside);
for(let i=0;i<520;i++){
  const p=new T.Mesh(geometry,solid);p.name='placed-'+i;p.position.set(i*2,0,5);
  (i<4?inside:district).add(p);parts.push(p);
}
const drawPlan=B.warmup(district);
assert.equal(drawPlan.children.length,2);
assert.equal(drawPlan.children.filter(m=>m.isInstancedMesh).length,1);
for(const shape of drawPlan.children)if(shape.isInstancedMesh)shape.dispose();
assert(parts.every(o=>o.parent && !o.userData.batched));
const all=B.warmup.bind(B,district);
const one=parts[0];
one.visible=false;assert.equal(all(),null);one.visible=true;
const fn=one.onBeforeRender;one.onBeforeRender=()=>{};assert.equal(all(),null);one.onBeforeRender=fn;
one.material=new T.MeshStandardNodeMaterial();assert.equal(all(),null);one.material.dispose();one.material=solid;
one.material.transparent=true;assert.equal(all(),null);one.material.transparent=false;
one.userData.static=false;assert.equal(all(),null);delete one.userData.static;
B.enabled=false;assert.equal(all(),null);B.enabled=true;
scene.add(district);
const lap=()=>{for(let i=0;i<8;i++)B.update()};
lap();
assert.equal(B.of(district).length,520);
const keep=B.of(parts[6])[0].mesh;
const pair=new T.Mesh(geometry,[solid,solid.clone()]);pair.material[1].name='second';
assert.equal(thingOf(engine,pair,{face:{materialIndex:1}}).material,'second');
pair.material[1].dispose();
inside.visible=false;lap();
assert.equal(B.of(district).length,516);
assert.equal(B.of(parts[6])[0].mesh,keep);
parts[1].renderOrder=5;
inside.visible=true;lap();
assert.equal(B.of(district).length,519);
assert.equal(B.of(parts[1]).length,0);
const unique=new T.MeshStandardMaterial();
parts[25].material=unique;parts[170].position.y=2;parts[519].castShadow=true;
lap();
assert.equal(B.of(district).length,516);
for(const i of [1,25,170,519]) {
  assert.equal(B.of(parts[i]).length,0);
  assert.equal(parts[i].layers.mask,1);
}
for(const p of parts){
  const d=B.of(p)[0];
  if(d) {
    assert.equal(B.sourcePart(d.mesh,d.index),p);
    assert.equal(thingOf(engine,d.mesh,{instanceId:d.index}).mesh,p.name);
  }
}
district.visible=false;lap();assert.equal(B.of(district).length,0);
district.visible=true;lap();assert.equal(B.of(district).length,516);
district.position.x+=1000;lap();
assert.equal(B.of(district).length,516);
// Detached hidden objects must release their references. A parent can opt out while hidden.
inside.visible=false;lap();
parts[0].visible=false;parts[0].removeFromParent();
inside.userData.static=false;inside.visible=true;lap();
assert(!B.roots.get(district).entries.some(e=>e.mesh===parts[0]));
assert.equal(B.roots.get(district).hidden.size,0);
assert.equal(B.of(parts[2]).length,0);
assert.equal(B.of(district).length,513);
scene.remove(district);lap();
assert.equal(B.stats.instances,roots.length);
assert(parts.every(p=>p.layers.mask===1 && !p.userData.batched));
// Changing a material after a local tint must never release the author's replacement.
const painted=new T.Mesh(geometry,material);painted.userData.batch=true;
B.tint(painted,0x505050);
const replacement=solid.clone(),owned=painted.material;
let released=0, discarded=0;
replacement.addEventListener('dispose',()=>released++);
owned.addEventListener('dispose',()=>discarded++);
painted.material=replacement;scene.add(painted);lap();
B.tint(painted,null);
assert.equal(released,0);
assert.equal(discarded,1);
assert.equal(painted.material,replacement);
scene.remove(painted);lap();
// A mesh can change while the cell is still below the threshold for instancing.
const waiting=Array.from({length:B.minCount+1},()=>{const m=new T.Mesh(geometry,solid);m.userData.batch=true;return m;});
scene.add(waiting[0]);lap();
waiting[0].material=replacement;waiting[0].layers.set(3);
scene.add(...waiting.slice(1));lap();
assert.equal(waiting[0].layers.mask,8);
assert.equal(B.of(waiting[0]).length,0);
assert.equal(B.of(waiting[1]).length,1);
waiting[0].material=solid;waiting[0].layers.set(0);
B.refresh(waiting[0]);lap();
assert.equal(B.of(waiting[0]).length,1);
scene.remove(...waiting);lap();
replacement.dispose();unique.dispose();solid.dispose();
B.dispose();rays.dispose();
console.log('PASS identities, native and managed batches, skin, transformed normals, filters, visibility, camera, release');
