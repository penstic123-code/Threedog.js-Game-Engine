// WebGPU-native VRM loader (MToonNodeMaterial forced) and Animator bridge for @threedog/characters-ext.
import * as THREE from 'three/webgpu';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { VRMLoaderPlugin, MToonMaterialLoaderPlugin, VRMUtils } from '@pixiv/three-vrm';
import { MToonNodeMaterial } from '@pixiv/three-vrm/nodes';
import { clampFinite, disposeObject3D, groundObjectAtZero, normalizeOpts, toVec3Tuple } from './common.js';

/**
 * Verify that all materials on a VRM or Object3D subtree are WebGPU/TSL-safe:
 * every MToon material must be an MToonNodeMaterial and zero legacy GLSL shader materials may remain.
 * @param {any} vrmOrScene
 * @returns {{ ok: boolean, totalMaterials: number, mtoonNodeCount: number, legacyMToonCount: number, shaderMaterialCount: number, issues: string[] }}
 */
export function verifyVrmNodeMaterials(vrmOrScene) {
  const issues = [];
  const seen = new Set();
  const root = vrmOrScene?.vrm?.scene ?? vrmOrScene?.scene ?? (vrmOrScene?.isObject3D ? vrmOrScene : null);
  const vrmMaterials = vrmOrScene?.vrm?.materials ?? vrmOrScene?.materials ?? null;

  const inspectMat = (mat, where) => {
    if (!mat || seen.has(mat)) return;
    seen.add(mat);
    const isMToonNode = Boolean(mat.isMToonNodeMaterial || mat instanceof MToonNodeMaterial);
    const isLegacyMToon = !isMToonNode && Boolean(mat.isMToonMaterial || mat.type === 'MToonMaterial');
    const isLegacyShader = !mat.isNodeMaterial && Boolean(mat.isShaderMaterial || mat.isRawShaderMaterial);
    if (isLegacyMToon) {
      issues.push(`${where}: legacy GLSL MToonMaterial found instead of MToonNodeMaterial`);
    } else if (isLegacyShader) {
      issues.push(`${where}: legacy GLSL shader material (${mat.type || 'unknown'}) is incompatible with WebGPURenderer`);
    }
  };

  if (Array.isArray(vrmMaterials)) {
    for (let i = 0; i < vrmMaterials.length; i++) inspectMat(vrmMaterials[i], `vrm.materials[${i}]`);
  }
  if (root && typeof root.traverse === 'function') {
    root.traverse(node => {
      if (!node.material) return;
      const mats = Array.isArray(node.material) ? node.material : [node.material];
      for (let i = 0; i < mats.length; i++) {
        inspectMat(mats[i], `mesh "${node.name || 'unnamed'}"[${i}]`);
      }
    });
  } else if (!Array.isArray(vrmMaterials)) {
    issues.push('Input is neither a VRM instance nor a THREE.Object3D');
  }

  let mtoonNodeCount = 0;
  let legacyMToonCount = 0;
  let shaderMaterialCount = 0;
  for (const mat of seen) {
    const isMToonNode = Boolean(mat.isMToonNodeMaterial || mat instanceof MToonNodeMaterial);
    if (isMToonNode) {
      mtoonNodeCount++;
    } else if (mat.isMToonMaterial || mat.type === 'MToonMaterial') {
      legacyMToonCount++;
    } else if (!mat.isNodeMaterial && (mat.isShaderMaterial || mat.isRawShaderMaterial)) {
      shaderMaterialCount++;
    }
  }

  return {
    ok: issues.length === 0 && legacyMToonCount === 0 && shaderMaterialCount === 0,
    totalMaterials: seen.size,
    mtoonNodeCount,
    legacyMToonCount,
    shaderMaterialCount,
    issues,
  };
}

/**
 * Create a GLTFLoader configured with VRMLoaderPlugin and MToonMaterialLoaderPlugin
 * explicitly forced to use WebGPU-native MToonNodeMaterial.
 * @param {object} [opts]
 * @returns {GLTFLoader}
 */
export function createVrmLoader(opts = {}) {
  const o = normalizeOpts(opts);
  const loader = new GLTFLoader(o.manager);
  if (typeof o.crossOrigin === 'string') loader.setCrossOrigin(o.crossOrigin);
  if (typeof o.resourcePath === 'string') loader.setResourcePath(o.resourcePath);

  const renderOrderOffset = Number.isFinite(o.renderOrderOffset) ? o.renderOrderOffset : 0;

  loader.register(parser => {
    const mtoonMaterialPlugin = new MToonMaterialLoaderPlugin(parser, {
      materialType: MToonNodeMaterial,
      renderOrderOffset,
    });
    const pluginOpts = {
      mtoonMaterialPlugin,
      autoUpdateHumanBones: o.autoUpdateHumanBones ?? true,
      migrateV0Surprised: o.migrateV0Surprised ?? false,
    };
    if (o.helperRoot?.isObject3D) pluginOpts.helperRoot = o.helperRoot;
    return new VRMLoaderPlugin(parser, pluginOpts);
  });

  return loader;
}

/**
 * Convert an ArrayBuffer or ArrayBufferView into an exact standalone ArrayBuffer.
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {ArrayBuffer}
 */
function toExactArrayBuffer(input) {
  if (input instanceof ArrayBuffer) {
    if (input.byteLength === 0) throw new RangeError('VRM binary buffer must not be empty');
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    if (input.byteLength === 0) throw new RangeError('VRM binary buffer must not be empty');
    return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength);
  }
  throw new TypeError('loadVrm(source): expected a URL string, ArrayBuffer, or TypedArray');
}

/**
 * Load a VRM 0.x / 1.0 character from a URL string or binary buffer with WebGPU-native MToonNodeMaterial,
 * optional grounding, Animator bridge, and scoped lifecycle management.
 * @param {string | ArrayBuffer | ArrayBufferView} source
 * @param {object} [opts]
 */
export async function loadVrm(source, opts = {}) {
  const o = normalizeOpts(opts);
  const loader = o.loader ?? createVrmLoader(o);

  let gltf;
  if (typeof source === 'string') {
    const url = source.trim();
    if (!url) throw new TypeError('loadVrm(source): URL string must not be empty');
    gltf = await loader.loadAsync(url, typeof o.onProgress === 'function' ? o.onProgress : undefined);
  } else if (source instanceof ArrayBuffer || ArrayBuffer.isView(source)) {
    const buf = toExactArrayBuffer(source);
    gltf = await loader.parseAsync(buf, typeof o.resourcePath === 'string' ? o.resourcePath : '');
  } else {
    throw new TypeError('loadVrm(source): expected a URL string, ArrayBuffer, or TypedArray');
  }

  const vrm = gltf?.userData?.vrm;
  if (!vrm || !vrm.scene) {
    if (gltf?.scene) disposeObject3D(gltf.scene);
    throw new Error('loadVrm(source): loaded glTF does not contain valid VRM data (VRMC_vrm / VRM extension missing)');
  }

  try {
    if (o.rotateVRM0 !== false && vrm.meta?.metaVersion === '0') {
      VRMUtils.rotateVRM0(vrm);
    }

    if (o.ground !== false) {
      groundObjectAtZero(vrm.scene, vrm.scene);
    }

    vrm.scene.traverse(node => {
      if (!node.isMesh) return;
      node.castShadow = o.castShadow !== false;
      if (o.receiveShadow !== undefined) node.receiveShadow = Boolean(o.receiveShadow);
    });

    const verification = verifyVrmNodeMaterials(vrm);
    if (o.strictNodeMaterials !== false && !verification.ok) {
      throw new Error(`loadVrm(source): non-WebGPU material detected (${verification.issues.join('; ')})`);
    }

    const animations = Array.isArray(gltf.animations) ? gltf.animations : [];
    if (!Array.isArray(vrm.scene.animations) || vrm.scene.animations.length === 0) {
      vrm.scene.animations = animations.slice();
    }
  } catch (err) {
    disposeObject3D(vrm.scene);
    throw err;
  }

  let disposed = false;
  let attachToken = 0;
  let activeHook = null;
  let attachedAnimator = null;
  let boundAnimator = null;
  let lookAtProxy = null;

  const detachCurrent = () => {
    if (activeHook) {
      try { activeHook.remove(); } catch {}
      activeHook = null;
    }
    if (vrm.scene.parent) {
      vrm.scene.removeFromParent();
    }
    if (lookAtProxy?.parent) {
      lookAtProxy.removeFromParent();
    }
    if (attachedAnimator && attachedAnimator === boundAnimator) {
      try { attachedAnimator.dispose(); } catch {}
      boundAnimator = null;
    }
    attachedAnimator = null;
  };

  const setExpression = (name, weight) => {
    if (disposed || !vrm.expressionManager || typeof name !== 'string' || !name) return false;
    if (!vrm.expressionManager.getExpression(name)) return false;
    const w = clampFinite(weight, 0, 1, 0);
    vrm.expressionManager.setValue(name, w);
    return true;
  };

  const getExpression = name => {
    if (disposed || !vrm.expressionManager || typeof name !== 'string' || !name) return 0;
    const val = vrm.expressionManager.getValue(name);
    return typeof val === 'number' && Number.isFinite(val) ? val : 0;
  };

  const expressionNames = () => {
    if (disposed || !vrm.expressionManager?.expressionMap) return [];
    return Object.keys(vrm.expressionManager.expressionMap).sort();
  };

  const lookAtTarget = target => {
    if (disposed || !vrm.lookAt) return;
    if (target == null) {
      vrm.lookAt.target = null;
      if (lookAtProxy?.parent) lookAtProxy.removeFromParent();
      return;
    }
    if (target.isObject3D) {
      if (lookAtProxy?.parent) lookAtProxy.removeFromParent();
      vrm.lookAt.target = target;
      return;
    }
    const [x, y, z] = toVec3Tuple(target);
    if (!lookAtProxy) {
      lookAtProxy = new THREE.Object3D();
      lookAtProxy.name = 'VrmLookAtProxy';
    }
    lookAtProxy.position.set(x, y, z);
    lookAtProxy.updateMatrixWorld(true);
    vrm.lookAt.target = lookAtProxy;
  };

  const bindAnimator = (engine, animConfig = {}) => {
    if (disposed) throw new Error('Cannot bind Animator to a disposed VRM handle');
    if (!engine?.assets || typeof engine.assets.animate !== 'function') {
      throw new TypeError('bindAnimator(engine, config): expected an engine with engine.assets.animate()');
    }
    if (boundAnimator) {
      try { boundAnimator.dispose(); } catch {}
      boundAnimator = null;
    }
    const cfg = normalizeOpts(animConfig);
    boundAnimator = engine.assets.animate(vrm.scene, cfg);
    return boundAnimator;
  };

  const update = dt => {
    if (disposed) return;
    const safeDt = typeof dt === 'number' && Number.isFinite(dt) && dt >= 0 ? Math.min(dt, 0.25) : 1 / 60;
    vrm.update(safeDt);
  };

  const attachToEngine = (engine, attachOpts = {}) => {
    if (disposed) throw new Error('Cannot attach a disposed VRM handle to an engine');
    if (!engine?.scene) throw new TypeError('attachToEngine(engine, opts): expected an engine with a scene');

    const ao = normalizeOpts(attachOpts);
    const parent = ao.parent?.isObject3D ? ao.parent : engine.scene;
    const mode = ao.updateMode ?? 'fixed';

    detachCurrent();
    const token = ++attachToken;

    try {
      parent.add(vrm.scene);

      if (ao.position != null) {
        const [px, py, pz] = toVec3Tuple(ao.position);
        vrm.scene.position.set(px, py, pz);
      }
      if (ao.lookAt != null) {
        lookAtTarget(ao.lookAt);
      }
      if (ao.animation && engine.assets?.animate) {
        attachedAnimator = bindAnimator(engine, ao.animation);
      }

      if (mode === 'render' && typeof engine.onRender === 'function') {
        activeHook = engine.onRender(ctx => update(ctx?.dt ?? 1 / 60));
      } else if (mode === 'frame' && typeof engine.onFrame === 'function') {
        activeHook = engine.onFrame(dt => update(dt));
      } else if (typeof engine.onFixed === 'function') {
        activeHook = engine.onFixed(dt => update(dt));
      } else if (typeof engine.onFrame === 'function') {
        activeHook = engine.onFrame(dt => update(dt));
      } else if (typeof engine.onRender === 'function') {
        activeHook = engine.onRender(ctx => update(ctx?.dt ?? 1 / 60));
      }
    } catch (err) {
      detachCurrent();
      throw err;
    }

    return {
      remove() {
        if (token !== attachToken) return;
        attachToken++;
        detachCurrent();
      },
    };
  };

  const remove = () => {
    attachToken++;
    detachCurrent();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    attachToken++;
    detachCurrent();
    if (boundAnimator) {
      try { boundAnimator.dispose(); } catch {}
      boundAnimator = null;
    }
    if (vrm.lookAt) vrm.lookAt.target = null;
    lookAtProxy = null;
    disposeObject3D(vrm.scene);
  };

  const handle = {
    vrm,
    gltf,
    scene: vrm.scene,
    animations: vrm.scene.animations,
    expressions: vrm.expressionManager ?? null,
    springBone: vrm.springBoneManager ?? null,
    lookAt: vrm.lookAt ?? null,
    humanoid: vrm.humanoid ?? null,
    get animator() { return boundAnimator; },
    get disposed() { return disposed; },
    setExpression,
    getExpression,
    expressionNames,
    lookAtTarget,
    bindAnimator,
    update,
    attachToEngine,
    remove,
    dispose,
  };

  if (o.engine) {
    try {
      handle.attachToEngine(o.engine, {
        parent: o.parent,
        position: o.position,
        lookAt: o.lookAt,
        animation: o.animation,
        updateMode: o.updateMode,
      });
    } catch (err) {
      handle.dispose();
      throw err;
    }
  }

  return handle;
}
