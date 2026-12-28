import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { rigid, colliders, followRig, firstPersonRig } = await import('threedog');
const failures = [];
for (const mode of ['physics','camera']) {
  const physics=mode==='physics';
  const e=createEngine({headless:true,width:128,height:96,cameras:!physics,streaming:physics,renderProfile:'unlit-flat',quality:{rt:false,ddgi:false,log:false,upscaler:'off'}});
  const body=new T.Mesh(new T.BoxGeometry(1,1,2),new T.MeshBasicMaterial({color:0xffaa33}));
  body.position.y=3;e.scene.add(body);
  const check=(name,run)=>{try{run();console.log('PASS',name)}catch(err){failures.push(err);console.log(name,err.stack.split('\n').slice(0,3).join(' '))}};
  try{
    assert.equal(e.players,undefined);assert.equal(e.ops,undefined);
    if(physics)e.use(colliders(),rigid());
    await e.start();
    if(physics){
      check('collision summary',()=>assert.equal(e.describe('colliders').colliders.circles,0));
      const wheels=[-1,1].flatMap(x=>[-1,1].map(z=>({position:[x*.5,0,z*.7],radius:.28,drive:true,steer:z>0})));
      const car=e.rigid.addWheeled(body,{wheels});
      car.drive(.2,.1);
      check('step',()=>e.rigid.step(1/60));
      await runFrames(e,3);
      check('gravity',()=>assert.ok(body.position.y<3));
      check('remove',()=>{car.remove();car.remove();assert.equal(e.rigid.vehicles.length,0)});
    }else{
      for(const rig of [followRig,firstPersonRig])check(rig.name,()=>{
        const h=e.cameras.add(rig({target:body}));try{e.cameras._frame(1/60);assert.equal(e.cameras.live(),h);assert.ok(e.camera.position.toArray().every(Number.isFinite))}finally{h.remove()}
      });
    }
  }catch(err){console.log(mode,err.stack);failures.push(err)}
  finally{await e.dispose();body.geometry.dispose();body.material.dispose()}
}
if(failures.length)throw new AggregateError(failures);

const {world}=await import('threedog');
const {characters,quests}=await import('@threedog/kits');
for(const early of [false,true]){
  const e=createEngine({headless:true,width:128,height:96,gameplay:true,streaming:true,tools:true,renderProfile:'unlit-flat',quality:{rt:false,ddgi:false,log:false,upscaler:'off'}});
  const body=new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial());
  try{
    e.scene.add(body);
    e.use(world(),colliders(),quests({log:false,notify:false}));
    const attach=()=>e.use(characters({npcs:false}));
    if(early)attach();
    e.use(rigid());
    await e.start();
    const car=e.rigid.addWheeled(body,{wheels:[-1,1].flatMap(x=>[-1,1].map(z=>({position:[x*.5,0,z*.7],radius:.28,drive:true,steer:z>0})))});
    if(!early)attach();
    await runFrames(e,2);
    assert.equal(e.world.get(car.seatId)?.vehicle,car.id);
    e.unuse('characters');
    assert.ok(!e.world.get(car.seatId));
    assert.ok(!car.gone);
    attach();
    assert.ok(e.world.get(car.seatId));
    car.remove();
    assert.ok(!e.world.get(car.seatId));
    e.dev.counts();
    console.log('PASS vehicle seat attach, detach, reattach',early);
  }finally{await e.dispose();body.geometry.dispose();body.material.dispose()}
}
