// A generator owns what it creates. A game's replacement and an instance's template are borrowed.
import assert from 'node:assert/strict';
import { MeshBasicNodeMaterial, Texture, Mesh, BoxGeometry } from 'three/webgpu';
import { createModularBuilding, disposeArch } from '@threedog/arch';
import { createTree, createFloraInstances, disposeFlora } from '@threedog/flora';

function count(obj) {
  let n = 0;
  obj.addEventListener('dispose', () => n++);
  return () => n;
}
const ink = new MeshBasicNodeMaterial();
ink.map = new Texture();
const inkDisposed = count(ink), textureDisposed = count(ink.map);
const house = createModularBuilding({ materials: { roof: ink } });
assert.equal(house.group.getObjectByName('roof').material, ink);
const tree = createTree({ procedural: true, detail: 'low', materials: { leaves: ink } });
assert.equal(tree.getObjectByName('leaves').material, ink);
assert.throws(() => createModularBuilding({ materials: { walls: 'red' } }), /materials.walls/);
const wall = house.group.getObjectByName('walls'), wood = tree.getObjectByName('branches');
const wallDisposed = count(wall.material), woodDisposed = count(wood.material);
wall.material = wood.material = ink;
const extra = new Mesh(new BoxGeometry(), ink);
const extraDisposed = count(extra.geometry);
house.group.add(extra);
const grove = createFloraInstances(tree, [{ x: 1 }]);
const instDisposed = count(grove.children[0]), geoDisposed = count(wood.geometry);
disposeFlora(grove);
disposeFlora(grove);
const early = [geoDisposed(), instDisposed(), inkDisposed()];
house.dispose();
disposeArch(house.group);
disposeFlora(tree);
disposeFlora(tree);
const final = [wallDisposed(), woodDisposed(), geoDisposed(), inkDisposed(), textureDisposed(), extraDisposed()];
console.log({early, final});
assert.deepEqual(early, [0, 1, 0]);
assert.deepEqual(final, [1, 1, 1, 0, 0, 0]);
extra.geometry.dispose();
ink.map.dispose();
ink.dispose();
console.log('PASS generated resource ownership');
