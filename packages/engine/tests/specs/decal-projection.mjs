// [guard] engine.gfx.decals projection (modules/decals/Decals.js): one handedness and one roll sense for the mesh path and the ground grid,
// InstancedMesh props clipped per instance, and a named mesh that cannot take the decal gets none instead of a flat mark on the ground below.
import * as THREE from 'three';
import { decals } from '../../modules/decals/index.js';

function setup() {
  const scene = new THREE.Scene();
  const engine = {
    scene, tier: 'high', time: { frozen: false }, _runtime: { adopt: () => false, release() {} },
    i18n: { set() {} }, assets: { useTexture() {} }, rays: { statics: new Set(), cast: () => null },
    ground: { height: () => 0 },
    events: { on() { return { remove() {} }; } },
    // the module's two shared points ('decals.enabled' on, 'gfx.decals' at its high level): what it defines and reads, nothing changes them here
    mod: { define: () => ({ point: { watch: () => ({ remove() {} }) }, remove() {} }), has: () => true, get: name => ({ value: () => (name === 'gfx.decals' ? 'high' : true) }) },
  };
  const mod = decals();
  return { scene, mod, api: mod.install(engine, { track: h => h }) };
}
const N = (x, y, z) => new THREE.Vector3(x, y, z);
const mat = () => new THREE.MeshLambertMaterial();

// worst error of u - 0.5 = dot(p - c, uAxis) / size and v - 0.5 = dot(p - c, vAxis) / size over the decal's vertices (in its parent's space)
function uvError(mesh, c, uAxis, vAxis, size) {
  const p = mesh.geometry.attributes.position, uv = mesh.geometry.attributes.uv, v = new THREE.Vector3();
  let worst = 0;
  for (let i = 0; i < p.count; i++) {
    v.fromBufferAttribute(p, i).add(mesh.position).sub(c);
    worst = Math.max(worst, Math.abs(uv.getX(i) - 0.5 - v.dot(uAxis) / size), Math.abs(uv.getY(i) - 0.5 - v.dot(vAxis) / size));
  }
  return p.count ? worst : Infinity;
}

export const specs = [
  {
    name: '[guard] decal projection: not mirrored, one roll sense on meshes and ground, instanced props clipped, no silent ground fallback',
    notRealWebGPU: 'Node geometry checks',
    url: '/tests/threads/',
    async run({ check }) {
      const { scene, mod, api } = setup();

      // 1. a wall facing +z: seen from the front, u runs to +x and v up (three's decals example)
      const wall = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 1), mat());
      scene.add(wall); wall.updateMatrixWorld(true);
      const w = api.add({ point: N(0, 0, 0.5), normal: N(0, 0, 1), object: wall }, { size: 1 });
      const wallErr = uvError(w.object, N(0, 0, 0.5), N(1, 0, 0), N(0, 1, 0), 1);
      check('decals: a decal on a wall is not mirrored (u along +x, v up seen from the normal side)', wallErr < 1e-4, String(wallErr));

      const count = w.object.geometry.attributes.position.count;
      w.object.name = 'renamed';
      for (let i = 0; i < 3; i++) {
        const next = api.add({ point: N(0, 0, 0.5), normal: N(0, 0, 1), object: wall }, { size: 1 });
        check('overlapping marks project onto the wall alone ' + i, next.object.parent === wall && next.object.geometry.attributes.position.count === count);
      }

      // 2. roll pi/2 on a floor mesh and on the ground grid turns the same way, the same sense as rotation.y: u -> -z, v (top) -> -x
      const floor = new THREE.Mesh(new THREE.BoxGeometry(10, 1, 10), mat());
      floor.position.set(0, -10.5, 0); scene.add(floor); floor.updateMatrixWorld(true);
      const f = api.add({ point: N(0, -10, 0), normal: N(0, 1, 0), object: floor }, { size: 1, roll: Math.PI / 2 });
      const g = api.add([20, 0, 20], { size: 1, roll: Math.PI / 2, offset: 0 });
      const meshErr = uvError(f.object, N(0, -10, 0).sub(floor.position), N(0, 0, -1), N(-1, 0, 0), 1);
      const gridErr = uvError(g.object, N(20, 0, 20), N(0, 0, -1), N(-1, 0, 0), 1);
      check('decals: roll turns the mesh path and the ground grid the same way', meshErr < 1e-4 && gridErr < 1e-4, JSON.stringify({ meshErr, gridErr }));

      // 3. a hit on an InstancedMesh prop (engine.gfx.batching) clips that instance's box top, in world space
      const inst = new THREE.InstancedMesh(new THREE.BoxGeometry(1, 1, 1), mat(), 2);
      inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(-30, 0.5, 0));
      inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(-40, 0.5, 0));
      scene.add(inst); inst.updateMatrixWorld(true);
      const ih = api.add({ point: N(-40, 1, 0), normal: N(0, 1, 0), object: inst, instanceId: 1 }, { size: 0.5 });
      const ip = ih.object.geometry.attributes.position;
      let topErr = 0;
      for (let i = 0; i < ip.count; i++) topErr = Math.max(topErr, Math.abs(ip.getY(i) + ih.object.position.y - 1), Math.abs(ip.getX(i) + ih.object.position.x + 40) > 0.26 ? 1 : 0);
      check('decals: a hit on an InstancedMesh instance clips that instance', ih.object.parent === scene && ip.count > 0 && topErr < 1e-4, JSON.stringify({ verts: ip.count, topErr }));

      // 4. a skinned mesh, or a named mesh the box misses: no decal (never a flat mark on the ground under it)
      const skinned = new THREE.SkinnedMesh(new THREE.BoxGeometry(1, 2, 1), mat());
      skinned.position.set(50, 1, 0); scene.add(skinned); skinned.updateMatrixWorld(true);
      const before = api._count();
      const sh = api.add({ point: N(50, 1, 0.5), normal: N(0, 0, 1), object: skinned });
      const mh = api.add({ point: N(0, 0, 80), normal: N(0, 0, 1), object: wall });
      check('decals: a SkinnedMesh hit or a named mesh with no triangles in the box makes no decal',
        sh.object === null && mh.object === null && api._count() === before, JSON.stringify({ skinned: !!sh.object, missed: !!mh.object, count: api._count() }));
      mod.dispose();
    },
  },
];
