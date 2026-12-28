// Test the public route from borrowed, indexed geometry to a lit, colored material.
import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { mergeColored, bakeVertexAO } = await import('threedog');

const part = new T.PlaneGeometry(3, 3, 2, 2).deleteAttribute('normal');
const geo = mergeColored([[part, 0xc06030]], { flat: false });
assert.equal(part.attributes.normal, undefined);
assert.equal(geo.attributes.normal.count, part.index.count);
for (let i = 0; i < part.index.count; i++) {
  assert.equal(geo.attributes.normal.getZ(i), 1);
  assert.equal(geo.attributes.uv.getX(i), part.attributes.uv.getX(part.index.getX(i)));
}
bakeVertexAO(part, { samples: 4 });
assert.equal(part.attributes.normal, undefined);
assert.equal(part.attributes.color.count, part.attributes.position.count);
const e = createEngine({ title: 'lit-surface', headless: true, width: 128, height: 128,
  renderProfile: { lighting: 'none', exposure: 'fixed', toneMapping: 'none', ao: true },
  quality: { rt: false, ddgi: false, upscaler: 'off' } });
geo.deleteAttribute('normal');
const positions = new Float32Array([-1.5,-1.5,0, 1.5,-1.5,0, 1.5,1.5,0, -1.5,1.5,0]);
const indices = new Uint8Array([0,1,2, 0,2,3]);   // glTF byte indices must stay byte-sized in author data
const receiver = e.gfx.mesh({ positions, indices, hexColors: new Uint32Array(4).fill(0xc06030) },
  { roughness: 0.55, effects: { lighting: { diffuseResponse: n => n.mul(0.8) } } });
const mat = receiver.material;
const blocker = e.gfx.mesh(new T.BoxGeometry(0.8, 0.8, 0.8));
blocker.position.set(1, 0, 1);
blocker.visible = false;
const basic = new T.MeshBasicMaterial({ vertexColors: true });
const mesh = new T.Mesh(part, mat);
mesh.name = 'sample';
try {
  e.scene.add(mesh);
  const read = () => e.inspectLighting().surfaces;
  assert.equal(read().missingNormals, 1);
  assert.equal(read().examples[0].id, mesh.id);
  e.scene.remove(mesh);
  const rgb = Array(4).fill(new T.Color(0xc06030).toArray()).flat();
  const linear = e.gfx.mesh({ positions, indices, colors: rgb });
  assert.deepEqual(linear.geometry.attributes.color.array, receiver.geometry.attributes.color.array);
  linear.geometry.dispose();
  linear.material.dispose();
  assert.throws(() => e.gfx.mesh({ positions, indices, colors: rgb, hexColors: [] }), /choose hexColors/);
  assert.throws(() => e.gfx.mesh({ positions, indices, colors: [1,2,3,4] }), /hexColors/);
  for (const bad of [-1, 1.5, NaN, 0x1000000])
    assert.throws(() => e.gfx.mesh({ positions, indices, hexColors: [0, bad, 0, 0] }), /hexColors\[1\]/);
  const rgba = new T.PlaneGeometry();
  rgba.setAttribute('color', new T.Uint8BufferAttribute([5,6,7,8, 10,20,30,40, 0,0,0,0, 255,9,8,7], 4, true));
  for (const flat of [false, true]) {
    const combined = mergeColored([[rgba], [receiver.geometry], [rgba, 0xffffff]], { flat });
    const attr = combined.attributes.color;
    assert.equal(attr.itemSize, 4);
    for (let j = 0; j < rgba.index.count; j++) {
      const k = rgba.index.getX(j);
      for (let c = 0; c < 4; c++) {
        assert.equal(attr.getComponent(j, c), Math.fround(rgba.attributes.color.getComponent(k, c)));
        assert.equal(attr.getComponent(j + 6, c), c === 3 ? 1 : Math.fround(rgb[c]));
        assert.equal(attr.getComponent(j + 12, c), 1);
      }
    }
    combined.dispose();
  }
  rgba.dispose();
  assert.equal(receiver.geometry.attributes.position.array, positions);
  assert.equal(receiver.geometry.index.array, indices);
  assert.equal(receiver.geometry.attributes.normal.getZ(0), 1);
  for (const bad of [1.5, -1, 4, 2 ** 32]) {
    assert.throws(() => e.gfx.mesh({ positions, indices: [0, 1, bad] }), /indices\[2\].*0\.\.3/);
  }
  assert.throws(() => e.gfx.mesh({ positions, indices, colors: [1, 1, 1] }), /color/);
  assert.throws(() => e.gfx.mesh({ positions, indices, color: [] }), err => err.code === 'unknown-option' && /colors/.test(err.message));
  const invalid = new T.BufferGeometry().setAttribute('position', new T.BufferAttribute(positions, 3)).setIndex([0,1,4]);
  assert.throws(() => e.gfx.mesh(invalid), /indices\[2\]/);
  assert.equal(invalid.attributes.normal, undefined);
  invalid.setIndex(new T.Float32BufferAttribute([0, 1, 2], 1));
  assert.throws(() => e.gfx.mesh(invalid), /Uint8Array/);
  invalid.dispose();
  assert.equal(receiver.parent, null);
  assert.equal(mat.vertexColors, true);
  assert.throws(() => e.gfx.mesh(geo, { roughnes: 0.4 }), /roughnes/);
  assert.throws(() => e.gfx.mesh(geo, { effects: { lighting: { diffuseResponse: () => 1 } } }), /float node/);
  assert.equal(geo.attributes.normal, undefined);
  const copy = e.gfx.mesh(geo, { color: 0xa05030, roughness: 0.35 });
  assert.equal(copy.material.color.getHex(), 0xa05030);
  assert.equal(copy.material.roughness, 0.35);
  assert.equal(copy.geometry, geo);
  assert.ok(geo.attributes.normal);
  copy.material.dispose();
  assert.ok(receiver.receiveShadow && blocker.castShadow);
  assert.throws(() => e.gfx.mesh(new T.BufferGeometry()), /triangle/);
  e.scene.add(receiver, blocker);
  e.scene.overrideMaterial = basic;
  assert.equal(read().basic, 1);
  assert.equal(read().bypassAO, 1);
  e.scene.overrideMaterial = null;
  e.gfx.terms.overrideDiffuseResponse({ direct: n => n.mul(0), indirect: rgb => rgb.mul(0.75) });
  assert.equal(e.inspectLighting().projectDiffuse.receivers.mixed, 1);
  const lamp = new T.DirectionalLight(0xffffff, 2);
  lamp.position.set(4, 0, 4);
  lamp.castShadow = true;
  e.scene.add(lamp, new T.AmbientLight(0xffffff, 0.15));
  e.camera.position.set(0, 0, 4);
  e.camera.lookAt(0, 0, 0);
  await e.start();
  const sample = async () => {
    await runFrames(e, 3);
    const offset = (64 * 128 + 64) * 4;
    return [...e.renderer.readPixels().slice(offset, offset + 3)];
  };
  const front = await sample();
  blocker.visible = true;
  const shadow = await sample();
  blocker.visible = false;
  lamp.position.z = -4;
  const back = await sample();
  console.log(JSON.stringify({ gpu: e.describe().renderer.gpu, surfaces: read(), front, shadow, back }));
  assert.equal(read().lit, 1);
  assert.equal(read().missingNormals, 0);
  assert.equal(read().bypassAO, 0);
  assert.ok(Math.max(...shadow) < Math.max(...front) * 0.8);
  assert.ok(Math.max(...front) - Math.min(...front) > 25);
  assert.ok(Math.max(...back) > 0 && Math.max(...front) > Math.max(...back) + 25);
} finally {
  await e.dispose();
  for (const item of [part, geo, receiver.geometry, mat, basic, blocker.geometry, blocker.material]) item.dispose();
}
