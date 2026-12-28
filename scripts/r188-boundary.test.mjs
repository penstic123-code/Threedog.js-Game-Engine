import assert from 'node:assert/strict';
import test from 'node:test';
import { THREE } from '../packages/native/src/core.js';

const { LoftGeometry } = await import('three/addons/geometries/LoftGeometry.js');
const { loft } = await import('threedog');
const { installRaytracingLibrary } = await import('../packages/native/src/ray/lightingModel.js');
const { default: StandardNodeLibrary } = await import('three/src/renderers/webgpu/nodes/StandardNodeLibrary.js');

test('Native, addons and author geometry share one Three instance and native UV convention', () => {
  assert.equal(THREE.REVISION, '188');
  const geo = loft([{z:0,width:2,height:2},{z:1,width:2,height:2},{z:4,width:2,height:2}], {segments:4});
  assert.ok(geo instanceof LoftGeometry && geo instanceof THREE.BufferGeometry);
  assert.equal(geo.attributes.uv.getX(5), 0.25);
  geo.dispose();
});

test('stock lighting survives two Native installs and a foreign renderer in the same process', () => {
  const [a,b,other] = Array.from({length:3}, () => new StandardNodeLibrary());
  const cases = ['Standard','Physical','Lambert','Phong','Toon'].map(family => {
    const type = 'Mesh' + family + 'Material';
    const Stock = THREE['Mesh' + family + 'NodeMaterial'];
    const m = new Stock();
    return { m, type, Stock, model: m.setupLightingModel().constructor };
  });
  const lights = [THREE.DirectionalLight, THREE.PointLight, THREE.SpotLight].map(L => new L());
  const nodes = lights.map(light => light._lightNode);
  installRaytracingLibrary(a);
  for (const [i, light] of lights.entries()) {
    assert.ok(nodes[i]);
    assert.equal(light._lightNode, nodes[i]);
    for (const library of [other, a]) {
      const shadow = light.shadow.shadowNode = THREE.TSL.float(0.35);
      const node = new nodes[i](light);
      node.setupShadow({ renderer: { library, shadowMap: { enabled: true }, raytracing: { shadows: true } }, context: {} });
      assert.equal(node.shadowNode, shadow);
    }
  }
  const hooks = cases.map(({m}) => m.setupLightingModel);
  installRaytracingLibrary(b);
  for (const [i,{m,type,Stock,model}] of cases.entries()) {
    assert.equal(hooks[i], m.setupLightingModel);
    for (const library of [a,b,other]) {
      assert.equal(library.getMaterialNodeClass(type), Stock);
      const renderer = { library };
      assert.equal(m.setupLightingModel({renderer}).constructor, model);
      renderer.engineGI = {ddgi:true};
      assert.equal(m.setupLightingModel({renderer}).constructor === model, library === other);
    }
  }
});

test('Three GPU timing samples scopes without waiting and drops stale readbacks', async () => {
  const { WebGpuTimer } = await import('../packages/engine/core/scene/adaptive.js');
  const pending = [];
  const backend = {
    hasTimestamp: true,
    beginTimer: () => ({}),
    endTimer: () => new Promise(resolve => pending.push(resolve)),
  };
  const t = new WebGpuTimer({ initialized: true, backend });
  const draw = scope => { for (let i = 0; i < 8; i++) { scope.begin(); scope.end(); } };
  draw(t);
  assert.equal(pending.length, 1);
  t.reset();
  pending.shift()({ delta: 19 });
  await new Promise(setImmediate);
  assert.equal(t.ms, null);
  draw(t);
  pending.shift()({ delta: 2.25 });
  await new Promise(setImmediate);
  assert.equal(t.ms, 2.25);
  const pass = t.track({ name: 'air' });
  draw(pass); pass.remove();
  pending.shift()({ delta: 7 });
  await new Promise(setImmediate);
  assert.deepEqual(t.compute, {});
  backend.hasTimestamp = false;
  draw(t);
  assert.equal(pending.length, 0);
  t.dispose();
});
