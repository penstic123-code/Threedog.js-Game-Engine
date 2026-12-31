// Isolated offscreen verification and atomic slot-recheck commit for NativeHot material hot reload.
import { Scene, Mesh, InstancedMesh, SkinnedMesh, PerspectiveCamera, RenderTarget } from 'three/webgpu';
import { validateFrameMaterial } from './scene/frameSequence.js';
import { isDeviceLost } from './addonErrors.js';
import { prepareResponseSwap, responseSource, sameMaterialSlots } from '../../engine/render/terms.js';

/** Return true if obj is attached under rootScene. */
function isAttachedTo(obj, rootScene) {
  let cur = obj;
  while (cur) {
    if (cur === rootScene) return true;
    cur = cur.parent;
  }
  return false;
}

/** Snapshot one binding per object. The original array belongs to the author. */
export function collectMaterialSlots(engine, oldMat) {
  const { scene } = engine;
  const slots = [];
  if (!scene || !oldMat) return slots;
  const collect = (object, detached = false) => {
    if (!object.isMesh && !object.isPoints && !object.isLine) return;
    const expected = object.material;
    const list = Array.isArray(expected) ? expected : [expected];
    if (list.some(m => responseSource(m) === oldMat)) {
      slots.push({ object, expected, materials: list.slice(), geometry: object.geometry, detached });
    }
  };
  scene.traverse(o => collect(o));
  // A detached scoped mesh can still restore the old source on remove(). Do not retire it silently.
  for (const mesh of engine._terms?.scoped?.keys() ?? []) {
    if (!isAttachedTo(mesh, scene)) collect(mesh, true);
  }
  return slots;
}

/** Stage both the visible variant and the material it will revert to. */
export function prepareMaterialSlots(engine, slots, oldMat, candidate, swaps) {
  if (!candidate?.isMaterial) return 'createMaterial must return a material';
  if (candidate.userData?.unverifiableHot || candidate.isShaderMaterial)
    return 'material uses unsupported custom ShaderMaterial or explicitly opts out of hot verification';
  const asBinding = (s, map) => Array.isArray(s.expected) ? s.materials.map(map) : map(s.materials[0]);
  for (const s of slots) {
    const o = s.object;
    if (s.detached) return 'reattach the mesh or remove its local diffuse response before reloading';
    if (o.userData?.customDraw || o.userData?.unverifiableHot)
      return `object '${o.name || o.type}' uses custom draw and cannot be verified offscreen`;
    if (!o.isMesh || !s.geometry)
      return `object '${o.name || o.type}' is not a verifiable mesh with geometry`;
    for (const m of s.materials) {
      if (m === oldMat || responseSource(m) !== oldMat || swaps.has(m)) continue;
      try { swaps.set(m, prepareResponseSwap(engine, m, candidate)); }
      catch (error) {
        if (error.code !== 'engine-terms') throw error;
        return error.message;
      }
    }
    s.next = asBinding(s, m => m === oldMat ? candidate : swaps.get(m)?.material ?? m);
    if (s.materials.some(m => swaps.has(m))) {
      s.restored = asBinding(s, m => responseSource(m) === oldMat ? candidate : m);
    }
  }
  return null;
}

/** Build an isolated proxy scene replicating mesh variants (Mesh / InstancedMesh / SkinnedMesh / material arrays) and lights. */
function buildVerifyScene(sourceScene, slots, candidate, release) {
  const tempScene = new Scene();

  if (sourceScene) {
    tempScene.environment = sourceScene.environment;
    tempScene.environmentNode = sourceScene.environmentNode;
    tempScene.environmentIntensity = sourceScene.environmentIntensity;
    tempScene.fog = sourceScene.fog;
    tempScene.fogNode = sourceScene.fogNode;
    sourceScene.traverse(o => {
      if (o.isLight) {
        const clone = o.clone(false);
        clone.castShadow = false;
        clone.matrixWorld.copy(o.matrixWorld);
        clone.position.copy(o.position);
        clone.quaternion.copy(o.quaternion);
        clone.scale.copy(o.scale);
        tempScene.add(clone);
      }
    });
  }

  function addProxy(o, mat) {
    let proxy;
    if (o.isSkinnedMesh) {
      proxy = new SkinnedMesh(o.geometry, mat);
      if (o.skeleton) {
        proxy.bindMode = o.bindMode;
        proxy.bindMatrix.copy(o.bindMatrix);
        proxy.bindMatrixInverse.copy(o.bindMatrixInverse);
        proxy.skeleton = o.skeleton;
      }
    } else if (o.isInstancedMesh) {
      // Draw one instance with the real attribute layout and capacity.
      // The author owns both attributes. InstancedMesh.dispose frees them,
      // so return the proxy to its own bindings before releasing it.
      proxy = new InstancedMesh(o.geometry, mat, 1);
      const ownedMatrix = proxy.instanceMatrix;
      if (o.instanceMatrix?.count) proxy.instanceMatrix = o.instanceMatrix;
      if (o.instanceColor?.count) proxy.instanceColor = o.instanceColor;
      release.push(() => {
        proxy.instanceMatrix = ownedMatrix;
        proxy.instanceColor = null;
        proxy.dispose();
      });
    } else {
      proxy = new Mesh(o.geometry, mat);
    }
    proxy.frustumCulled = false;
    proxy.position.set(0, 0, -2);
    tempScene.add(proxy);
  }
  for (const s of slots) {
    // A group can be dormant today. Force a draw of every affected variant,
    // including the one restored when an override ends. Skip unrelated slots.
    const variants = new Set(Array.isArray(s.next) ? s.next : [s.next]);
    if (s.restored) variants.add(candidate);
    for (const m of variants) if (responseSource(m) === candidate) addProxy(s.object, m);
  }
  return tempScene;
}

/**
 * Compile and draw a candidate material offscreen under NativeBackend's isolated compile scope.
 * Preserves renderer state/frame counters, never touches global shaderFaults, and propagates device-lost directly.
 */
export async function verifyMaterialCandidate(engine, candidate, slots, reqId, customVerify = null) {
  if (engine.host?.nativeFrames) {
    // Standard surfaces use the already-compiled scene pipeline. Check candidate
    // bindings against the same contract before retiring any live material.
    try {
      if(customVerify) throw new Error('An offscreen render verifier needs a standalone renderer');
      for (const m of new Set([candidate,...slots.flatMap(s=>[s.next,s.restored].flat().filter(Boolean))])) {
        const sequence=engine.renderer._worldViews?.sequence;
        if (sequence) {
          const objects=slots.filter(s=>s.next===m || s.restored===m || s.next?.includes?.(m) || s.restored?.includes?.(m));
          if (!objects.length) sequence.verifyMaterial(new Mesh(undefined,m),m);
          else for (const {object} of objects) sequence.verifyMaterial(object,m);
        } else {
          validateFrameMaterial(m,m);
          if (m.isNodeMaterial && Object.keys(m).some(k=>k.endsWith('Node') && m[k]?.isNode)) throw Error('Cannot verify a graph before Native scene admission');
        }
        for(const tex of Object.values(m)) if(tex?.isTexture && (tex.isRenderTargetTexture || tex.isCubeTexture || tex.isVideoTexture))
          throw new Error('Expected a 2D surface texture');
      }
      return {ok:true,reason:null,faults:[]};
    } catch(error) {
      if (isDeviceLost(error)) throw error;
      return {ok:false,reason:'verify-error',faults:[error]};
    }
  }
  const r = engine.renderer;
  const backend = r?.backend;
  if (!r || !backend || typeof backend.createCompileScope !== 'function') {
    return { ok: true, reason: null, faults: [] };
  }
  const scope = backend.createCompileScope(`mat:${reqId}`);
  const cam = new PerspectiveCamera(50, 1, 0.1, 20);
  cam.position.set(0, 0, 2);
  cam.lookAt(0, 0, -2);
  cam.updateMatrixWorld(true);
  const release = [];
  const offscreen = new RenderTarget(16, 16);
  offscreen.texture.name = `hotMatVerify_${reqId}`;

  let check;
  try {
    const tempScene = buildVerifyScene(engine.scene, slots, candidate, release);
    const run = () => {
      r.setRenderTarget(offscreen);
      r.render(tempScene, cam);
      return customVerify?.({ scope, scene: tempScene, camera: cam, target: offscreen, renderer: r, backend, candidate, slots });
    };
    await backend.withCompileScope(scope, run);
    await scope.waitAll();
    // Verify PSO handles BEFORE finally releases temporary render objects of cam!
    check = backend.verifyScopePipelines(scope, { requirePipelines: true, release: true });
  } catch (err) {
    scope.release();
    if (isDeviceLost(err)) throw err;
    return { ok: false, reason: 'verify-error', faults: [err] };
  } finally {
    try { r.releaseRenderObjectsOf?.(cam); } catch { /* best effort */ }
    for (const dispose of release) {
      try { dispose(); } catch { /* preserve the verification result */ }
    }
    try { offscreen.dispose(); } catch { /* best effort */ }
  }

  if (!check.ok) return { ok: false, reason: check.reason, faults: check.faults };
  return { ok: true, reason: null, faults: [] };
}

/** Only the final write runs on the hot queue. Reject lost, added and reassigned bindings. */
export function commitMaterialSlots(engine, slots, oldMat) {
  const current = collectMaterialSlots(engine, oldMat);
  const stale = { ok: false, reason: 'slot-changed', replaced: 0 };
  if (current.length !== slots.length) return stale;
  const live = new Map(current.map(s => [s.object, s]));
  for (const s of slots) {
    const now = live.get(s.object);
    if (!now || now.detached || now.expected !== s.expected || now.geometry !== s.geometry ||
        !sameMaterialSlots(now.materials, s.materials)) return stale;
  }
  const undo = [];
  try {
    for (const s of slots) {
      undo.push(s);
      s.object.material = s.next;
      if (s.object.material !== s.next) throw Error('material setter did not install the verified binding');
    }
  } catch (error) {
    for (const s of undo.reverse()) {
      try { s.object.material = s.expected; } catch { /* preserve original commit error */ }
    }
    throw error;
  }
  return { ok: true, reason: null, replaced: slots.length };
}
