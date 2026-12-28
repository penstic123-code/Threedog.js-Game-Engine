import assert from 'node:assert/strict';
import * as T from 'three/webgpu';
import { context } from 'three/tsl';
import '../../engine/core/scene/sceneDelta.js';
import { captureSteps } from '../../engine/render/probeCapture.js';

const scene = new T.Scene();
const a = new T.Mesh(), b = new T.Mesh();
scene.add(a, b);
const parent = context({ appMarker: true });
const renderer = { contextNode: parent };
const run = opts => captureSteps({ scene, renderer }, { counts: [1,1,1], resolution: 8, ...opts }).next();
let calls = 0;
assert.throws(() => run({ include() {
  if (++calls === 2) throw Error('include failed');
  return false;
} }), /include failed/);
console.log(JSON.stringify({ calls, visible: [a.visible, b.visible] }));
assert.ok(a.visible && b.visible && renderer.contextNode === parent);
const contexts = [];
const fail = () => assert.throws(() => run({ include: () => false, around() {
  contexts.push(renderer.contextNode);
  throw Error('setup failed');
} }), /setup failed/);
fail();
fail();
parent.needsUpdate = true;
fail();
assert.equal(contexts[0], contexts[1]);
assert.notEqual(contexts[1], contexts[2]);
assert.ok(contexts.every(n => n.getFlowContextData().appMarker && n.getFlowContextData().threedogProbeCapture));
assert.ok(a.visible && b.visible && renderer.contextNode === parent);
console.log('PASS probe context reuse, parent revision and rollback');
