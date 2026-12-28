// Lazy watertight manifold boolean operations backed by manifold-3d@4.0.0 WASM.
// manifold-3d WASM is NEVER loaded at module import time; it initializes only on initManifold() / manifoldBoolean().
import * as THREE from 'three/webgpu';
import { disposeMaterial, makeStandardMaterial, normalizeOpts } from './common.js';

let _wasmInstance = null;
let _wasmPromise = null;

const _vec = new THREE.Vector3();
const IDENTITY = new THREE.Matrix4();

const OP_ALIASES = {
  union: 'union',
  add: 'union',
  addition: 'union',
  subtract: 'subtract',
  subtraction: 'subtract',
  difference: 'subtract',
  intersect: 'intersect',
  intersection: 'intersect',
};

/**
 * Whether the manifold-3d WASM runtime has already been initialized.
 * @returns {boolean}
 */
export function isManifoldReady() {
  return _wasmInstance !== null;
}

/**
 * Lazily load and initialize the manifold-3d WASM singleton.
 * Safe to call multiple times concurrently; returns the cached ManifoldModule instance.
 *
 * @param {{ locateFile?: (path: string, prefix: string) => string, wasmUrl?: string }} [opts]
 * @returns {Promise<any>}
 */
export async function initManifold(opts = {}) {
  const o = normalizeOpts(opts);
  if (_wasmInstance) return _wasmInstance;
  if (_wasmPromise) return _wasmPromise;

  _wasmPromise = (async () => {
    const mod = await import('manifold-3d');
    const factory = mod.default ?? mod;
    const moduleArg = {};
    if (typeof o.locateFile === 'function') {
      moduleArg.locateFile = o.locateFile;
    } else if (typeof o.wasmUrl === 'string' && o.wasmUrl.length > 0) {
      moduleArg.locateFile = () => o.wasmUrl;
    }
    const wasm = await factory(moduleArg);
    if (typeof wasm.setup === 'function') wasm.setup();
    _wasmInstance = wasm;
    return wasm;
  })().catch(err => {
    _wasmPromise = null;
    throw err;
  });

  return _wasmPromise;
}

/**
 * Safely free a WASM Manifold handle without double-delete errors.
 * @param {any} handle
 */
function freeManifold(handle) {
  if (!handle) return;
  try {
    if (typeof handle.isDeleted === 'function' && handle.isDeleted()) return;
    if (typeof handle.delete === 'function') handle.delete();
  } catch {
    // Already released by WASM runtime.
  }
}

/**
 * Convert a THREE.Mesh or THREE.BufferGeometry into a watertight Manifold WASM object.
 * Welds coincident vertices via Manifold Mesh.merge(tolerance) so standard Three.js
 * primitives (BoxGeometry, SphereGeometry, CylinderGeometry) and non-indexed geometries work seamlessly.
 *
 * @param {any} wasm
 * @param {THREE.Mesh | THREE.BufferGeometry} input
 * @param {{ applyTransform?: boolean, matrix?: THREE.Matrix4, mergeTolerance?: number }} opts
 * @returns {any}
 */
function toManifold(wasm, input, opts) {
  if (!input || (!input.isMesh && !input.isBufferGeometry)) {
    throw new TypeError('manifoldBoolean(): operands must be THREE.Mesh or THREE.BufferGeometry');
  }

  let geo = null;
  let matrix = opts.matrix ?? null;
  if (input.isMesh) {
    geo = input.geometry;
    if (!matrix && opts.applyTransform !== false) {
      input.updateWorldMatrix(true, false);
      matrix = input.matrixWorld;
    }
  } else {
    geo = input;
  }

  const posAttr = geo?.attributes?.position;
  if (!posAttr || posAttr.count < 3) {
    throw new RangeError('manifoldBoolean(): operand geometry has no valid position attribute');
  }

  const vertCount = posAttr.count;
  const vertProperties = new Float32Array(vertCount * 3);
  const useMatrix = matrix && !matrix.equals(IDENTITY);
  const flipWinding = Boolean(useMatrix && matrix.determinant() < 0);

  for (let i = 0; i < vertCount; i++) {
    _vec.fromBufferAttribute(posAttr, i);
    if (useMatrix) _vec.applyMatrix4(matrix);
    if (!Number.isFinite(_vec.x) || !Number.isFinite(_vec.y) || !Number.isFinite(_vec.z)) {
      throw new RangeError('manifoldBoolean(): operand geometry contains non-finite vertex coordinates');
    }
    const i3 = i * 3;
    vertProperties[i3] = _vec.x;
    vertProperties[i3 + 1] = _vec.y;
    vertProperties[i3 + 2] = _vec.z;
  }

  let triVerts;
  if (geo.index) {
    const src = geo.index.array;
    const len = src.length - (src.length % 3);
    triVerts = new Uint32Array(len);
    for (let i = 0; i < len; i += 3) {
      triVerts[i] = src[i];
      triVerts[i + 1] = flipWinding ? src[i + 2] : src[i + 1];
      triVerts[i + 2] = flipWinding ? src[i + 1] : src[i + 2];
    }
  } else {
    const len = vertCount - (vertCount % 3);
    triVerts = new Uint32Array(len);
    for (let i = 0; i < len; i += 3) {
      triVerts[i] = i;
      triVerts[i + 1] = flipWinding ? i + 2 : i + 1;
      triVerts[i + 2] = flipWinding ? i + 1 : i + 2;
    }
  }

  const tolerance = Number.isFinite(opts.mergeTolerance) && opts.mergeTolerance >= 0 ? opts.mergeTolerance : 1e-5;
  const rawMesh = new wasm.Mesh({ numProp: 3, vertProperties, triVerts });
  const mergedMesh = rawMesh.merge(tolerance);
  return new wasm.Manifold(mergedMesh);
}

/**
 * Convert a Manifold WASM object into an indexed THREE.BufferGeometry with normals and bounds.
 * @param {any} manifold
 * @returns {THREE.BufferGeometry}
 */
function fromManifold(manifold) {
  const outMesh = manifold.getMesh();
  const numProp = outMesh.numProp || 3;
  const numVert = Math.floor(outMesh.vertProperties.length / numProp);
  const positions = new Float32Array(numVert * 3);

  for (let i = 0; i < numVert; i++) {
    const src = i * numProp;
    const dst = i * 3;
    positions[dst] = outMesh.vertProperties[src];
    positions[dst + 1] = outMesh.vertProperties[src + 1];
    positions[dst + 2] = outMesh.vertProperties[src + 2];
  }

  const indices = new Uint32Array(outMesh.triVerts);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setIndex(new THREE.BufferAttribute(indices, 1));
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Perform a watertight boolean operation ('union' | 'subtract' | 'intersect') via manifold-3d WASM.
 * Every temporary Manifold WASM object is strictly freed via .delete() inside try/finally.
 *
 * @param {THREE.Mesh | THREE.BufferGeometry} geoA
 * @param {THREE.Mesh | THREE.BufferGeometry} geoB
 * @param {'union' | 'subtract' | 'intersect'} op
 * @param {{
 *   applyTransform?: boolean,
 *   matrixA?: THREE.Matrix4,
 *   matrixB?: THREE.Matrix4,
 *   mergeTolerance?: number,
 *   material?: THREE.Material,
 *   locateFile?: (path: string, prefix: string) => string,
 *   wasmUrl?: string,
 * }} [opts]
 * @returns {Promise<{
 *   geometry: THREE.BufferGeometry,
 *   mesh: THREE.Mesh,
 *   volume: number,
 *   surfaceArea: number,
 *   genus: number,
 *   isWatertight: boolean,
 *   status: string,
 *   dispose: () => void,
 * }>}
 */
export async function manifoldBoolean(geoA, geoB, op, opts = {}) {
  const o = normalizeOpts(opts);
  const normOp = typeof op === 'string' ? OP_ALIASES[op.toLowerCase()] : undefined;
  if (!normOp) {
    throw new RangeError(`manifoldBoolean(): unsupported operation ${JSON.stringify(op)}; expected 'union', 'subtract', or 'intersect'`);
  }

  const wasm = await initManifold(o);
  let mA = null;
  let mB = null;
  let mOut = null;

  try {
    mA = toManifold(wasm, geoA, {
      applyTransform: o.applyTransform,
      matrix: o.matrixA,
      mergeTolerance: o.mergeTolerance,
    });
    mB = toManifold(wasm, geoB, {
      applyTransform: o.applyTransform,
      matrix: o.matrixB,
      mergeTolerance: o.mergeTolerance,
    });

    if (normOp === 'union') {
      mOut = mA.add(mB);
    } else if (normOp === 'subtract') {
      mOut = mA.subtract(mB);
    } else {
      mOut = mA.intersect(mB);
    }

    const status = String(mOut.status());
    const empty = Boolean(mOut.isEmpty());
    const volume = empty ? 0 : mOut.volume();
    const surfaceArea = empty ? 0 : mOut.surfaceArea();
    const genus = empty ? 0 : mOut.genus();
    const isWatertight = status === 'NoError' && !empty && volume > 0;

    const geometry = empty ? new THREE.BufferGeometry() : fromManifold(mOut);
    if (empty) {
      geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
      geometry.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(0), 3));
    }

    let ownedMat = null;
    let mat = o.material ?? null;
    if (!mat) {
      ownedMat = makeStandardMaterial({ color: 0xb8b2a6, roughness: 0.55, metalness: 0.1 });
      mat = ownedMat;
    }
    const mesh = new THREE.Mesh(geometry, mat);
    mesh.name = `vfx:manifold:${normOp}`;

    let disposed = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      mesh.removeFromParent();
      geometry.dispose();
      if (ownedMat) disposeMaterial(ownedMat);
    };

    return {
      geometry,
      mesh,
      volume,
      surfaceArea,
      genus,
      isWatertight,
      status,
      dispose,
    };
  } finally {
    freeManifold(mOut);
    freeManifold(mB);
    freeManifold(mA);
  }
}
