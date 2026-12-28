import test from 'node:test';
import assert from 'node:assert/strict';
import {Group, Mesh, Scene, VectorKeyframeTrack, AnimationClip, InterpolateDiscrete} from 'three/webgpu';
import {rootDelta} from '../core/assets/rootMotion.js';
import {sceneVisitor} from '../core/scene/sceneDelta.js';
function motion(track){
  const root=new Group(), bone=new Group();bone.name='Root';root.add(bone);
  const anim={root,states:{walk:{clip:'walk',rootMotion:{bone:'Root'}}}};
  const clip=new AnimationClip('walk',1,[track]);
  return (a,b)=>rootDelta(anim,()=>clip,'walk',a,b,{local:true}).x;
}
test('glTF cubic root translation samples values and tangents across wraps',()=>{
  const track=new VectorKeyframeTrack('Root.position',[0,1],[0,0,0, 0,0,0, 4,0,0, 0,0,0, 2,0,0, 0,0,0]);
  assert.equal(motion(track)(0,0.5),0);
  track.createInterpolant=Object.assign(function(){},{isInterpolantFactoryMethodGLTFCubicSpline:true});
  const delta=motion(track);
  assert.equal(delta(0,0.5),1.5);
  assert.equal(delta(0.5,1.5),2);
  assert.equal(delta(1.5,0.5),-2);
});
test('linear and discrete translation retain their own sampling',()=>{
  const track=new VectorKeyframeTrack('Root.position',[0,1],[0,0,0,2,0,0]);
  assert.equal(motion(track)(0,0.25),0.5);
  track.setInterpolation(InterpolateDiscrete);
  assert.equal(motion(track)(0,0.25),0);
});
test('rejecting a material assignment restores visitor membership',()=>{
  const scene=new Scene(), obj=new Mesh(), original=obj.material,log=[];
  let current=original;
  Object.defineProperty(obj,'material',{configurable:true,get(){return current;},set(m){if(!m)throw Error('invalid');current=m;}});
  scene.add(obj);
  const v=sceneVisitor(scene,{enter(o){if(o===obj)log.push(o.material);},leave(o){if(o===obj)log.push('left');}});
  try{
    v.sync();
    assert.throws(()=>{obj.material=null;},/invalid/);
    v.sync();
    const next=original.clone();obj.material=next;v.sync();
    assert.deepEqual(log,[original,'left',original,'left',next]);
    assert.equal(v.walks,1);
  }finally{v.remove();}
});
test('GLTFLoader cubic root agrees with the loaded interpolant',async t=>{
  const {GLTFLoader}=await import('three/addons/loaders/GLTFLoader.js');
  if(!globalThis.ProgressEvent){
    globalThis.ProgressEvent=class extends Event {};
    t.after(()=>{delete globalThis.ProgressEvent;});
  }
  const bytes=Buffer.from(new Float32Array([0,1, 0,0,0, 0,0,0, 4,0,0, 0,0,0, 2,0,0, 0,0,0]).buffer);
  const file={asset:{version:'2.0'},scene:0,scenes:[{nodes:[0]}],nodes:[{name:'Root'}],
    buffers:[{byteLength:bytes.length,uri:'data:application/octet-stream;base64,'+bytes.toString('base64')}],
    bufferViews:[{buffer:0,byteLength:8},{buffer:0,byteOffset:8,byteLength:72}],
    accessors:[{bufferView:0,componentType:5126,type:'SCALAR',count:2,min:[0],max:[1]},
      {bufferView:1,componentType:5126,type:'VEC3',count:6}],
    animations:[{samplers:[{input:0,output:1,interpolation:'CUBICSPLINE'}],
      channels:[{sampler:0,target:{node:0,path:'translation'}}]}]};
  const result=await new GLTFLoader().parseAsync(file,'');
  const track=result.animations[0].tracks[0], sample=track.createInterpolant(), delta=motion(track);
  for(const x of [0.125,0.5,0.75,1]) assert.equal(delta(0,x),sample.evaluate(x)[0]);
});
