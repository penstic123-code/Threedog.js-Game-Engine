#!/usr/bin/env node
// Verifies InstancedMesh multi-instance TLAS expansion, SkinnedMesh GPU compute skinning + dynamic BLAS updates, handle release, and zero steady-state sync allocations.
import '../src/register.js';
import { Session } from 'node:inspector';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { describeRaytracingScene, updateRaytracingScene, getEmitterTable } = await import('../src/raytracing.js');
const { native } = await import('../src/addon.js');

const W = 256, H = 256;
const renderer = await new NativeRenderer({ width: W, height: H }).init();
if (!renderer.backend.raytracingSupported) {
  console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`);
  await renderer.dispose();
  process.exit(0);
}
renderer.shadowMap.enabled = true;
renderer.raytracing = { shadows: true, reflections: true, sunAngularSize: 0 };
const backend = renderer.backend;

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const frame = (scene, camera) => {
  renderer.beginFrame();
  updateRaytracingScene(renderer, scene, { camera });
  renderer.render(scene, camera);
};

// Samples a 3x3 patch around the projected world point to avoid single-pixel edge sensitivity.
const sampleWorld = (px, camera, x, y, z) => {
  const v = new THREE.Vector3(x, y, z).project(camera);
  const cx = Math.round((v.x * 0.5 + 0.5) * (W - 1));
  const cy = Math.round((0.5 - v.y * 0.5) * (H - 1));
  let r = 0, g = 0, b = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const ix = Math.max(0, Math.min(W - 1, cx + dx));
      const iy = Math.max(0, Math.min(H - 1, cy + dy));
      const o = (iy * W + ix) * 4;
      r += px[o]; g += px[o + 1]; b += px[o + 2]; n++;
    }
  }
  r /= n; g /= n; b /= n;
  return { r, g, b, lum: (r + g + b) / 3 };
};

// ---- Test 1: InstancedMesh multi-instance RT shadows, reflections, dynamic updates, and emitter alignment ----
{
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x203040);
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.castShadow = true;
  sun.position.set(10, 10, 0);
  scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.25));

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9 }),
  );
  floor.receiveShadow = true;

  const mirror = new THREE.Mesh(
    new THREE.PlaneGeometry(12, 4),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.0 }),
  );
  mirror.position.set(0, 2, -2.5);

  const boxGeom = new THREE.BoxGeometry(0.7, 1.2, 0.7);
  const redMat = new THREE.MeshStandardMaterial({ color: 0xff2020, roughness: 0.5 });
  const inst = new THREE.InstancedMesh(boxGeom, redMat, 4);
  inst.castShadow = true;
  const dummy = new THREE.Object3D();
  const xs = [-2.5, 0, 2.5, 4.2];
  for (let k = 0; k < 4; k++) {
    dummy.position.set(xs[k], 0.6, 0.5);
    dummy.updateMatrix();
    inst.setMatrixAt(k, dummy.matrix);
  }
  inst.count = 3;
  inst.instanceMatrix.needsUpdate = true;

  // Emissive mesh added after InstancedMesh to verify EmitterTable global instance slot alignment.
  const lamp = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshStandardMaterial({ color: 0x222222, emissive: 0xffaa33, emissiveIntensity: 3 }),
  );
  lamp.position.set(-4.5, 2.5, 0.5);

  scene.add(floor, mirror, inst, lamp);

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  camera.position.set(0, 4.0, 9.0);
  camera.lookAt(0, 1.0, 0);
  camera.updateMatrixWorld();

  const renderWithGI = () => {
    renderer.beginFrame();
    renderer.engineGI = { set: 'rays', perPixel: {} };
    updateRaytracingScene(renderer, scene, { camera });
    renderer.engineGI = null;
    renderer.render(scene, camera);
    return Uint8Array.from(renderer.readPixels());
  };

  const px0 = renderWithGI();
  const d0 = describeRaytracingScene(backend);
  check(d0.instCount === 6, `InstancedMesh expands to active count (expected 6, got ${d0.instCount})`);
  check(d0.blas === 4, `InstancedMesh shares one BLAS across instances (expected 4 BLASes, got ${d0.blas})`);

  // Verify EmitterTable records the lamp at global TLAS slot 5 (after floor, mirror, and 3 instances).
  const et = getEmitterTable(backend);
  const recBytes = new Uint8Array(64);
  native.readBuffer(et.meshGpu.lightBufId, 0, 64, recBytes);
  const recF = new Float32Array(recBytes.buffer);
  const instBytes = new Uint8Array(d0.instCount * d0.instStride);
  native.readBuffer(d0.instBufId, 0, instBytes.length, instBytes);
  const instU = new Uint32Array(instBytes.buffer);
  check(recF[0] === 5 && (instU[5 * 8 + 3] & 32) !== 0, `emitter after InstancedMesh tracks global slot 5 (got ${recF[0]})`);

  const s0 = sampleWorld(px0, camera, -2.5 - 0.85, 0, 0.5);
  const s1 = sampleWorld(px0, camera, 0 - 0.85, 0, 0.5);
  const s2 = sampleWorld(px0, camera, 2.5 - 0.85, 0, 0.5);
  const s3Lit = sampleWorld(px0, camera, 4.2 - 0.85, 0, 0.5);
  check(s3Lit.lum > s0.lum + 35 && s3Lit.lum > s1.lum + 35 && s3Lit.lum > s2.lum + 35,
    `active instances 0..2 cast shadows while unused slot 3 stays lit (lit=${s3Lit.lum.toFixed(0)}, shadows=${s0.lum.toFixed(0)}/${s1.lum.toFixed(0)}/${s2.lum.toFixed(0)})`);

  const m0 = sampleWorld(px0, camera, -2.5 * 0.7931, 1.303, -2.5);
  const m1 = sampleWorld(px0, camera, 0, 1.303, -2.5);
  const m2 = sampleWorld(px0, camera, 2.5 * 0.7931, 1.303, -2.5);
  check(m0.r > m0.g + 25 && m1.r > m1.g + 25 && m2.r > m2.g + 25,
    `mirror reflects red instances 0..2 (r-g: ${(m0.r - m0.g).toFixed(0)}, ${(m1.r - m1.g).toFixed(0)}, ${(m2.r - m2.g).toFixed(0)})`);

  // Mutate instance 1's matrix only and verify its shadow moves to the new spot on the next frame.
  dummy.position.set(4.2, 0.6, 0.5);
  dummy.updateMatrix();
  inst.setMatrixAt(1, dummy.matrix);
  inst.instanceMatrix.needsUpdate = true;
  const px1 = renderWithGI();
  const oldSpot1 = sampleWorld(px1, camera, -0.85, 0, 0.5);
  const newSpot1 = sampleWorld(px1, camera, 4.2 - 0.85, 0, 0.5);
  check(oldSpot1.lum > newSpot1.lum + 35,
    `mutating instance 1 moves shadow (old=${oldSpot1.lum.toFixed(0)}, new=${newSpot1.lum.toFixed(0)})`);

  // Lower mesh.count = 1 and verify slots 1 & 2 stop casting shadows and instCount drops by 2.
  inst.count = 1;
  const px2 = renderWithGI();
  const d2 = describeRaytracingScene(backend);
  check(d2.instCount === 4, `lowering inst.count to 1 updates instCount to 4 (got ${d2.instCount})`);
  const cleared1 = sampleWorld(px2, camera, 4.2 - 0.85, 0, 0.5);
  const cleared2 = sampleWorld(px2, camera, 2.5 - 0.85, 0, 0.5);
  check(cleared1.lum > s0.lum + 35 && cleared2.lum > s0.lum + 35,
    `slots 1 and 2 become lit when count drops to 1 (${cleared1.lum.toFixed(0)}, ${cleared2.lum.toFixed(0)})`);
}

// Builds a 2-bone vertical arm (y = 0..4) with Uint16 skinIndex so rtSkinIndex packing is also covered.
function createArmSkinnedMesh(mat) {
  const geom = new THREE.BoxGeometry(0.6, 4, 0.6, 1, 16, 1);
  geom.translate(0, 2, 0);
  const pos = geom.attributes.position;
  const vCount = pos.count;
  const skinIndices = new Uint16Array(vCount * 4);
  const skinWeights = new Float32Array(vCount * 4);
  for (let i = 0; i < vCount; i++) {
    const y = pos.getY(i);
    const w1 = Math.max(0, Math.min(1, (y - 1.5) / 1.0));
    skinIndices[i * 4] = 0;
    skinIndices[i * 4 + 1] = 1;
    skinWeights[i * 4] = 1 - w1;
    skinWeights[i * 4 + 1] = w1;
  }
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  const bone0 = new THREE.Bone();
  const bone1 = new THREE.Bone();
  bone1.position.set(0, 2, 0);
  bone0.add(bone1);
  const mesh = new THREE.SkinnedMesh(geom, mat);
  mesh.castShadow = true;
  mesh.add(bone0);
  mesh.bind(new THREE.Skeleton([bone0, bone1]));
  return { mesh, bone0, bone1 };
}

// ---- Test 2: SkinnedMesh GPU compute skinning + dynamic BLAS update ----
{
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x203040);
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.castShadow = true;
  sun.position.set(0, 10, 10);
  scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.25));

  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9 }),
  );
  floor.receiveShadow = true;

  const mirror = new THREE.Mesh(
    new THREE.PlaneGeometry(12, 5),
    new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.0 }),
  );
  mirror.position.set(0, 2.5, -4.5);

  const armMat = new THREE.MeshStandardMaterial({ color: 0xff2020, roughness: 0.5 });
  const { mesh: arm, bone1 } = createArmSkinnedMesh(armMat);
  scene.add(floor, mirror, arm);

  const camera = new THREE.PerspectiveCamera(55, 1, 0.1, 50);
  camera.position.set(-2.5, 4.5, 9.0);
  camera.lookAt(0, 1.5, 0);
  camera.updateMatrixWorld();

  // Upright pose: shadow falls along x = 0, z = 0..-4; bent spot (1.6, 0, -2.0) is lit.
  frame(scene, camera);
  const pxUp = Uint8Array.from(renderer.readPixels());
  const upShadow = sampleWorld(pxUp, camera, 0, 0, -3.2);
  const upSideLit = sampleWorld(pxUp, camera, 1.6, 0, -2.0);
  check(upSideLit.lum > upShadow.lum + 100,
    `upright SkinnedMesh casts upright shadow (upright=${upShadow.lum.toFixed(0)}, side=${upSideLit.lum.toFixed(0)})`);

  // Bend bone1 90 degrees toward +X without moving arm.position; verify same-frame shadow + mirror reflection.
  bone1.rotation.z = -Math.PI / 2;
  frame(scene, camera);
  const pxBent = Uint8Array.from(renderer.readPixels());
  const bentOldTip = sampleWorld(pxBent, camera, 0, 0, -3.2);
  const bentSideShadow = sampleWorld(pxBent, camera, 1.6, 0, -2.0);
  const bentMirror = sampleWorld(pxBent, camera, 0.5, 2.625, -4.5);
  check(bentOldTip.lum > bentSideShadow.lum + 100,
    `bent SkinnedMesh shadow moves immediately on same frame (oldTip=${bentOldTip.lum.toFixed(0)}, bentSide=${bentSideShadow.lum.toFixed(0)})`);
  check(bentMirror.r > bentMirror.g + 25,
    `mirror reflects bent SkinnedMesh immediately on same frame (r-g=${(bentMirror.r - bentMirror.g).toFixed(0)})`);

  // Stationary frames: rt.deform and blas-update must not run when bones are unchanged.
  for (let i = 0; i < 10; i++) frame(scene, camera);
  renderer.readPixels();
  const passNames = (renderer.frame.describe().passes || []).map(p => p.name);
  check(!passNames.includes('rt.deform') && !passNames.includes('blas-update'),
    `stationary SkinnedMesh skips rt.deform and blas-update (${passNames.join(', ')})`);
}

// ---- Test 3: Handle release & zero steady-state sync allocation ----
{
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x203040);
  scene.add(new THREE.DirectionalLight(0xffffff, 2));
  const floor = new THREE.Mesh(
    new THREE.PlaneGeometry(16, 16).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ color: 0xcccccc }),
  );
  scene.add(floor);
  const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
  camera.position.set(0, 6, 10);
  camera.lookAt(0, 1, 0);
  camera.updateMatrixWorld();

  const N = 20, counts = [];
  for (let k = 0; k < N; k++) {
    const im = new THREE.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshStandardMaterial({ color: 0x40aa40 }), 4);
    const { mesh: sk } = createArmSkinnedMesh(new THREE.MeshStandardMaterial({ color: 0xff4040 }));
    scene.add(im, sk);
    frame(scene, camera);
    scene.remove(im, sk);
    im.geometry.dispose(); im.material.dispose(); im.dispose();
    sk.geometry.dispose(); sk.material.dispose(); sk.skeleton.dispose();
    frame(scene, camera);
    frame(scene, camera);
    renderer.readPixels();
    counts.push(renderer.frame.describe().memory.handles);
  }
  check(counts[N - 1] <= counts[4], `no native handle leak across 20 add/dispose cycles (round 5=${counts[4]}, round ${N}=${counts[N - 1]})`);

  // Shared non-disposed geometry must still evict removed SkinnedMesh handles via liveDeforms sweep.
  const sharedArm = createArmSkinnedMesh(new THREE.MeshStandardMaterial({ color: 0x44aa88 }));
  const sharedGeom = sharedArm.mesh.geometry;
  const sharedCounts = [];
  for (let k = 0; k < N; k++) {
    const b0 = new THREE.Bone();
    const b1 = new THREE.Bone();
    b1.position.set(0, 2, 0);
    b0.add(b1);
    const skShared = new THREE.SkinnedMesh(sharedGeom, sharedArm.mesh.material);
    skShared.add(b0);
    skShared.bind(new THREE.Skeleton([b0, b1]));
    scene.add(skShared);
    frame(scene, camera);
    scene.remove(skShared);
    frame(scene, camera);
    frame(scene, camera);
    renderer.readPixels();
    sharedCounts.push(renderer.frame.describe().memory.handles);
  }
  check(sharedCounts[N - 1] <= sharedCounts[4], `shared-geometry SkinnedMesh evicted without dispose (round 5=${sharedCounts[4]}, round ${N}=${sharedCounts[N - 1]})`);
  // Two raster draws can share the same skeleton as well as a geometry.
  // Removing one must leave the other's cached bone texture live.
  const arm = sharedArm.mesh, rig = arm.skeleton;
  const sharedLit = arm.material;
  // A flat ID colour includes the faces turned away from the sun.
  arm.material = new THREE.MeshBasicMaterial({ color: 0x00ff00, toneMapped: false });
  const twin = new THREE.SkinnedMesh(sharedGeom, arm.material);
  // Attached mode would cancel the twin's offset against the shared rig.
  twin.bindMode = THREE.DetachedBindMode;
  twin.bind(rig, arm.bindMatrix);
  twin.position.x = 1.5;
  scene.add(arm, twin);
  const settled = () => {
    frame(scene, camera); frame(scene, camera); frame(scene, camera);
    // Consecutive ray samples differ even at rest. Compare the exact
    // footprint of these two green meshes against the neutral ground.
    const pixels = renderer.readPixels(), mask = Buffer.alloc(W * H);
    for (let i = 0; i < mask.length; i++) {
      const p = i * 4;
      mask[i] = pixels[p + 1] > Math.max(pixels[p], pixels[p + 2]) + 10 ? 1 : 0;
    }
    return mask;
  };
  const together = settled(), texture = rig.boneTexture;
  let disposals = 0;
  texture.addEventListener('dispose', () => disposals++);
  const id = backend.get(texture).id;
  scene.remove(twin);
  const single = settled();
  const visible = mask => mask.reduce((a, x) => a + x, 0);
  check(visible(single) > 100 && visible(together) > 1.5 * visible(single),
    `distinct shared-rig silhouettes (${visible(single)} px alone, ${visible(together)} px together)`);
  check(id !== undefined && backend.get(texture).id === id,
    'the remaining user of a shared skeleton keeps the same live texture');
  scene.remove(arm);
  settled();
  check(disposals === 0 && rig.boneTexture === texture && !renderer._textures.has(texture),
    'only the unused renderer upload was retired');
  scene.add(arm, twin);
  check(settled().equals(together) && renderer._textures.has(texture) && rig.boneTexture === texture,
    'reattached skinned objects draw the same silhouette using the original texture');
  scene.remove(arm, twin);
  rig.dispose();
  sharedLit.dispose();
  sharedGeom.dispose();
  sharedArm.mesh.material.dispose();

  // Steady-state allocation check with 200-instance InstancedMesh + static and animated SkinnedMesh.
  const inst200 = new THREE.InstancedMesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), new THREE.MeshStandardMaterial({ color: 0x2288ff }), 200);
  const d = new THREE.Object3D();
  for (let k = 0; k < 200; k++) {
    d.position.set((k % 20) * 0.4 - 4, 0.2, Math.floor(k / 20) * 0.4 - 2);
    d.updateMatrix();
    inst200.setMatrixAt(k, d.matrix);
  }
  inst200.instanceMatrix.needsUpdate = true;
  const { mesh: skSteady, bone1: steadyBone1 } = createArmSkinnedMesh(new THREE.MeshStandardMaterial({ color: 0xff2222 }));
  scene.add(inst200, skSteady);
  for (let i = 0; i < 5; i++) frame(scene, camera);
  for (let i = 0; i < 3000; i++) { renderer.info.frame++; updateRaytracingScene(renderer, scene, { camera }); }

  const measureAlloc = async (stepFn, M) => {
    let best = null;
    for (let pass = 0; pass < 2; pass++) {
      const s = new Session();
      s.connect();
      const post = (m, p) => new Promise((res, rej) => s.post(m, p, (e, r) => (e ? rej(e) : res(r))));
      await post('HeapProfiler.startSampling', { samplingInterval: 32, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
      for (let i = 0; i < M; i++) stepFn(i);
      const { profile } = await post('HeapProfiler.stopSampling');
      s.disconnect();
      let bytes = 0;
      const where = new Map();
      const walk = n => {
        if (/raytracing\.js/.test(n.callFrame.url)) {
          const key = `${n.callFrame.functionName}:${n.callFrame.lineNumber + 1}`;
          bytes += n.selfSize;
          where.set(key, (where.get(key) || 0) + n.selfSize);
        }
        n.children.forEach(walk);
      };
      walk(profile.head);
      if (!best || bytes / M < best.perFrame) best = { perFrame: bytes / M, where: [...where].filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') };
    }
    return best;
  };

  const bestStatic = await measureAlloc(() => {
    renderer.info.frame++;
    updateRaytracingScene(renderer, scene, { camera });
  }, 200);
  check(bestStatic.perFrame < 128, `zero steady-state allocation in raytracing.js (${bestStatic.perFrame.toFixed(1)} bytes/frame sampled${bestStatic.where ? ': ' + bestStatic.where : ''})`);

  // Match the 3000-frame JIT warmup in rt-sync-check.mjs after transitioning from static to animated bones.
  for (let i = 0; i < 3000; i++) {
    steadyBone1.rotation.z = Math.sin(i * 0.05) * 0.3;
    renderer.beginFrame();
    updateRaytracingScene(renderer, scene, { camera });
  }
  const bestAnim = await measureAlloc(i => {
    steadyBone1.rotation.z = Math.sin((3000 + i) * 0.05) * 0.3;
    renderer.beginFrame();
    updateRaytracingScene(renderer, scene, { camera });
  }, 200);
  check(bestAnim.perFrame < 128, `zero animated-skin allocation in raytracing.js (${bestAnim.perFrame.toFixed(1)} bytes/frame sampled${bestAnim.where ? ': ' + bestAnim.where : ''})`);
}

await renderer.dispose();
process.exit(failed ? 1 : 0);
