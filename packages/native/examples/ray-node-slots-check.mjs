// Device-free check: ray hit shading ignores TSL node slots, and ignoredNodeSlots names exactly the surface ones.
import assert from 'node:assert/strict';
import MeshStandardNodeMaterial from 'three/src/materials/nodes/MeshStandardNodeMaterial.js';
import { color } from 'three/src/nodes/tsl/TSLBase.js';
import { ignoredNodeSlots } from '../src/raytracing.js';

const plain = new MeshStandardNodeMaterial();
assert.deepEqual(ignoredNodeSlots(plain), []);
const m = new MeshStandardNodeMaterial();
m.colorNode = color(1, 0, 0); m.roughnessNode = color(1, 1, 1); m.aoNode = color(1, 1, 1);
assert.deepEqual(ignoredNodeSlots(m).sort(), ['colorNode', 'roughnessNode']);
console.log('ray-node-slots-check ok');
