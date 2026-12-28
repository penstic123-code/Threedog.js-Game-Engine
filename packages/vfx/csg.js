// CSG boolean operations built on three-bvh-csg (WebGPU + WebGL2 compatible).
import * as THREE from 'three/webgpu';
import { ADDITION, Brush, Evaluator, INTERSECTION, SUBTRACTION } from 'three-bvh-csg/src/index.js';
import { disposeMaterial, makeStandardMaterial, normalizeOpts, prepareCsgGeometry } from './common.js';

const OP_MAP = {
  union: ADDITION,
  addition: ADDITION,
  add: ADDITION,
  subtract: SUBTRACTION,
  subtraction: SUBTRACTION,
  difference: SUBTRACTION,
  intersect: INTERSECTION,
  intersection: INTERSECTION,
};

/**
 * Extract cloned compatible BufferGeometry and optional baked transform from a Mesh or BufferGeometry.
 * @param {THREE.Mesh | THREE.BufferGeometry} target
 * @param {boolean} applyTransform
 * @param {THREE.Matrix4 | undefined} explicitMatrix
 * @param {string} label
 * @param {boolean} useGroups
 * @returns {{ geometry: THREE.BufferGeometry, sourceMaterial: THREE.Material | THREE.Material[] | null }}
 */
function extractOperand(target, applyTransform, explicitMatrix, label, useGroups) {
  if (!target) {
    throw new TypeError(`csgBoolean(): ${label} must be a THREE.Mesh or THREE.BufferGeometry`);
  }
  let rawGeo = null;
  let sourceMaterial = null;
  let matrix = explicitMatrix ?? null;

  if (target.isMesh) {
    rawGeo = target.geometry;
    sourceMaterial = target.material ?? null;
    if (!matrix && applyTransform) {
      target.updateWorldMatrix(true, false);
      matrix = target.matrixWorld;
    }
  } else if (target.isBufferGeometry) {
    rawGeo = target;
  } else {
    throw new TypeError(`csgBoolean(): ${label} must be a THREE.Mesh or THREE.BufferGeometry`);
  }

  if (Array.isArray(sourceMaterial) && (!useGroups || !sourceMaterial.length)) sourceMaterial = sourceMaterial[0] ?? null;
  const geometry = prepareCsgGeometry(rawGeo, Array.isArray(sourceMaterial));
  if (matrix && !matrix.equals(IDENTITY_MATRIX)) {
    geometry.applyMatrix4(matrix);
    geometry.computeVertexNormals();
  }
  return { geometry, sourceMaterial };
}

const IDENTITY_MATRIX = new THREE.Matrix4();

/**
 * Perform a CSG boolean operation ('union' | 'subtract' | 'intersect') between two Meshes or BufferGeometries.
 * Disposes all temporary Brush and intermediate geometries in try/finally.
 *
 * @param {THREE.Mesh | THREE.BufferGeometry} targetA
 * @param {THREE.Mesh | THREE.BufferGeometry} targetB
 * @param {'union' | 'subtract' | 'intersect'} op
 * @param {{
 *   material?: THREE.Material,
 *   useGroups?: boolean,
 *   applyTransform?: boolean,
 *   matrixA?: THREE.Matrix4,
 *   matrixB?: THREE.Matrix4,
 *   center?: boolean,
 * }} [opts]
 * @returns {{ geometry: THREE.BufferGeometry, mesh: THREE.Mesh, dispose: () => void }}
 */
export function csgBoolean(targetA, targetB, op, opts = {}) {
  const o = normalizeOpts(opts);
  const key = typeof op === 'string' ? op.toLowerCase() : '';
  const csgOp = OP_MAP[key];
  if (csgOp === undefined) {
    throw new RangeError(`csgBoolean(): unsupported operation ${JSON.stringify(op)}; expected 'union', 'subtract', or 'intersect'`);
  }

  const applyTransform = o.applyTransform !== false;
  const useGroups = Boolean(o.useGroups);
  let geoA = null;
  let geoB = null;
  let brushA = null;
  let brushB = null;
  let resultBrush = null;
  const ownedMats = [];
  let succeeded = false;

  try {
    const opA = extractOperand(targetA, applyTransform, o.matrixA, 'targetA', useGroups);
    geoA = opA.geometry;
    const opB = extractOperand(targetB, applyTransform, o.matrixB, 'targetB', useGroups);
    geoB = opB.geometry;

    let matA = opA.sourceMaterial;
    let matB = opB.sourceMaterial;
    if (useGroups && !o.material) {
      if (!matA) {
        matA = makeStandardMaterial({ color: 0xb8b2a6, roughness: 0.6, metalness: 0.1 });
        ownedMats.push(matA);
      }
      if (!matB) {
        matB = makeStandardMaterial({ color: 0x9aa6b8, roughness: 0.6, metalness: 0.1 });
        ownedMats.push(matB);
      }
    }

    brushA = matA ? new Brush(geoA, matA) : new Brush(geoA);
    brushB = matB ? new Brush(geoB, matB) : new Brush(geoB);
    brushA.updateMatrixWorld(true);
    brushB.updateMatrixWorld(true);

    const evaluator = new Evaluator();
    evaluator.attributes = ['position', 'normal', 'uv'];
    evaluator.useGroups = useGroups;

    resultBrush = evaluator.evaluate(brushA, brushB, csgOp);
    const outGeometry = resultBrush.geometry.clone();
    if (!outGeometry.attributes.normal) {
      outGeometry.computeVertexNormals();
    }
    if (o.center) {
      outGeometry.computeBoundingBox();
      if (outGeometry.boundingBox) {
        const c = new THREE.Vector3();
        outGeometry.boundingBox.getCenter(c);
        outGeometry.translate(-c.x, -c.y, -c.z);
      }
    }
    outGeometry.computeBoundingBox();
    outGeometry.computeBoundingSphere();

    let mat = o.material ?? null;
    if (!mat) {
      if (useGroups && resultBrush.material) {
        mat = Array.isArray(resultBrush.material) ? resultBrush.material.slice() : resultBrush.material;
      } else {
        const defaultMat = makeStandardMaterial({ color: 0xb8b2a6, roughness: 0.6, metalness: 0.1 });
        ownedMats.push(defaultMat);
        mat = defaultMat;
      }
    }

    const mesh = new THREE.Mesh(outGeometry, mat);
    mesh.name = `vfx:csg:${key}`;

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      outGeometry.dispose();
      for (const m of ownedMats) disposeMaterial(m);
    };

    succeeded = true;
    return { geometry: outGeometry, mesh, dispose };
  } finally {
    if (!succeeded) {
      for (const m of ownedMats) disposeMaterial(m);
    }
    if (resultBrush) {
      resultBrush.disposeCacheData?.();
      resultBrush.geometry?.dispose?.();
    }
    if (brushA) brushA.disposeCacheData?.();
    if (brushB) brushB.disposeCacheData?.();
    geoA?.dispose();
    geoB?.dispose();
  }
}
