// Ownership for optional mesh generators. Capture resources before projects restyle or attach children.
import { BufferAttribute, BufferGeometry } from 'three/webgpu';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { codedError } from '../base/errorHints.js';

const resources = new WeakMap();
const disposed = new WeakSet();
const maps = ['map', 'normalMap', 'roughnessMap', 'metalnessMap', 'aoMap', 'alphaMap', 'emissiveMap', 'bumpMap', 'lightMap'];

function collect(node, family) {
  if (node.isInstancedMesh) return [node]; // Instance buffers belong to the batch. Its template stays borrowed.
  const own = [...(node.userData?.[family + 'OwnedTextures'] ?? [])];
  if (node.geometry) own.push(node.geometry);
  for (const mat of Array.isArray(node.material) ? node.material : [node.material]) {
    if (!mat) continue;
    own.push(mat, ...(mat.userData?.[family + 'OwnedTextures'] ?? []));
    for (const key of maps) {
      const texture = mat[key];
      if (texture && !texture.userData?.[family + 'Shared']) own.push(texture);
    }
  }
  return own;
}

function release(list) {
  for (const item of list) {
    if (!item?.dispose || disposed.has(item)) continue;
    disposed.add(item);
    item.dispose();
  }
}

/** @internal Capture a generator's tree, including detached parts, before returning it. */
export function generatedParts(root, family, materials) {
  function capture(node) {
    const own = collect(node, family);
    for (const child of node.children) own.push(...capture(child));
    resources.set(node, own);
    return own;
  }
  capture(root);
  if (materials !== undefined) {
    try {
      if (!materials || typeof materials !== 'object' || Array.isArray(materials) || materials.isMaterial)
        throw codedError('material-option', family + '.materials expects a map of mesh names to THREE.Material values', TypeError);
      for (const [name, material] of Object.entries(materials)) {
        if (!material?.isMaterial) throw codedError('material-option', family + '.materials.' + name + ' expects a THREE.Material', TypeError);
      }
      root.traverse(node => {
        if (node.isMesh && Object.hasOwn(materials, node.name)) node.material = materials[node.name];
      });
    } catch (error) {
      release(resources.get(root));
      throw error;
    }
  }
  return root;
}

/** @internal For an explicitly supplied custom hierarchy, preserve the existing recursive disposal contract. */
export function disposeParts(root, family) {
  if (!root || typeof root !== 'object') return;
  const owned = resources.get(root);
  if (owned) {
    release(owned);
    resources.set(root, []);
  } else {
    release(collect(root, family));
    for (const child of root.children ?? []) disposeParts(child, family);
  }
  if (root.userData?.[family + 'OwnedTextures']) root.userData[family + 'OwnedTextures'] = [];
}


/** @internal Merge one generated material slot. Consumes private parts, never author geometry.
 * @param {import('three/webgpu').BufferGeometry[]} parts */
export function mergeGeneratedParts(parts) {
  const pieces = [];
  try {
    for (const src of parts) {
      const count = src?.attributes.position?.count;
      if (!count) continue;
      const g = src.index ? src.toNonIndexed() : src;
      pieces.push(g);
      if (!g.attributes.normal) g.computeVertexNormals();
      if (!g.attributes.uv) g.setAttribute('uv', new BufferAttribute(new Float32Array(g.attributes.position.count * 2), 2));
    }
    if (!pieces.length) return new BufferGeometry().setAttribute('position', new BufferAttribute(new Float32Array(0), 3));
    const out = mergeGeometries(pieces);
    if (!out) throw codedError('material-option', 'Expected matching vertex attributes within one material slot', TypeError);
    out.computeBoundingBox();
    out.computeBoundingSphere();
    return out;
  } finally {
    for (const g of new Set([...pieces, ...parts])) g?.dispose();
  }
}
