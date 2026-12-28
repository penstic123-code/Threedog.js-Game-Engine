import '../src/register.js';
import assert from 'node:assert/strict';
const { ScenePass } = await import('../src/quality/ScenePass.js');
const { useLighting } = await import('../../engine/render/fx/postWebGPU.tsl.js');
const { Scene, PerspectiveCamera } = await import('three/webgpu');
const { context } = await import('three/tsl');

const pass = new ScenePass(new Scene(), new PerspectiveCamera());
const base = { host: true };
pass.contextNode = context(base);
const ao = [], ssr = [];
useLighting(ao, pass, context({ ao: 1 }));
useLighting(ssr, pass, context({ reflection: 1 }));
ao[0].dispose();
assert.deepEqual(pass.contextNode.value, { host: true, reflection: 1 });
pass.dispose();
ssr[0].dispose();
assert.equal(pass.contextNode, null);

// A late release must not change a replacement context on the same host.
const host = { contextNode: null }, old = [], next = [];
useLighting(old, host, context({ old: true }));
host.contextNode = context(base);
useLighting(next, host, context({ next: true }));
old[0].dispose();
assert.deepEqual(host.contextNode.value, { host: true, next: true });
next[0].dispose();
assert.equal(host.contextNode.value, base);
console.log('PASS lighting owner teardown and replacement');
