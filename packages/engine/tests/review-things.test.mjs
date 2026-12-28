import test from 'node:test';
import assert from 'node:assert/strict';
import {Scene,Group} from 'three/webgpu';
import {Things} from '../core/scene/things.js';
import {sceneMethods} from '../core/scene/sceneMethods.js';
function setup() {
  const e={scene:new Scene(), add:sceneMethods.add};
  e._things=new Things(e);
  return e;
}
test('late setup honors saved removal and can restore the same object',()=>{
  const e=setup(), obj=new Group();
  e._things.load({removed:['a'],set:{a:{scale:[2,3,4]}}});
  e.add(obj,{id:'a'});
  assert.equal(obj.parent,null);
  assert.deepEqual(obj.scale.toArray(),[2,3,4]);
  const other=new Group();
  e.add(obj,other);
  assert.deepEqual(e.scene.children,[other]);
  e._things.load({});
  assert.equal(obj.parent,e.scene);
  assert.deepEqual(obj.scale.toArray(),[1,1,1]);
});
for(const patch of [{position:[1]}, {rotation:[1,NaN,1]}, {scale:[1,2,3,4]}, {visible:1}, {scale:[1,,2]}]){
  test('invalid '+Object.keys(patch)[0]+' fails before changing live objects',()=>{
    const e=setup(), obj=e.add(new Group(),{id:'a'});
    e._things.load({set:{a:{position:[4,5,6]}}});
    assert.throws(()=>e._things.load({set:{a:{visible:false},late:patch}}),{code:'save-bad-record'});
    assert.deepEqual(obj.position.toArray(),[4,5,6]);assert.equal(obj.visible,true);
  });
}
test('saved IDs that overlap inherited names round trip as own keys',()=>{
  const e=setup(), set=JSON.parse('{"constructor":{"visible":false},"__proto__":{"position":[1,2,3]}}');
  e._things.load({set});
  assert.deepEqual(e._things.save().set,set);
  const obj=e.add(new Group(),{id:'__proto__'});
  assert.deepEqual(obj.position.toArray(),[1,2,3]);
  assert.deepEqual(e._things.save().set,set);
});
test('the removed id remains removed when the first instance is forgotten',()=>{
  const e=setup(), a=e.add(new Group(),{id:'door'});
  e._things.load({removed:['door']});
  e._things.forget(a);
  const b=e.add(new Group(),{id:'door'});
  assert.equal(b.parent,null);
  e._things.unhide('door');assert.equal(b.parent,e.scene);
});
