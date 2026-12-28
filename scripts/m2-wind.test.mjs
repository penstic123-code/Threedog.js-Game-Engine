import assert from 'node:assert/strict';
import { BoxGeometry, MeshStandardMaterial, Mesh, InstancedMesh } from 'three/webgpu';
import { vec3, float, modelWorldMatrixInverse } from 'three/tsl';
import { createUniforms, createPhases, advancePhases } from '../packages/engine/render/effects.js';
import { bindUniforms } from '../packages/engine/render/engineUniforms.js';
import { applyEffects } from '../packages/engine/render/materials.js';
import { patchesOf, unpatchMaterial } from '../packages/engine/render/patches.js';
import { wind } from '../packages/engine/render/fx/wind.tsl.js';

const U = createUniforms(), other = createUniforms(), renderer = { isRenderer: true };
const e = { gfx: { uniforms: U }, _phases: createPhases(U) };
bindUniforms(renderer, U);
assert.equal(U.uWindGust.value, 0);
U.uWindDir.value.set(0, -1);
U.uWindGust.value = 0.5;
assert.notDeepEqual(U.uWindDir.value, other.uWindDir.value);
U.uTime.value = 1;
advancePhases(e);
const phase = U.uWindPhase.value.clone();
assert.ok(phase.length() > 0);
U.uWind.value = 2;
advancePhases(e);
assert.deepEqual(U.uWindPhase.value, phase);

const geo = new BoxGeometry(), mat = new MeshStandardMaterial();
applyEffects(mat, { wind: 0.04, clouds: false });
const [patch] = patchesOf(mat);
assert.equal(patch.name, 'wind');
assert.equal(patch.shadow, true);
for (const object of [new Mesh(geo, mat), new InstancedMesh(geo, mat, 4)]) {
  for (const shadow of [object.customDepthMaterial, object.customDistanceMaterial]) {
    assert.equal(patchesOf(shadow)[0].tsl.position, patch.tsl.position);
  }
  // Execute the TSL callback and inspect its real graph without a GPU.
  const args = [vec3(0, 1, 0), vec3(0), float(0.04)];
  const result = wind(...args).shaderNode.jsFunc(args, { object, renderer, needsPreviousData: () => true });
  const graph = new Set();
  result.traverse(node => graph.add(node));
  for (const signal of [U.uWindDir, U.uWindGust, U.uWindPhase, U.uWind, modelWorldMatrixInverse]) assert.ok(graph.has(signal));
  assert.equal(graph.has(other.uWindDir), false);
  assert.deepEqual([...graph].filter(n => n.threedogLabel).map(n => n.column).sort(), object.isInstancedMesh ? [0,1,2] : []);
}
unpatchMaterial(mat, 'wind');
assert.equal(new Mesh(geo, mat).customDepthMaterial, undefined);
console.log('M2 wind: shared direction and gust graph, phase, instance axes, shadow and removal passed');


const { Effect, NEUTRAL } = await import('../packages/engine/modules/particles/effect.js');
const { Vector3 } = await import('three/webgpu');
const sys = {engine: { add() {}, remove() {}, gfx: e.gfx }, _dir:new Vector3(), _up:new Vector3(), _t1:new Vector3(), _t2:new Vector3()};
function drift(windDir) {
  const opts={...NEUTRAL,max:1,speed:0,gravity:0,wind:1,windDir};
  const fx=new Effect(sys,'dust',opts);
  fx.spawn(new Vector3(),1,opts);
  fx.update(.2);
  fx._drop();
  return fx.pos;
}
const dust=drift(null), local=drift([1,0,0]);
assert.ok(dust[2]<0 && dust[0]===0);
assert.ok(local[0]>0 && local[2]===0);

const {weather}=await import('@threedog/kits/open-world');
const [state,draw]=weather({types:{clear:{wind:1}},start:'clear'});
const channels=new Map();
const register=(key,fn)=>{
  assert.ok(!channels.has(key),key);
  channels.set(key,fn);
  return {remove(){channels.delete(key)}};
};
const engine={i18n:{set(){}},events:{emit(){}},audio:{condition:register,measure:register},
  mod:{define(){}},gfx:{quality:{autoStep(){}}}};
const ctx={track(){},saves:{define(){}}};
engine.weather=state.install(engine,ctx);
draw.install(engine,ctx);
draw.dispose(engine);
assert.equal(channels.get('wind')(),1);
assert.ok(channels.get('weather')('clear'));
