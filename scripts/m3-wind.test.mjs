import assert from 'node:assert/strict';
import { WebGPURenderer, WGSLNodeBuilder, Mesh, BoxGeometry, MeshBasicNodeMaterial, PerspectiveCamera,
  Scene, Float32BufferAttribute, InstancedMesh, InstancedBufferAttribute } from 'three/webgpu';
import RenderObject from 'three/src/renderers/common/RenderObject.js';
import { applyEffects } from '../packages/engine/render/materials.js';
import { createUniforms } from '../packages/engine/render/effects.js';
import { bindUniforms } from '../packages/engine/render/engineUniforms.js';
import { unpatchMaterial } from '../packages/engine/render/patches.js';

// Generate WGSL on CPU only. No device, draw or submission. Skip the GPU bind group cache.
const renderer = new WebGPURenderer({ canvas: { width: 10, height: 10 } });
renderer._bindings = { getSharedBindGroup: group => group };
bindUniforms(renderer, createUniforms());
function compile(object) {
  const builder = new WGSLNodeBuilder(object, renderer);
  builder.scene = new Scene();
  builder.camera = new PerspectiveCamera();
  builder.build();
  return builder.vertexShader;
}
const mat = new MeshBasicNodeMaterial();
applyEffects(mat, { wind: 0.04, clouds: false });
const plain = new BoxGeometry(), weighted = plain.clone().translate(0, 4, 0);
const weights = new Float32Array(plain.attributes.position.count);
for (let i = 0; i < weights.length; ++i) weights[i] = weighted.attributes.position.getY(i) - 3.5;
weighted.setAttribute('windWeight', new Float32BufferAttribute(weights, 1));
const key = geometry => RenderObject.prototype.getGeometryCacheKey.call({ geometry });
assert.notEqual(key(plain), key(weighted));
assert.equal(key(weighted), key(weighted.clone()));
const locations = code => code.match(/@location\(/g).length;
for (const C of [Mesh, InstancedMesh]) {
  const a = new C(plain, mat, 2), b = new C(weighted, mat, 2);
  const plainCode = compile(a), weightedCode = compile(b);
  assert.doesNotMatch(plainCode, /windWeight/);
  assert.equal(weightedCode.match(/max\( windWeight, 0\.0 \)/g)?.length, 1);
  assert.equal(locations(weightedCode), locations(plainCode) + 1);
  assert.doesNotMatch(compile(a), /windWeight/);
  // Renderer forwards these nodes to the shadow override for NodeMaterials.
  const shadow = new MeshBasicNodeMaterial();
  shadow.positionNode = mat.castShadowPositionNode ?? mat.positionNode;
  assert.match(compile(new C(weighted, shadow, 2)), /max\( windWeight, 0\.0 \)/);
  assert.doesNotMatch(compile(new C(plain, shadow, 2)), /windWeight/);
  console.log(C.name, 'vertex inputs', locations(plainCode), '->', locations(weightedCode));
}
const invalid = plain.clone(), mesh = new Mesh(invalid, mat);
for (const bad of [new Float32BufferAttribute([1], 1), new Float32BufferAttribute(weights, 2),
  new InstancedBufferAttribute(weights, 1)]) {
  invalid.setAttribute('windWeight', bad);
  assert.throws(() => compile(mesh), /windWeight needs one scalar per vertex/);
}
unpatchMaterial(mat, 'wind');
assert.doesNotMatch(compile(new Mesh(weighted, mat)), /windWeight/);
applyEffects(mat, { wind: { amplitude: 0.04, tsl: c => c.position }, clouds: false });
assert.doesNotMatch(compile(new Mesh(weighted, mat)), /windWeight/);
console.log('M3 wind: weighted and plain WGSL, layout keys, shadow hooks, validation, removal and custom takeover passed');
