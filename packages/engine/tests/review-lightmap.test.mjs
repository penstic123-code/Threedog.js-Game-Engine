import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { readManifest, geometryHash, registerHash, FORMAT, VERSION, CONTENT_INDIRECT } from '../render/lightmapFormat.js';
import { lightsSignature, lightLevels } from '../render/lightmapSign.js';

const base = {format:FORMAT,version:VERSION,content:CONTENT_INDIRECT,settings:{page:64,padding:1,chunk:32},pt:'valid',keys:[{id:'day'}],lightGroups:[{name:'group',lights:[{key:'lamp',intensity:0}]}],layers:['a'],pages:[],meshes:[],signature:{lights:'a',sky:'b',settings:'c'}};
test('lightmap rejects malformed groups and non-number chunk sizes before mount',()=>{
  assert.equal(readManifest(base),base);
  for (const chunk of ['32',Infinity,0]) assert.throws(()=>readManifest({...base, settings:{...base.settings,chunk}}));
  for (const bad of [null,{}, {key:'light',intensity:NaN}, {key:'light',intensity:1,color:'white'}])
    assert.throws(()=>readManifest({...base,lightGroups:[{name:'group',lights:[bad]}]}));
});
test('lightmap hash follows buffer identity and upload versions except registered layouts',()=>{
  const g=new T.PlaneGeometry();
  const h=geometryHash(g);
  g.attributes.position.setX(0,8); g.attributes.position.needsUpdate=true;
  assert.notEqual(geometryHash(g),h);
  assert.equal(geometryHash(g),geometryHash(g.clone()));
  g.setIndex([1,0,2]); assert.equal(geometryHash(g),geometryHash(g.clone()));
  registerHash(g,h);g.index.needsUpdate=true;
  assert.equal(geometryHash(g),h);
});
for (const Type of [T.SpotLight,T.DirectionalLight]) test('bake signature tracks target direction: '+Type.name,()=>{
  const scene=new T.Scene(),light=new Type();
  scene.add(light,light.target);scene.updateMatrixWorld(true);
  const fixed=lightsSignature(scene), moving=lightsSignature(scene,true);
  light.target.position.x=3;scene.updateMatrixWorld(true);
  assert.notEqual(lightsSignature(scene),fixed);
  assert.equal(lightsSignature(scene,true)===moving,light.isDirectionalLight===true);
});
test('sunlight follows visibility of ancestors and scene membership',()=>{
  const scene=new T.Scene(),parent=new T.Group(),sun=new T.DirectionalLight();
  scene.add(parent);parent.add(sun);
  const level=()=>lightLevels({scene},[sun]).sun;
  assert.equal(level(),1);
  parent.visible=false;assert.equal(level(),0);
  parent.visible=true;parent.removeFromParent();assert.equal(level(),0);
});
