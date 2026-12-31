// Verification suite for N2 (experimental native on-demand scene buffers) and C3 (SSR via @threedog/post-effects reflections()).
// Runs strictly serially on one D3D12 device per phase; exits non-zero on any contract or readback failure.
import '../src/register.js';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';

const THREE = await import('three/webgpu');
const { vec4, float, uv } = await import('three/tsl');
const { runFrames } = await import('../src/scripted.js');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { writePng } = await import('../src/png.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

const hasCode = (err, code) => String(err?.message ?? err).includes(`[${code}]`);
const W = 640, H = 360;
const FIXED_EXP = 0.18;
const EV100 = exposureToEv100(FIXED_EXP);
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function stepFrames(engine, n = 4) {
  await runFrames(engine, n);
}

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

function samplePx(img, u, v) {
  const x = Math.min(img.width - 1, Math.max(0, Math.round(u * (img.width - 1))));
  const y = Math.min(img.height - 1, Math.max(0, Math.round(v * (img.height - 1))));
  const i = (y * img.width + x) * 4;
  return [img.data[i], img.data[i + 1], img.data[i + 2], img.data[i + 3]];
}

function boxStats(img, box) {
  const [x0, y0, w, h] = box;
  const vals = [];
  let rS = 0, gS = 0, bS = 0;
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      vals.push(lum(r, g, b));
      rS += r; gS += g; bS += b;
    }
  }
  vals.sort((a, b) => a - b);
  const n = vals.length || 1;
  const mR = rS / n, mG = gS / n, mB = bS / n;
  return {
    median: +vals[n >> 1].toFixed(5),
    mean: +lum(mR, mG, mB).toFixed(5),
    bOverR: mR > 1e-6 ? +(mB / mR).toFixed(3) : null,
  };
}

async function medianGpuMs(engine, frames = 30) {
  const vals = [];
  for (let i = 0; i < frames; i++) {
    await runFrames(engine, 1);
    const ms = engine.renderer.frame?.describe?.().gpuMs;
    if (typeof ms === 'number' && Number.isFinite(ms)) vals.push(ms);
  }
  vals.sort((a, b) => a - b);
  return vals.length ? +vals[vals.length >> 1].toFixed(3) : null;
}

function isFiniteRGBA(px) {
  return Number.isFinite(px[0]) && Number.isFinite(px[1]) && Number.isFinite(px[2]) && Number.isFinite(px[3]);
}

function makeSkinnedFlag() {
  // Two-bone skinned strip facing +Z: bone0 anchors the lower half, bone1 bends the upper half.
  const geom = new THREE.PlaneGeometry(1.4, 2.0, 4, 8);
  const pos = geom.attributes.position;
  const skinIndices = [];
  const skinWeights = [];
  for (let i = 0; i < pos.count; i++) {
    const y = pos.getY(i);
    const w1 = Math.max(0, Math.min(1, (y + 0.2) / 1.0));
    const w0 = 1 - w1;
    skinIndices.push(0, 1, 0, 0);
    skinWeights.push(w0, w1, 0, 0);
  }
  geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
  geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
  const bone0 = new THREE.Bone();
  bone0.position.set(0, -1.0, 0);
  const bone1 = new THREE.Bone();
  bone1.position.set(0, 1.0, 0);
  bone0.add(bone1);
  const skeleton = new THREE.Skeleton([bone0, bone1]);
  const mat = new THREE.MeshStandardMaterial({ color: 0xdddddd, metalness: 0.1, roughness: 0.6, side: THREE.DoubleSide });
  const mesh = new THREE.SkinnedMesh(geom, mat);
  mesh.add(bone0);
  mesh.bind(skeleton);
  mesh.updateMatrixWorld(true);
  return { mesh, bone0, bone1, skeleton };
}

function worldBox(cam, worldPos, w, h, halfPx = 6) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * w);
  const cy = Math.round((0.5 - v.y * 0.5) * h);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

// ---------- Phase 1: explicit postBuffers=false still rejects ----------
async function testDefaultOff() {
  const engine = standaloneQuality({
    title: 'n2-explicit-off', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', postBuffers: false, rt: false, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  await engine.quality.prepare(engine.scene, engine.camera);
  assert.throws(
    () => engine.gfx.post.add({ name: 'bufOff', slot: 'hdr', needsBuffers: ['normal'], node: c => c }),
    e => hasCode(e, 'native-post-conflict'),
    'postBuffers: false must still throw native-post-conflict',
  );
  console.log('ok   explicit postBuffers=false still rejects needsBuffers with native-post-conflict');
  await engine.dispose();
}

// ---------- Phase 2: N2 guards, packing, readback accuracy, reversed depth, release ----------
async function testN2Buffers({ upscaler = 'off', maxPostAttachments = null, label = upscaler }) {
  const engine = standaloneQuality({
    title: `n2-${label}`, width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, upscaler, exposure: { ev100: EV100 }, postBuffers: true, maxPostAttachments, log: false },
  });
  await engine.start();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 50);
  cam.position.set(0, 0, 4);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();

  // Left: matte red dielectric facing +Z; Right: glossy metal facing +Z; Far: background plane; Near: moving box
  const leftMat = new THREE.MeshStandardMaterial({ color: 0xcc2222, metalness: 0.0, roughness: 0.85 });
  const left = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 2.2), leftMat);
  left.position.set(-1.25, 0, 0);
  const rightMat = new THREE.MeshStandardMaterial({ color: 0x33aa44, metalness: 0.9, roughness: 0.2 });
  const right = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 2.2), rightMat);
  right.position.set(1.25, 0, 0);
  const far = new THREE.Mesh(new THREE.PlaneGeometry(6, 4), new THREE.MeshStandardMaterial({ color: 0x444444, roughness: 1 }));
  far.position.set(0, 0, -6);
  const mover = new THREE.Mesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), new THREE.MeshStandardMaterial({ color: 0xeeeeee, metalness: 0.5, roughness: 0.4 }));
  mover.position.set(0, 0.2, 0.6);
  const glass = new THREE.Mesh(new THREE.PlaneGeometry(0.6, 0.6), new THREE.MeshStandardMaterial({ color: 0x88ccff, transparent: true, opacity: 0.35 }));
  glass.position.set(0, -0.8, 1.0);
  scene.add(left, right, far, mover, glass, new THREE.AmbientLight(0xffffff, 1));

  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 3);

  // Zero buffer effects -> zero extra MRT attachments
  const baseDesc = engine.quality.describe().postBuffers;
  assert.equal(baseDesc.enabled, true);
  assert.deepEqual(baseDesc.requested, []);
  if (upscaler === 'off') {
    assert.deepEqual(baseDesc.attachments, ['output']);
  } else {
    assert.ok(baseDesc.attachments.includes('velocity'), 'upscaler should own velocity');
    assert.ok(!baseDesc.attachments.includes('normal'));
    assert.ok(!baseDesc.attachments.includes('diffuse'));
    assert.ok(!baseDesc.attachments.includes('metalRough'));
  }
  console.log(`ok   [${label}] zero demand adds zero extra MRT attachments:`, JSON.stringify(baseDesc.attachments));

  // Lock guards remain intact
  assert.throws(() => engine.gfx.post.add({ name: 'badScene', slot: 'scene', node: c => c }), e => hasCode(e, 'native-post-conflict'));
  assert.throws(() => engine.gfx.post.add({ name: 'badBuf', slot: 'hdr', needsBuffers: ['bogus'], node: c => c }), e => hasCode(e, 'native-post-conflict'));
  assert.throws(() => engine.quality.scenePass.setMRT(null), e => hasCode(e, 'native-post-conflict'));
  assert.throws(() => { engine.quality.scenePass.contextNode = null; }, e => hasCode(e, 'native-post-conflict'));
  console.log(`ok   [${label}] lock guards intact (slot scene, bogus buf, setMRT, contextNode)`);

  if (maxPostAttachments !== null) {
    assert.throws(
      () => engine.gfx.post.add({ name: 'tooMany', slot: 'hdr', needsBuffers: ['normal', 'diffuse', 'metalRough'], node: c => c }),
      e => hasCode(e, 'native-post-conflict'),
    );
    assert.deepEqual(engine.quality.describe().postBuffers.attachments, baseDesc.attachments);
    console.log(`ok   [${label}] maxPostAttachments=${maxPostAttachments} overflow throws cleanly without mutating pipeline`);
    await engine.dispose();
    return;
  }

  // Read back normal + diffuse + metalRough + velocity
  const probeNormal = engine.gfx.post.add({
    name: 'probeNormal', slot: 'hdr', needsBuffers: ['normal'],
    node: (input, { buffer }) => vec4(buffer('normal').rgb, input.a),
  });
  await stepFrames(engine, 3);
  const nImg = await readLin(engine);
  const nCenter = samplePx(nImg, 0.25, 0.5);
  assert.ok(nCenter[2] > 0.9, `expected view-space normal.z > 0.9 on facing plane, got ${JSON.stringify(nCenter)}`);
  // Glass transparent plane sits at (0, -0.8, 1.0) -> approx (u=0.5, v=0.785).
  const nGlass = samplePx(nImg, 0.5, 0.785);
  assert.ok(isFiniteRGBA(nGlass), `expected finite normal sample over transparent mesh, got ${JSON.stringify(nGlass)}`);
  probeNormal.remove();

  const probeDiff = engine.gfx.post.add({
    name: 'probeDiff', slot: 'hdr', needsBuffers: ['diffuse'],
    node: (input, { buffer }) => vec4(buffer('diffuse').rgb, input.a),
  });
  await stepFrames(engine, 3);
  const dImg = await readLin(engine);
  const dLeft = samplePx(dImg, 0.25, 0.5);
  assert.ok(dLeft[0] > dLeft[1] * 4 && dLeft[0] > 0.4, `expected red diffuse on left plane, got ${JSON.stringify(dLeft)}`);
  probeDiff.remove();

  const probeMR = engine.gfx.post.add({
    name: 'probeMR', slot: 'hdr', needsBuffers: ['metalRough'],
    node: (input, { buffer }) => { const mr = buffer('metalRough'); return vec4(mr.x, mr.y, 0, input.a); },
  });
  await stepFrames(engine, 3);
  const mrImg = await readLin(engine);
  const mrLeft = samplePx(mrImg, 0.25, 0.5);
  const mrRight = samplePx(mrImg, 0.75, 0.5);
  assert.ok(mrLeft[0] < 0.08 && Math.abs(mrLeft[1] - 0.85) < 0.08, `dielectric metalRough mismatch: ${JSON.stringify(mrLeft)}`);
  assert.ok(Math.abs(mrRight[0] - 0.9) < 0.08 && Math.abs(mrRight[1] - 0.2) < 0.08, `metal metalRough mismatch: ${JSON.stringify(mrRight)}`);
  probeMR.remove();

  // Combined velocity + metalRough packing contract
  const probeVM = engine.gfx.post.add({
    name: 'probeVM', slot: 'hdr', needsBuffers: ['velocity', 'metalRough'],
    node: (input, { buffer }) => {
      const v = buffer('velocity');
      const mr = buffer('metalRough');
      return vec4(v.x.abs().mul(20), v.y.abs().mul(20), mr.x, input.a);
    },
  });
  await stepFrames(engine, 2);
  mover.position.x = 0.22;
  mover.updateMatrixWorld();
  await stepFrames(engine, 1);
  const vmDesc = engine.quality.describe().postBuffers;
  const vmImg = await readLin(engine);
  const vmRight = samplePx(vmImg, 0.75, 0.5);
  if (upscaler === 'off') {
    assert.equal(vmDesc.packed, true, 'velocity+metalRough should pack when upscaler is off');
    assert.ok(!vmDesc.attachments.includes('metalRough'), 'metalRough should ride in velocity.zw');
  } else {
    assert.equal(vmDesc.packed, false, 'never pack metalRough into velocity.zw when upscaling');
    assert.ok(vmDesc.attachments.includes('metalRough'), 'metalRough must be separate attachment while upscaling');
  }
  assert.ok(Math.abs(vmRight[2] - 0.9) < 0.08, `packed metalness mismatch: ${JSON.stringify(vmRight)}`);
  probeVM.remove();

  // Separate velocity read on moving cube (check non-zero motion vector)
  let maxVel = 0;
  const probeVel = engine.gfx.post.add({
    name: 'probeVel', slot: 'hdr', needsBuffers: ['velocity'],
    node: (input, { buffer }) => { const v = buffer('velocity'); return vec4(v.x.abs().mul(100), v.y.abs().mul(100), float(0), input.a); },
  });
  mover.position.x = -0.3;
  await stepFrames(engine, 2);
  mover.position.x = 0.3;
  mover.updateMatrixWorld();
  engine.quality.linearView(true);
  await stepFrames(engine, 1);
  const vImg = await engine.quality.readLinear();
  engine.quality.linearView(false);
  for (let i = 0; i < vImg.data.length; i += 4) maxVel = Math.max(maxVel, vImg.data[i], vImg.data[i + 1]);
  assert.ok(maxVel > 0.5, `expected non-zero velocity on moved cube, maxVel=${maxVel}`);
  probeVel.remove();

  // Reversed depth check (near > far)
  const probeDepth = engine.gfx.post.add({
    name: 'probeDepth', slot: 'hdr', needsBuffers: ['normal'],
    node: (input, { scenePass }) => {
      const d = scenePass.getTextureNode('depth').sample(uv()).r;
      return vec4(d, d, d, input.a);
    },
  });
  await stepFrames(engine, 2);
  const depImg = await readLin(engine);
  const dNear = samplePx(depImg, 0.25, 0.5)[0];
  const dFar = samplePx(depImg, 0.5, 0.15)[0];
  assert.ok(dNear > dFar, `expected reversed depth (near > far), got near=${dNear}, far=${dFar}`);
  probeDepth.remove();

  // Release back to baseline with zero alias violations
  await stepFrames(engine, 3);
  const afterDesc = engine.quality.describe().postBuffers;
  assert.deepEqual(afterDesc.attachments, baseDesc.attachments, 'removing buffer effects must restore baseline attachments');
  const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations;
  assert.equal(aliasViol, 0, `expected 0 aliasViolations, got ${aliasViol}`);
  console.log(`ok   [${label}] readback verified (nZ=${nCenter[2].toFixed(3)}, diffR=${dLeft[0].toFixed(3)}, mrL=${mrLeft[0].toFixed(2)}/${mrLeft[1].toFixed(2)}, mrR=${mrRight[0].toFixed(2)}/${mrRight[1].toFixed(2)}, packed=${vmDesc.packed}, maxVel=${maxVel.toFixed(2)}, depth=${dNear.toFixed(4)}>${dFar.toFixed(4)}, aliasViol=${aliasViol})`);

  await engine.dispose();
}

// ---------- Phase 3: C3 SSR live on courtyard-hall ----------
async function settleCourtyard(engine) {
  engine.gfx.gi.set({ auto: true });
  let stable = 0;
  for (let i = 0; i < 4000 && stable < 10; i++) {
    await runFrames(engine, 1);
    const pool = engine.describe().render?.gi?.pool;
    stable = pool?.auto?.baked > 0 && pool.auto.baked === pool.auto.bricks && pool.cover.ready && !pool.unsettled && !pool.cover.queued ? stable + 1 : 0;
  }
  assert.equal(stable, 10, 'courtyard GI did not settle within 4000 frames');
}

async function testC3SSR({ camKey = 'hall', upscaler = 'off', savePrefix = null }) {
  const { scene, camera, beforeRender } = buildCourtyard({ cam: camKey });
  const daylight = staticDaylight(scene);
  const cw = 960, ch = 540;
  const engine = standaloneQuality({
    brickGi: true, title: `c3-ssr-${camKey}-${upscaler}`, width: cw, height: ch, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler, exposure: { ev100: EV100 }, postBuffers: true, log: false },
  });
  await engine.start();
  if (beforeRender) await beforeRender(engine.renderer);
  engine.scene = scene;
  engine.camera = camera;
  await engine.quality.prepare(scene, camera);
  camera.aspect = cw / ch;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  await settleCourtyard(engine);

  const boxes = {
    brassLampBase: worldBox(camera, [0.72, 0.05, -2.05], cw, ch, 4),
    brassLampPole: worldBox(camera, [0.72, 0.9, -2.05], cw, ch, 2),
    brassOrb: worldBox(camera, [0.55, 1.12, -3.55], cw, ch, 6),
    shadedOpenFloor: worldBox(camera, [0.4, 0.02, -2.5], cw, ch, 12),
    glazedVase: worldBox(camera, [-1.60, 0.93, -0.37], cw, ch, 5),
    terracottaWall: worldBox(camera, [-1.5, 2.0, -4.45], cw, ch, 18),
  };

  // Measure SSR OFF
  await stepFrames(engine, 10);
  const offAttachments = [...engine.quality.describe().postBuffers.attachments];
  const offPixels = engine.renderer.readPixels();
  const offLin = await readLin(engine);
  const offMem = engine.renderer.frame?.describe?.().memory ?? {};
  const offGpu = engine.renderer.frame?.describe?.().gpuMs ?? null;
  const offStats = Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, boxStats(offLin, b)]));

  // Measure SSR ON (intensity 0.6, half-res)
  const ssrFx = engine.gfx.post.add(reflections({ intensity: 0.6, resolutionScale: 0.5 }));
  await stepFrames(engine, 12);
  const onDesc = engine.quality.describe().postBuffers;
  const onMem = engine.renderer.frame?.describe?.().memory ?? {};
  const onGpu = engine.renderer.frame?.describe?.().gpuMs ?? null;
  if (savePrefix) {
    mkdirSync(resolve('out'), { recursive: true });
    const rgba = engine.renderer.readPixels();
    writePng(resolve(`out/${savePrefix}.png`), rgba, cw, ch);
  }
  const onPixels = engine.renderer.readPixels();
  const onLin = await readLin(engine);
  const onStats = Object.fromEntries(Object.entries(boxes).map(([k, b]) => [k, boxStats(onLin, b)]));

  // Turn off and verify attachments restored
  ssrFx.remove();
  await stepFrames(engine, 4);
  const afterDesc = engine.quality.describe().postBuffers;
  const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations;

  console.log(`C3_SSR ${JSON.stringify({
    camKey, upscaler,
    attachmentsOn: onDesc.attachments,
    attachmentsAfter: afterDesc.attachments,
    offTransientMB: offMem.transientMB ?? null,
    onTransientMB: onMem.transientMB ?? null,
    offPeakMB: offMem.peakMB ?? null,
    onPeakMB: onMem.peakMB ?? null,
    offGpuMs: offGpu,
    onGpuMs: onGpu,
    aliasViolations: aliasViol,
    offStats,
    onStats,
  })}`);

  assert.deepEqual(onDesc.attachments, offAttachments, 'SSR uses its own guide pass, not extra beauty attachments');
  assert.deepEqual(afterDesc.attachments, offAttachments, 'SSR removal must restore the base attachments');
  assert.ok(onPixels.some((v, i) => i % 4 !== 3 && v !== offPixels[i]), 'SSR produced no visible change');
  assert.equal(aliasViol, 0, `SSR aliasViolations=${aliasViol}`);
  daylight?.map?.dispose();
  await engine.dispose();
}

// ---------- Phase 4: SkinnedMesh bone animation & resize (640x360 -> 480x270 -> 640x360) ----------
async function testSkinnedAndResize() {
  const engine = standaloneQuality({
    title: 'n2-skinned-resize', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, upscaler: 'off', exposure: { ev100: EV100 }, postBuffers: true, log: false },
  });
  await engine.start();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 50);
  cam.position.set(0, 0, 4);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();

  const { mesh: skinned, bone1 } = makeSkinnedFlag();
  scene.add(skinned, new THREE.AmbientLight(0xffffff, 1));

  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 3);

  // SkinnedMesh normal readback before and after rotating bone1.
  const probeNormal = engine.gfx.post.add({
    name: 'skinNormal', slot: 'hdr', needsBuffers: ['normal'],
    node: (input, { buffer }) => vec4(buffer('normal').rgb, input.a),
  });
  await stepFrames(engine, 3);
  const nBeforeImg = await readLin(engine);
  const nBefore = samplePx(nBeforeImg, 0.5, 0.35);
  assert.ok(isFiniteRGBA(nBefore) && nBefore[2] > 0.85, `expected finite +Z normal on rest SkinnedMesh, got ${JSON.stringify(nBefore)}`);

  // Probe texture metadata once for N2 buffer spec verification.
  const probeMeta = engine.gfx.post.add({
    name: 'metaAll', slot: 'hdr', needsBuffers: ['normal', 'diffuse', 'metalRough', 'velocity'],
    node: (input, { buffer }) => vec4(
      input.rgb
        .add(buffer('normal').rgb.mul(0.0001))
        .add(buffer('diffuse').rgb.mul(0.0001))
        .add(buffer('metalRough').x.mul(0.0001))
        .add(buffer('velocity').x.mul(0.0001)),
      input.a,
    ),
  });
  await stepFrames(engine, 2);
  const metaDesc = engine.quality.describe().postBuffers;
  const sp = engine.quality.scenePass;
  const texMeta = {};
  for (const name of ['output', 'depth', 'normal', 'diffuse', 'velocity']) {
    const tex = name === 'depth' ? sp.renderTarget?.depthTexture : sp.getTexture?.(name);
    if (tex) texMeta[name] = { width: tex.image?.width ?? sp.renderTarget?.width, height: tex.image?.height ?? sp.renderTarget?.height, type: tex.type };
  }
  console.log(`N2_META ${JSON.stringify({ packed: metaDesc.packed, attachments: metaDesc.attachments, texMeta })}`);
  probeMeta.remove();

  // Rotate bone1 to bend the upper half of the SkinnedMesh and verify normal updates cleanly.
  // Do not call skeleton.update() manually: Three.js Skinning.js snapshots previousBoneMatrices
  // from boneMatrices before calling skeleton.update() once per frame inside OnObjectUpdate.
  bone1.rotation.y = 0.7;
  bone1.rotation.z = 0.25;
  skinned.updateMatrixWorld(true);
  await stepFrames(engine, 3);
  const nAfterImg = await readLin(engine);
  const nAfter = samplePx(nAfterImg, 0.5, 0.35);
  const nDelta = Math.hypot(nAfter[0] - nBefore[0], nAfter[1] - nBefore[1], nAfter[2] - nBefore[2]);
  assert.ok(isFiniteRGBA(nAfter) && nDelta > 0.15, `expected SkinnedMesh normal to change finitely after bone rotation, before=${JSON.stringify(nBefore)} after=${JSON.stringify(nAfter)} delta=${nDelta.toFixed(3)}`);
  probeNormal.remove();

  // Rotate bone1 across a single frame and verify finite non-zero SkinnedMesh velocity readback.
  const probeVel = engine.gfx.post.add({
    name: 'skinVel', slot: 'hdr', needsBuffers: ['velocity'],
    node: (input, { buffer }) => { const v = buffer('velocity'); return vec4(v.x.abs().mul(100), v.y.abs().mul(100), float(0), input.a); },
  });
  bone1.rotation.y = -0.3;
  bone1.rotation.z = 0.0;
  skinned.updateMatrixWorld(true);
  await stepFrames(engine, 3);
  bone1.rotation.y = 0.65;
  bone1.rotation.z = 0.2;
  skinned.updateMatrixWorld(true);
  engine.quality.linearView(true);
  await stepFrames(engine, 1);
  const skinVelImg = await engine.quality.readLinear();
  engine.quality.linearView(false);
  let maxSkinVel = 0;
  let allSkinFinite = true;
  for (let i = 0; i < skinVelImg.data.length; i += 4) {
    const vx = skinVelImg.data[i], vy = skinVelImg.data[i + 1];
    if (!Number.isFinite(vx) || !Number.isFinite(vy)) { allSkinFinite = false; break; }
    if (vx > maxSkinVel) maxSkinVel = vx;
    if (vy > maxSkinVel) maxSkinVel = vy;
  }
  assert.ok(allSkinFinite, 'SkinnedMesh velocity readback must be finite');
  assert.ok(maxSkinVel > 0.1, `expected non-zero SkinnedMesh velocity after bone rotation, maxVel=${maxSkinVel}`);
  probeVel.remove();

  // Resize test: 640x360 -> 480x270 -> 640x360 via NativeRenderer.setSize.
  bone1.rotation.set(0, 0, 0);
  skinned.updateMatrixWorld(true);
  const probeResize = engine.gfx.post.add({
    name: 'resizeNormal', slot: 'hdr', needsBuffers: ['normal'],
    node: (input, { buffer }) => vec4(buffer('normal').rgb, input.a),
  });
  await stepFrames(engine, 3);
  const r0 = await readLin(engine);
  assert.equal(r0.width, 640); assert.equal(r0.height, 360);

  engine.renderer.setSize(480, 270, false);
  cam.aspect = 480 / 270;
  cam.updateProjectionMatrix();
  await stepFrames(engine, 3);
  assert.ok(engine.quality.postBufferNode('normal') !== null, 'postBufferNode(normal) must remain valid after resize to 480x270');
  const rtSmall = engine.quality.scenePass.renderTarget;
  const rSmall = await readLin(engine);
  const nSmall = samplePx(rSmall, 0.5, 0.5);
  assert.equal(rtSmall.width, 480, `expected scenePass.renderTarget width 480, got ${rtSmall.width}`);
  assert.equal(rtSmall.height, 270, `expected scenePass.renderTarget height 270, got ${rtSmall.height}`);
  assert.equal(rSmall.width, 480, `expected readLinear width 480, got ${rSmall.width}`);
  assert.equal(rSmall.height, 270, `expected readLinear height 270, got ${rSmall.height}`);
  assert.ok(isFiniteRGBA(nSmall) && nSmall[2] > 0.85, `expected valid normal at 480x270, got ${JSON.stringify(nSmall)}`);

  engine.renderer.setSize(640, 360, false);
  cam.aspect = 640 / 360;
  cam.updateProjectionMatrix();
  await stepFrames(engine, 3);
  const rtRestored = engine.quality.scenePass.renderTarget;
  const rRestored = await readLin(engine);
  const nRestored = samplePx(rRestored, 0.5, 0.5);
  assert.equal(rtRestored.width, 640, `expected restored scenePass.renderTarget width 640, got ${rtRestored.width}`);
  assert.equal(rtRestored.height, 360, `expected restored scenePass.renderTarget height 360, got ${rtRestored.height}`);
  assert.equal(rRestored.width, 640, `expected restored readLinear width 640, got ${rRestored.width}`);
  assert.equal(rRestored.height, 360, `expected restored readLinear height 360, got ${rRestored.height}`);
  assert.ok(isFiniteRGBA(nRestored) && nRestored[2] > 0.85, `expected valid normal after restore to 640x360, got ${JSON.stringify(nRestored)}`);

  probeResize.remove();
  await stepFrames(engine, 3);
  const afterDesc = engine.quality.describe().postBuffers;
  assert.deepEqual(afterDesc.attachments, ['output'], 'removing resize probe must restore baseline attachments');
  const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations;
  assert.equal(aliasViol, 0, `expected 0 aliasViolations after skinned+resize, got ${aliasViol}`);
  console.log(`ok   [skinned+resize] normalDelta=${nDelta.toFixed(3)}, maxSkinVel=${maxSkinVel.toFixed(2)}, resize=640x360->480x270->640x360, nRestoredZ=${nRestored[2].toFixed(3)}, aliasViol=${aliasViol}`);

  await engine.dispose();
}

// ---------- Phase 5: Steady 30-frame median GPU ms + transient/peak VRAM deltas ----------
async function testSteadyCosts() {
  const { scene, camera, beforeRender } = buildCourtyard({ cam: 'hall' });
  const daylight = staticDaylight(scene);
  const cw = 960, ch = 540;
  const engine = standaloneQuality({
    brickGi: true, title: 'n2-steady-cost', width: cw, height: ch, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: EV100 }, postBuffers: true, log: false },
  });
  await engine.start();
  if (beforeRender) await beforeRender(engine.renderer);
  engine.scene = scene;
  engine.camera = camera;
  await engine.quality.prepare(scene, camera);
  camera.aspect = cw / ch;
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);

  await settleCourtyard(engine);

  async function measureMode(label, setupFn) {
    const fx = setupFn();
    await stepFrames(engine, 10);
    const gpuMs = await medianGpuMs(engine, 30);
    const fDesc = engine.renderer.frame?.describe?.() ?? {};
    const mem = fDesc.memory ?? {};
    const pb = engine.quality.describe().postBuffers;
    const row = {
      mode: label,
      packed: pb.packed,
      attachments: pb.attachments,
      medianGpuMs: gpuMs,
      transientMB: mem.transientMB ?? null,
      peakMB: mem.peakMB ?? null,
      aliasViolations: mem.aliasViolations,
    };
    assert.equal(row.aliasViolations, 0, `${label} aliasViolations=${row.aliasViolations}`);
    if (fx) fx.remove();
    await stepFrames(engine, 4);
    return row;
  }

  const offRow = await measureMode('off', () => null);
  const nmrRow = await measureMode('normal+metalRough', () => engine.gfx.post.add({
    name: 'costNMR', slot: 'hdr', needsBuffers: ['normal', 'metalRough'],
    node: (input, { buffer }) => {
      const n = buffer('normal');
      const mr = buffer('metalRough');
      return vec4(input.rgb.add(n.rgb.mul(0.0001)).add(vec4(mr.x, mr.y, 0, 0).rgb.mul(0.0001)), input.a);
    },
  }));
  const all4Row = await measureMode('all4-packed', () => engine.gfx.post.add({
    name: 'costAll4', slot: 'hdr', needsBuffers: ['normal', 'diffuse', 'metalRough', 'velocity'],
    node: (input, { buffer }) => {
      const n = buffer('normal');
      const d = buffer('diffuse');
      const mr = buffer('metalRough');
      const v = buffer('velocity');
      return vec4(input.rgb
        .add(n.rgb.mul(0.0001))
        .add(d.rgb.mul(0.0001))
        .add(vec4(mr.x, mr.y, v.x, 0).rgb.mul(0.0001)), input.a);
    },
  }));

  console.log(`N2_STEADY ${JSON.stringify([offRow, nmrRow, all4Row])}`);
  daylight?.map?.dispose();
  await engine.dispose();
}

await testDefaultOff();
await testN2Buffers({ upscaler: 'off', label: 'off' });
await testN2Buffers({ upscaler: 'off', maxPostAttachments: 2, label: 'overflow' });
await testN2Buffers({ upscaler: 'auto', label: 'upscale-auto' });
await testSkinnedAndResize();
await testSteadyCosts();
await testC3SSR({ camKey: 'hall', upscaler: 'off', savePrefix: 'c3-ssr-hall' });
await testC3SSR({ camKey: 'transition', upscaler: 'off', savePrefix: 'c3-ssr-transition' });
console.log('ALL N2 + C3 CHECKS PASSED');
process.exit(0);
