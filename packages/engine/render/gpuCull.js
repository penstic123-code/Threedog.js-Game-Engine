// gpuCull(instancedMesh, camera, { shadowLights }): GPU frustum culling + indirect draw for a THREE.InstancedMesh, in pure TSL compute.
// Exported from threedog/tsl. Uses only public three.js + three/tsl APIs, so it runs identically on WebGPURenderer and the native renderer.
//
// Shadows: three draws the shadow pass with the same geometry, so the same indirect buffer and compacted matrices. One kept set therefore
// serves both passes, and it is the union "in the camera's frustum, or able to cast a shadow into it" for each named shadow light:
//  - DirectionalLight: the instance's shadow is its bounding sphere swept along the light direction L for len = shadow.camera.far (a capsule:
//    the shadow map holds no depth past far). Per frustum plane (n, d) the capsule reaches the inner side if n·c + d + r + max(0, n·L)·len >= 0.
//    Conservative, like the sphere test. Under the engine's cascades the light's shadow camera far is set to lightMargin + 2·maxFar before the
//    cascades clone it (render/cascades.tsl.js), so the same far bounds every cascade.
//  - PointLight / SpotLight: the instance is within the light's shadow range: light.distance, else what three's own shadow camera reaches,
//    shadow.camera.far for a point light and shadow.camera.far / cos(angle) for a spot (its far is a flat depth along the axis). A spot cone
//    is not tested: conservative.
// The cost of the union: instances kept only for their shadow are also vertex-shaded in the main pass (the rasterizer clips them).
// Why not a second indirect buffer for the shadow pass: three does call object.onBeforeShadow, but geometry.indirect and instanceMatrix are
// captured by the render object and its bindings when first drawn, so swapping them per pass would not reach the GPU (and native mirrors that cache).
//
// The other limit a game must know (also in recipe 15 and AI.md): instanceMatrix is replaced by a GPU-side compacted buffer, so a CPU
// Raycaster cannot pick these instances. Native ray tracing is not affected: it builds its TLAS from mesh.cullSourceMatrix (the full set, set here).

import * as THREE from 'three';
import { IndirectStorageBufferAttribute } from 'three/webgpu';
import {
  Fn, If, uniform, storage, instancedArray, instanceIndex,
  atomicAdd, atomicStore, uint, vec4, dot, length, max,
} from 'three/tsl';
import { codedError } from '../core/base/errorHints.js';
import { cameraFrustum } from '../core/base/math.js';

const SHADOW_LIGHT_FIX = 'A castShadow InstancedMesh under gpuCull needs the lights whose shadow passes draw it: ' +
  'gpuCull(mesh, camera, { shadowLights: [engine.gfx.lights.sun] }) (DirectionalLight, PointLight or SpotLight), or shadowLights: [] when no light casts.';

/**
 * Cull an InstancedMesh's instances against `camera`'s frustum on the GPU and draw only the visible ones (indirect draw).
 * A castShadow mesh also keeps the instances whose shadow can fall into the view from `shadowLights` (required then, [] allowed).
 * For static instance matrices only. Parent and mesh transforms may move. Per-instance colors, attributes and morphs are refused.
 * dispose() restores the original geometry, matrices and culling mode.
 * Call update(renderer) once per frame before rendering. Needs the WebGPU backend (throws [gpu-cull-webgpu] on WebGL2).
 * @param {import('three').InstancedMesh} instancedMesh
 * @param {import('three').Camera} camera
 * @param {{ shadowLights?: Array<import('three').DirectionalLight | import('three').PointLight | import('three').SpotLight> }} [options]
 * @returns {{ update(renderer: any): void, readVisibleCount(renderer: any): Promise<number>, dispose(): void }}
 */
export function gpuCull(instancedMesh, camera, { shadowLights } = {}) {
  // Why required and not found by walking the scene: the lights are the game's (or engine.gfx.lights.sun), a per-frame scene walk costs
  // what culling saves, and a silent default would bring back the missing shadows this option exists for.
  const checkLights = () => {
    if (instancedMesh.castShadow && !shadowLights) throw codedError('gpu-cull-shadow-lights', `gpuCull: the InstancedMesh casts shadows but no shadowLights were given. ${SHADOW_LIGHT_FIX}`);
  };
  checkLights();
  const lights = shadowLights ?? [];
  for (const l of lights) {
    if (!l?.isDirectionalLight && !l?.isPointLight && !l?.isSpotLight) throw codedError('gpu-cull-shadow-lights', `gpuCull: shadowLights holds ${l?.type ?? l}, not a DirectionalLight, PointLight or SpotLight. ${SHADOW_LIGHT_FIX}`);
  }
  const { geometry: original, instanceMatrix, frustumCulled } = instancedMesh;
  if (instancedMesh.cullSourceMatrix || original.indirect) throw codedError('gpu-cull-input', 'gpuCull: the mesh already has an indirect draw. Dispose its current owner before installing another.');
  // Compaction changes instance order. A parallel stream would otherwise silently follow the wrong instance.
  if (instancedMesh.instanceColor || instancedMesh.morphTexture || Object.values(original.attributes).some(a => a.isInstancedBufferAttribute || a.data?.isInstancedInterleavedBuffer)) {
    throw codedError('gpu-cull-input', 'gpuCull compacts matrices only. Keep meshes with instance colors, morphs or other instance attributes on the ordinary instanced draw path.');
  }
  // Indirect arguments belong to the geometry in three. A private copy keeps its bindings and disposal local to this mesh.
  const geometry = original.clone();
  const count = instancedMesh.count;
  if (!geometry.boundingSphere) geometry.computeBoundingSphere();
  const bs = geometry.boundingSphere;

  // Preserve initial instance matrices as the read-only source buffer, and swap
  // instancedMesh.instanceMatrix to a StorageInstancedBufferAttribute so three's
  // built-in InstanceNode reads compacted visible matrices directly from GPU storage.
  const srcMatrices = instancedArray(new Float32Array(instancedMesh.instanceMatrix.array), 'mat4');
  const visibleMatrices = instancedArray(count, 'mat4');
  instancedMesh.geometry = geometry;
  instancedMesh.instanceMatrix = visibleMatrices.value;
  // @internal The full instance matrices are kept for ray tracing: native's TLAS needs off-screen instances and must not read the compacted buffer above (all 0 on the CPU side)
  instancedMesh.cullSourceMatrix = srcMatrices.value;
  instancedMesh.frustumCulled = false;

  const isIndexed = geometry.index !== null;
  const indirectInit = isIndexed
    ? new Uint32Array([geometry.index.count, 0, 0, 0, 0])
    : new Uint32Array([geometry.attributes.position.count, 0, 0, 0]);
  const indirectAttr = new IndirectStorageBufferAttribute(indirectInit, 1);
  geometry.setIndirect(indirectAttr);

  const indirectStorage = storage(indirectAttr, 'uint', indirectAttr.count).toAtomic();
  const planes = Array.from({ length: 6 }, () => uniform(new THREE.Vector4()));
  const world = uniform(new THREE.Matrix4());
  const sphere = uniform(new THREE.Vector4(bs.center.x, bs.center.y, bs.center.z, bs.radius));
  // One vec4 per shadow light, refreshed each update: w < 0 off; w = 0 directional, xyz = travel direction; w > 0 point/spot, xyz = position, w = range.
  const lightU = lights.map(() => uniform(new THREE.Vector4(0, 0, 0, -1)));
  const sweepLen = lights.map(() => uniform(0));   // directional only: how far the shadow reaches along L (shadow.camera.far)

  const resetNode = Fn(() => {
    atomicStore(indirectStorage.element(1), uint(0));
  })().compute(1, [1]);

  const cullNode = Fn(() => {
    const local = srcMatrices.element(instanceIndex);
    const m = world.mul(local);
    const center = m.mul(vec4(sphere.xyz, 1.0)).xyz;
    const sx = length(m.mul(vec4(1.0, 0.0, 0.0, 0.0)).xyz);
    const sy = length(m.mul(vec4(0.0, 1.0, 0.0, 0.0)).xyz);
    const sz = length(m.mul(vec4(0.0, 0.0, 1.0, 0.0)).xyz);
    const radius = sphere.w.mul(max(sx, max(sy, sz)));

    const reach = i => dot(planes[i].xyz, center).add(planes[i].w).add(radius);
    let visible = reach(0).greaterThanEqual(0.0);
    for (let i = 1; i < 6; i++) visible = visible.and(reach(i).greaterThanEqual(0.0));

    lightU.forEach((lu, li) => {
      const sweptReach = i => reach(i).add(max(dot(planes[i].xyz, lu.xyz), 0.0).mul(sweepLen[li])).greaterThanEqual(0.0);
      let swept = sweptReach(0);
      for (let i = 1; i < 6; i++) swept = swept.and(sweptReach(i));
      const inRange = length(center.sub(lu.xyz)).sub(radius).lessThanEqual(lu.w);
      visible = visible.or(lu.w.equal(0.0).and(swept)).or(lu.w.greaterThan(0.0).and(inRange));
    });

    If(visible, () => {
      const slot = atomicAdd(indirectStorage.element(1), uint(1));
      visibleMatrices.element(slot).assign(local);
    });
  })().compute(count, [256]);

  const frustum = new THREE.Frustum();
  const lightPos = new THREE.Vector3(), targetPos = new THREE.Vector3();

  /** Fill the light uniforms from the lights as they are now (castShadow and place can change any frame) */
  function updateLights(renderer) {
    const on = instancedMesh.castShadow && renderer.shadowMap?.enabled !== false;
    lights.forEach((light, i) => {
      const u = lightU[i].value;
      if (!on || !light.castShadow || !light.visible) { u.set(0, 0, 0, -1); return; }
      light.updateWorldMatrix(true, false);
      lightPos.setFromMatrixPosition(light.matrixWorld);
      if (light.isDirectionalLight) {
        // three aims a directional light from its position at its target; the shadow travels the same way
        light.target.updateWorldMatrix(true, false);
        targetPos.setFromMatrixPosition(light.target.matrixWorld).sub(lightPos).normalize();
        u.set(targetPos.x, targetPos.y, targetPos.z, 0);
        sweepLen[i].value = light.shadow.camera.far;
      } else {
        // light.distance, else the far plane three's PointLightShadow / SpotLightShadow cameras use. A point light's six cube faces bound the
        // sphere of that radius. A spot's far is a flat depth along its axis: a caster at angle θ off the axis is up to far / cos θ away in a straight line.
        const far = light.shadow.camera.far;
        const range = light.distance || (light.isSpotLight ? far / Math.cos(Math.min(light.angle, 1.5)) : far);
        u.set(lightPos.x, lightPos.y, lightPos.z, range);
      }
    });
  }

  // Why checked here and not at creation: the renderer is only known once it is drawing; WebGL2 has no storage atomics or indirect draw.
  function update(renderer) {
    if (disposed) return;
    if (!renderer?.backend?.isWebGPUBackend) throw codedError('gpu-cull-webgpu', 'gpuCull needs the WebGPU backend (storage atomics and indirect draw); this renderer runs on WebGL2. Do not use gpuCull there: three.js own per-mesh frustum culling still works there, so leave the InstancedMesh as it is.');
    instancedMesh.updateWorldMatrix(true, false);
    world.value.copy(instancedMesh.matrixWorld);
    cameraFrustum(camera, frustum);   // with the camera's own depth convention: the engine's renderer draws with reversed depth
    for (let i = 0; i < 6; i++) {
      const p = frustum.planes[i];
      planes[i].value.set(p.normal.x, p.normal.y, p.normal.z, p.constant);
    }
    checkLights();
    updateLights(renderer);
    renderer.compute(resetNode);
    renderer.compute(cullNode);
  }

  async function readVisibleCount(renderer) {
    if (disposed) throw codedError('gpu-cull-input', 'gpuCull: this draw was disposed. Read the count from a live handle.');
    if (!renderer?.backend?.isWebGPUBackend) throw codedError('gpu-cull-webgpu', 'gpuCull.readVisibleCount needs the WebGPU backend; this renderer runs on WebGL2.');
    const ab = await renderer.getArrayBufferAsync(indirectAttr);
    return new Uint32Array(ab)[1];
  }

  let disposed = false;
  instancedMesh.addEventListener('dispose', dispose);
  function dispose() {
    if (disposed) return;
    disposed = true;
    instancedMesh.removeEventListener('dispose', dispose);
    if (instancedMesh.geometry === geometry) instancedMesh.geometry = original;
    if (instancedMesh.instanceMatrix === visibleMatrices.value) instancedMesh.instanceMatrix = instanceMatrix;
    instancedMesh.frustumCulled = frustumCulled;
    delete instancedMesh.cullSourceMatrix;
    geometry.dispose();
    resetNode.dispose();
    cullNode.dispose();
    srcMatrices.value.dispose();
    visibleMatrices.value.dispose();
    indirectAttr.dispose();
  }

  return { update, readVisibleCount, dispose };
}
