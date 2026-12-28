import test from 'node:test';
import assert from 'node:assert/strict';
import { Stream } from '../core/stream/Stream.js';
import { Scene, Group } from 'three/webgpu';

function setup() {
  const scene=new Scene(),byObj=new Map(),obj=new Group(),jobs=[];
  const engine={scene,_runtime:{closed:false},_things:{byObj,forget:o=>byObj.delete(o)},
    jobs:{add:fn=>{jobs.push(fn);return Promise.resolve();}},gfx:{prepareStep:()=>null},
    add(o,opts){scene.add(o);byObj.set(o,opts);},remove(o){o.removeFromParent();byObj.delete(o);}};
  const stream=new Stream(engine);
  const add=dispose=>stream.add({position:[0,0,0],build:()=>obj,...(dispose && {dispose})});
  const build=h=>{stream._build(h,0);jobs.shift()();};
  return {stream,scene,byObj,obj,add,build};
}
for(const first of [0,1])test('last stream holder releases the original attachment, removal order '+first,()=>{
  const {stream,scene,byObj,obj,add,build}=setup();
  const hs=[add(),add()];hs.forEach(build);
  hs[first].remove();assert.equal(obj.parent,scene);assert.equal(byObj.size,1);
  hs[1-first].remove();assert.equal(obj.parent,null);assert.equal(byObj.size,0);assert.equal(stream.live.size,0);
});
test('two handles leave an externally parented model alone',()=>{
  const {scene,obj,add,build}=setup();scene.add(obj);
  const a=add(),b=add();build(a);build(b);a.remove();b.remove();
  assert.equal(obj.parent,scene);
});
test('removing the handle in added cancels in-flight attachment once',()=>{
  const {stream,byObj,obj,add,build}=setup();let n=0;
  const h=add(()=>n++);obj.addEventListener('added',()=>h.remove());build(h);h.remove();
  assert.equal(n,1);assert.equal(stream.live.size,0);assert.equal(stream.queued,0);
  assert.equal(h.built,false);assert.equal(byObj.size,0);assert.equal(obj.parent,null);
});
test('replacement claimed inside added keeps ownership after original cancellation',()=>{
  const {stream,scene,byObj,obj,add,build}=setup();
  const a=add(),b=add();
  obj.addEventListener('added',()=>{a.remove();build(b);});
  build(a); assert.equal(stream.live.size,1);assert.equal(obj.parent,scene);
  b.remove();assert.equal(byObj.size,0);assert.equal(obj.parent,null);
});
