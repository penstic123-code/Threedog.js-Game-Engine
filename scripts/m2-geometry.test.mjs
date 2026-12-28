import assert from 'node:assert/strict';
import * as T from 'three';
import { mergeColored, bakeVertexAO } from 'threedog';

const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-6, a + ' != ' + b);
const read = (attr, i) => new T.Vector3().fromBufferAttribute(attr, i);
const plane = new T.PlaneGeometry(2, 1);
plane.setAttribute('color', new T.Uint8BufferAttribute([
  128, 0, 1, 51, 0, 255, 0, 102, 0, 0, 255, 153, 255, 255, 255, 204
], 4, true));
const original = plane.clone();
const legacy = mergeColored([[plane]]);
assert.equal(legacy.index, null);
assert.equal(legacy.attributes.position.count, 6);
for (let i = 0; i < 6; i++) near(legacy.attributes.color.getW(i), plane.attributes.color.getW(plane.index.getX(i)));
const pair = mergeColored([[plane], [plane.toNonIndexed(), 0x00ff00]], { indexed: true });
assert.equal(pair.attributes.position.count, 10);
assert.deepEqual([...pair.index.array], [...plane.index.array, 4, 5, 6, 7, 8, 9]);
near(pair.attributes.color.getW(4), 1);
near(pair.attributes.color.getY(4), 1);
const root = new T.Group(), group = new T.Group(), mesh = new T.Mesh(plane, new T.MeshBasicMaterial());
root.position.x = 100;
root.scale.setScalar(4);
group.scale.set(-2, 3, 4);
group.position.y = 3;
mesh.rotation.y = Math.PI / 4;
mesh.updateMatrix();
mesh.matrixAutoUpdate = false;
mesh.material.color.setRGB(0.5, 1, 1);
// An ordinary Three material can disable vertex attributes without removing them.
const plain = mergeColored(mesh);
near(plain.attributes.color.getX(0), 0.5);
assert.equal(plain.attributes.color.itemSize, 3);
mesh.material.vertexColors = true;
root.add(group);
group.add(mesh);
const matrix = new T.Matrix4().compose(group.position, group.quaternion, group.scale).multiply(mesh.matrix);
let calls = 0;
const result = mergeColored(root, { paint(p, n, c, source, i) {
  assert.equal(source, mesh);
  assert.equal(i, calls++);
  near(p.distanceTo(read(plane.attributes.position, i).applyMatrix4(matrix)), 0);
  near(n.distanceTo(read(plane.attributes.normal, i).applyNormalMatrix(new T.Matrix3().getNormalMatrix(matrix))), 0);
  near(c.r, plane.attributes.color.getX(i) / 2);
  if (i === 1) return 0xff0000;
  c.b = 0.5;
} });
assert.equal(calls, 4);
near(result.attributes.color.getX(1), 1);
near(result.attributes.color.getZ(0), 0.5);
near(result.attributes.color.getW(0), 0.2);
assert.deepEqual(result.attributes.uv.array, plane.attributes.uv.array);
for (const g of [result, mergeColored(root, { indexed: false }), mergeColored(root, { flat: true })]) {
  for (let i = 0; i < 6; i += 3) {
    const ids = [i, i + 1, i + 2].map(j => g.index ? g.index.getX(j) : j);
    const tri = new T.Triangle(...ids.map(j => read(g.attributes.position, j)));
    near(tri.getNormal(new T.Vector3()).dot(read(g.attributes.normal, ids[0])), 1);
  }
}
assert.equal(group.children[0], mesh);
assert.deepEqual(plane.index.array, original.index.array);
assert.deepEqual(plane.attributes.color.array, original.attributes.color.array);
const blank = plane.clone().deleteAttribute('uv').deleteAttribute('normal');
assert.throws(() => mergeColored([[plane], [blank]], { indexed: true }), /uv:false/);
const mixed = mergeColored([[plane], [blank]], { indexed: true, uv: false });
assert.equal(mixed.attributes.uv, undefined);
near(mixed.attributes.normal.getZ(5), 1);
assert.equal(blank.attributes.normal, undefined);
assert.throws(() => mergeColored([[plane]], { indexed: true, flat: true }), /flat/);
assert.throws(() => mergeColored(new T.InstancedMesh(plane, mesh.material, 2)), /static/);
assert.throws(() => mergeColored(new T.Mesh(plane.clone().setAttribute('custom', plane.attributes.uv))), /custom/);
const partial = plane.clone();
partial.setDrawRange(0, 3);
assert.throws(() => mergeColored(new T.Mesh(partial)), /drawn/);
const many = mergeColored(Array.from({ length: 16385 }, () => [plane]), { indexed: true });
assert.deepEqual([...many.index.array.slice(-6)], [...plane.index.array].map(i => i + 65536));
const ceiling = new T.PlaneGeometry(100, 100).translate(0, 0, 0.1);
const options = { samples: 32, radius: 2, output: 'occlusion' };
const open = bakeVertexAO(plane, options);
assert.ok(open instanceof Float32Array && open.every(x => x === 0));
const blocked = bakeVertexAO(plane, { ...options, occluders: [ceiling] });
assert.ok(blocked.every(x => x > 0.8 && x <= 1));
assert.equal(plane.boundingSphere, null);
assert.deepEqual(plane.attributes.color.array, original.attributes.color.array);
assert.deepEqual(plane.index.array, original.index.array);
assert.equal(bakeVertexAO(plane, { occluders: [ceiling], radius: 2, strength: 0.5 }), plane);
for (let i = 0; i < 4; i++) {
  near(plane.attributes.color.getW(i), original.attributes.color.getW(i));
  assert.ok(Math.abs(plane.attributes.color.getX(i) - original.attributes.color.getX(i) * (1 - blocked[i] / 2)) <= 1 / 255);
}
assert.throws(() => bakeVertexAO(plane, { output: 'unknown' }), /occlusion/);
console.log('M2 geometry passed: legacy, indexed, hierarchy, reflection, paint, UV, RGBA, 32-bit, AO');
