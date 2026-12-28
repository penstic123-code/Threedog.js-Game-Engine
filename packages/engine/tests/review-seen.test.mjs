import test from 'node:test';
import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import {drawChecks} from '../core/inspect/InspectScene.js';
import {inspectSeen} from '../core/inspect/InspectSeen.js';
const fixture=()=>{
  const scene=new T.Scene(), camera=new T.PerspectiveCamera(60,1,.1,100);
  camera.position.z=5;camera.updateMatrixWorld();
  const mesh=new T.Mesh(new T.PlaneGeometry(2,2),new T.MeshStandardMaterial());
  scene.add(mesh);
  const e={scene,camera,renderer:{shadowMap:{enabled:true}}};
  return {scene,e,mesh,seen:()=>inspectSeen(e,mesh),drawn:()=>drawChecks(e,mesh)[0].drawn};
};
test('material array requires an active group within drawRange',()=>{
  const {mesh,drawn}=fixture();
  mesh.material=[mesh.material];
  assert.equal(drawn(),false);mesh.geometry.addGroup(0,3,0);assert.ok(drawn());
  mesh.geometry.setDrawRange(3,3);assert.equal(drawn(),false);
});
test('instance transforms take precedence over an existing geometry sphere',()=>{
  const {e,scene,mesh}=fixture();mesh.geometry.computeBoundingSphere();
  const o=new T.InstancedMesh(mesh.geometry,mesh.material,1);
  o.setMatrixAt(0,new T.Matrix4().makeTranslation(500,0,0));scene.add(o);
  assert.equal(drawChecks(e,o)[0].drawn,false);
});
test('only the ray-hit material can hide the target',()=>{
  const {scene,seen}=fixture();
  const g=new T.PlaneGeometry(4,4);g.addGroup(0,6,0);
  const glass=new T.MeshBasicMaterial({transparent:true,opacity:.2});
  const cover=new T.Mesh(g,[glass,new T.MeshBasicMaterial()]);cover.position.z=1;scene.add(cover);
  assert.equal(seen().visible,1);glass.opacity=1;assert.equal(seen().visible,0);
});
test('zero shadow strength or disabled reception never blocks direct light',()=>{
  const {scene,mesh,seen}=fixture();
  const light=new T.DirectionalLight();light.name='sun';light.position.z=4;light.position.y=0;light.castShadow=true;
  const wall=new T.Mesh(new T.PlaneGeometry(5,5),new T.MeshStandardMaterial());wall.position.z=1;wall.castShadow=true;scene.add(light,light.target,wall);
  assert.equal(seen().lights.sun,1);mesh.receiveShadow=true;assert.equal(seen().lights.sun,0);
  light.shadow.intensity=0;assert.equal(seen().lights.sun,1);
});
test('inspecting shadows leaves live shadow matrices untouched',()=>{
  const {scene,seen,mesh}=fixture();mesh.castShadow=true;
  const sun=new T.DirectionalLight();sun.position.set(0,0,4);sun.castShadow=true;
  scene.add(sun,sun.target);
  for(const auto of [false,true]){
    sun.shadow.autoUpdate=auto;
    const before=sun.shadow.matrix.clone(),pos=sun.shadow.camera.position.clone();
    seen();assert.ok(before.equals(sun.shadow.matrix));assert.ok(pos.equals(sun.shadow.camera.position));
  }
});
