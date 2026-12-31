// Real Three material/TSL builds only. Never initialize a renderer or load the addon.
import assert from 'node:assert/strict';
import '../src/register.js';
const { default: HLSLNodeBuilder } = await import('../src/HLSLNodeBuilder.js');
const THREE = await import('three/webgpu');
const { float, Fn, vec4, instancedArray, atomicStore, uint } = await import('three/tsl');
const renderer = new THREE.WebGPURenderer({ canvas: { width: 8, height: 8, style: {}, addEventListener() {} } });
renderer._bindings = undefined; // NodeBuilder's standalone bind group path
const depth = new THREE.RenderTarget(8, 8, { count: 0 });
const color = new THREE.RenderTarget(8, 8);
const cutout = new THREE.MeshBasicNodeMaterial({ map: new THREE.Texture(), alphaTest: 0.5 });
function build(material = cutout) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), material);
  const b = new HLSLNodeBuilder(mesh, renderer);
  b.camera = new THREE.PerspectiveCamera();
  b.scene = new THREE.Scene();
  b.context.material = material;
  b.clippingContext = null;
  b.build();
  return b.fragmentShader;
}
function compile(target, material, textures = target?.textures ?? null) {
  renderer.setRenderTarget(target);
  renderer._currentRenderContext = { textures };
  return build(material);
}
const shader = compile(depth);
assert.equal(shader.includes('SV_Target'), false, 'depth-only cutout has no color output');
assert.match(shader, /void main\(/);
assert.match(shader, /\.Sample\([\s\S]*discard;/);
for (const target of [color, null]) assert.match(compile(target), /SV_Target0/);
assert.match(compile(depth, cutout, color.textures), /SV_Target0/);
assert.match(compile(color, cutout, depth.textures), /SV_Target0/);
const writeDepth = new THREE.MeshBasicNodeMaterial();
writeDepth.depthNode = float(0.42);
const explicit = compile(depth, writeDepth);
assert.equal(explicit.includes('SV_Target'), false);
assert.match(explicit, /float fragDepth : SV_Depth;[\s\S]*output.fragDepth = 0.42;[\s\S]*return output;/);
const uav = instancedArray(1, 'uint').toAtomic();
const fragment = new THREE.MeshBasicNodeMaterial();
fragment.fragmentNode = Fn(() => { atomicStore(uav.element(0), uint(7)); return vec4(1); })();
const effects = compile(depth, fragment);
assert.equal(effects.includes('SV_Target'), false);
assert.match(effects, /InterlockedExchange/);
assert.match(compile(color, new THREE.MeshBasicNodeMaterial({ colorWrite: false })), /SV_Target0/);
assert.match(compile(depth, new THREE.MeshBasicNodeMaterial({ alphaToCoverage: true })), /SV_Target0/);
// r188 compileAsync restores the queued state and builds synchronously per item.
const colorShader = compile(color);
renderer._nodes = { nodeFrame: { renderId: 1 } };
const queued = { renderTarget: depth, renderContext: { textures: depth.textures },
  mrt: null, contextNode: renderer.contextNode, item: { material: cutout, side: cutout.side } };
await Promise.resolve();
renderer._beginPreCompile(queued);
try { assert.equal(build(), shader); } finally { renderer._finishPreCompile(); }
assert.equal(build(), colorShader);
console.log('HLSL depth output checks passed');
