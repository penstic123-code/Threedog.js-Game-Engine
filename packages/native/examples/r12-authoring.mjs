// A project-owned facade over a generated shell. Shared geometry, different palettes.
import { THREE as T, TSL, createEngine, runFrames } from 'threedog-native/core';
import { managedScene, settleDaylight } from '../src/picturePolicy.js';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';
const { mergeColored } = await import('threedog');
const { createModularBuilding } = await import('@threedog/arch');
const { createTree, createBush, disposeFlora } = await import('@threedog/flora');
const { RoundedBoxGeometry } = await import('three/addons/geometries/RoundedBoxGeometry.js');

const dir = process.argv[2] ?? 'out/R12';
mkdirSync(dir, {recursive:true});
const engine = createEngine({ headless:true, argv:[], width:960, height:540, [managedScene]:true,
  renderProfile:{ sun:{direction:[-6,7,3]}, fog:{near:25,far:88}, ao:true },
  quality:{ddgi:false,rt:false,upscaler:'off',log:false} });
const {scene,camera,gfx} = engine;
const colors = [0xffe3b3,0x116565,0xbf5033,0xe2a653,0x1f3d4b,0x55854d,0x6296a9];
const slots = colors.map((color,i)=>new T.MeshStandardMaterial({color,
  roughness:[.94,.42,.77,.28,.16,.9,.9][i],metalness:i===3?.8:0}));
const [lime,tile,brick,brass,glass,green,mountain]=slots;
function at(geometry,mat,x,y,z,parent=scene) {
  const o=gfx.mesh(geometry,mat);
  o.position.set(x,y,z);parent.add(o);return o;
}
const block=(x,y,z,w,h,d,m)=>at(new RoundedBoxGeometry(w,h,d,1,.035),m,x,y,z);
const house=createModularBuilding({roof:'none',width:8,depth:5,floors:1,floorHeight:3.6,
  materials:{walls:lime,trim:brick,floors:tile,glass}});
assert.ok(!house.group.getObjectByName('roof') && !house.colliders.some(c=>c.kind==='roof'));
house.group.position.y=.55;
scene.add(house.group);
block(0,.06,0,15,.88,8,brick);
block(0,.49,0,15.3,.16,8.3,lime);
block(0,4.14,0,9,.22,6.6,tile);
block(0,4.33,0,8.5,.17,6,brass);
// Broad scalloped arcade, one continuous outline.
const cut=new T.Shape();cut.moveTo(-4,0);
for(let x=-3;x<=3;x+=2){
  cut.lineTo(x-.84,0);cut.lineTo(x-.84,1.94);cut.absarc(x,1.94,.84,Math.PI,0,true);cut.lineTo(x+.84,0);
}
cut.lineTo(4,0);cut.lineTo(4,3.54);cut.lineTo(-4,3.54);cut.closePath();
at(new T.ExtrudeGeometry(cut,{depth:.26,bevelSegments:2,bevelSize:.035,bevelThickness:.04}),lime,0,.57,3.15);
for(let i=-4;i<=4;i+=2){
  block(i,.84,3.28,.48,.52,.52,brick);
  block(i,2.49,3.28,.46,.14,.51,brass);
}
at(new T.SphereGeometry(1.98,40,16,0,2*Math.PI,0,Math.PI/2),tile,0,4.4,0);
at(new T.CylinderGeometry(2.02,2.02,.2,40),brick,0,4.53,0);
at(new T.ConeGeometry(.092,.95,10),brass,0,6.83,0);
at(new T.SphereGeometry(.19,16,12),brass,0,6.52,0);
for(let j=0;j<4;j++) block(1,.51-j*.16,4.27+j*.37,3.4,.16,.39,lime);
for(let i=-6;i<=6;i+=12){
  block(i,1,3,.15,2.9,.15,brick);
  at(new T.SphereGeometry(.23,12,8),brass,i,2.47,3);
}
// A geometry attribute alone must not override an author's material.
const check = createBush({seed:7});
const part = check.getObjectByName('foliage');
part.material.vertexColors=false;
part.material.color.set(0xffffff);
const merged=mergeColored(part);
assert.deepEqual(merged.attributes.windWeight.array,part.geometry.attributes.windWeight.array);
assert.ok(merged.attributes.color.array.every(c=>c===1));
merged.dispose();disposeFlora(check);
const plants=[];
for(const [i,x] of [-6,-4.9,5,6.3].entries()){
  const tree=createTree({preset:'Oak Small',detail:'low',seed:13+i});
  tree.position.set(x,.57,i%2?-1.6:.7);tree.scale.set(.55,1.1+i*.075,.55);
  scene.add(tree);plants.push(tree);
  const shrub=createBush({seed:4+i,radius:1.12});shrub.position.set(x,.57,1.97);
  scene.add(shrub);plants.push(shrub);
}
for(let i=0;i<24;i++){
  const peak=at(new T.IcosahedronGeometry(1,1),i%4===0?green:mountain,(i-13)*4,-3,-19-i%5*7);
  peak.scale.set(11,5+6*(.5+.5*Math.cos(i*7)),8);
}
const mirror=TSL.reflector({resolutionScale:.5});
mirror.target.rotation.x=-Math.PI/2;scene.add(mirror.target);
const water=new T.MeshBasicNodeMaterial();
water.colorNode=TSL.mix(TSL.color(0x147585),mirror,.62);
const pool=at(new T.PlaneGeometry(180,180),water,0,0,0);
pool.rotation.x=-Math.PI/2;pool.castShadow=pool.receiveShadow=false;
camera.position.set(9.5,5.6,21);camera.lookAt(0,2.6,0);camera.fov=33;camera.updateProjectionMatrix();
settleDaylight(engine);
try {
  await engine.start();
  const draw=async name=>{await runFrames(engine,24);engine.writePng(dir+'/'+name+'.png')};
  await draw('arcade');
  const fog=scene.fog.color.clone(), origin=gfx.lights.sun.position.clone();
  gfx.lights.sun.position.set(55,35,40);await runFrames(engine,3);
  assert.ok(!fog.equals(scene.fog.color));
  gfx.lights.sun.position.copy(origin);
  const palette=[0xffcfaa,0x70345a,0x984045,0xffbc63,0x302b5d,0x74344d,0xb790aa];
  slots.forEach((m,i)=>m.color.set(palette[i]));
  for(const plant of plants) plant.traverse(o=>{if(o.isMesh) o.material.color.set(
    ['leaves','foliage'].includes(o.name)?0xea673b:0x3d2543)});
  const look=gfx.terms.overrideDiffuseResponse({bands:3},{root:scene});
  await draw('print');
  look.remove();
  console.log('PASS authored silhouette, sun, editable palette, lit and bands');
} finally {
  scene.remove(pool,house.group,...plants);
  pool.geometry.dispose();water.dispose();mirror.dispose();
  house.dispose();
  for(const plant of plants) disposeFlora(plant);
  await engine.dispose();
}
