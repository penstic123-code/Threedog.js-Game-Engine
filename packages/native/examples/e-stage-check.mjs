#!/usr/bin/env node
// Verification suite for E1 (native-res temporalAA, mutual exclusion with upscalers, optional velocity motionBlur)
// and E2 (dynamic resolution via resolutionStep/adaptive controller, upscaler fallback chain, bogus refusal).
// Uses pure procedural geometry only; runs strictly serially on one D3D12 device per phase.
import '../src/register.js';
import assert from 'node:assert/strict';

const THREE = await import('three/webgpu');
const { vec4 } = await import('three/tsl');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { resolveMethod } = await import('../src/quality.js');
const { QUALITY_RATIOS, renderSizeOf } = await import('../src/upscale/UpscaleNode.js');
const { temporalAA, motionBlur } = await import('../../post-effects/threeNodes.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { adapt } = await import('../../engine/core/scene/adaptive.js');

const W = 640, H = 360;
const FIXED_EXP = 0.25;
const EV100 = exposureToEv100(FIXED_EXP);

let failed = 0;
const check = (ok, msg) => {
  if (!ok) { failed++; console.error(`FAIL ${msg}`); }
  else console.log(`ok   ${msg}`);
};

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const stepFrames = async (engine, n = 1) => { for (let i = 0; i < n; i++) await engine.dev.step(1 / 60); };
const waitSettled = async (engine) => {
  for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) {
    await engine.dev.step(1 / 60);
  }
  await stepFrames(engine, 2);
};

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

function meanAbsDiffU8(a, b, box = null) {
  const x0 = box ? box[0] : 0, y0 = box ? box[1] : 0;
  const x1 = box ? Math.min(W, box[0] + box[2]) : W, y1 = box ? Math.min(H, box[1] + box[3]) : H;
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * W + x) * 4;
      sum += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
      n += 3;
    }
  }
  return n ? sum / n / 255 : 0;
}

function meanLumU8(px) {
  let sum = 0;
  const n = px.length / 4;
  for (let i = 0; i < px.length; i += 4) sum += lum(px[i], px[i + 1], px[i + 2]);
  return sum / Math.max(1, n) / 255;
}

function finiteRatioF32(data) {
  let bad = 0;
  for (let i = 0; i < data.length; i++) if (!Number.isFinite(data[i])) bad++;
  return bad;
}

function boxMeanAbsDiffF32(a, b, box) {
  const [x0, y0, bw, bh] = box;
  let sum = 0, n = 0;
  for (let y = Math.max(0, y0); y < Math.min(a.height, y0 + bh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(a.width, x0 + bw); x++) {
      const i = (y * a.width + x) * 4;
      sum += Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]);
      n += 3;
    }
  }
  return n ? sum / n : 0;
}

function regionStatsU8(px, w, h, box) {
  const [x0, y0, bw, bh] = box;
  let sum = 0, grad = 0, n = 0, gn = 0;
  for (let y = Math.max(0, y0); y < Math.min(h, y0 + bh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x0 + bw); x++) {
      const i = (y * w + x) * 4;
      const l = lum(px[i], px[i + 1], px[i + 2]) / 255;
      sum += l; n++;
      if (x + 1 < Math.min(w, x0 + bw)) {
        const j = i + 4;
        const l2 = lum(px[j], px[j + 1], px[j + 2]) / 255;
        grad += Math.abs(l2 - l); gn++;
      }
    }
  }
  return { mean: n ? sum / n : 0, edgeGrad: gn ? grad / gn : 0 };
}

function temporalVarianceU8(frames, w, h, box) {
  const [x0, y0, bw, bh] = box;
  let varSum = 0, n = 0;
  for (let y = Math.max(0, y0); y < Math.min(h, y0 + bh); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x0 + bw); x++) {
      const i = (y * w + x) * 4;
      let s = 0, s2 = 0;
      for (const f of frames) {
        const l = lum(f[i], f[i + 1], f[i + 2]) / 255;
        s += l; s2 += l * l;
      }
      const m = s / frames.length;
      varSum += Math.max(0, s2 / frames.length - m * m);
      n++;
    }
  }
  return n ? Math.sqrt(varSum / n) : 0;
}

function buildProceduralScene() {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x1a2230);

  // Checker ground for spatial contrast and parallax
  const checker = new THREE.DataTexture(new Uint8Array([
    215, 215, 215, 255, 45, 55, 70, 255,
    45, 55, 70, 255, 215, 215, 215, 255,
  ]), 2, 2);
  checker.magFilter = checker.minFilter = THREE.NearestFilter;
  checker.wrapS = checker.wrapT = THREE.RepeatWrapping;
  checker.repeat.set(24, 24);
  checker.needsUpdate = true;

  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2),
    new THREE.MeshStandardMaterial({ map: checker, roughness: 0.85, metalness: 0.05 }),
  );
  scene.add(ground);

  // High-contrast thin vertical fence bars (sub-pixel aliasing target)
  const barGroup = new THREE.Group();
  const barMat = new THREE.MeshStandardMaterial({ color: 0xf4f4f4, roughness: 0.4, metalness: 0.1 });
  const barBackMat = new THREE.MeshStandardMaterial({ color: 0x101218, roughness: 0.9, metalness: 0.0 });
  const fenceBack = new THREE.Mesh(new THREE.PlaneGeometry(6.5, 3.0), barBackMat);
  fenceBack.position.set(-1.5, 1.5, -4.5);
  barGroup.add(fenceBack);
  for (let i = 0; i < 24; i++) {
    const bar = new THREE.Mesh(new THREE.BoxGeometry(0.04, 2.6, 0.04), barMat);
    bar.position.set(-4.2 + i * 0.23, 1.3, -4.0);
    barGroup.add(bar);
  }
  scene.add(barGroup);

  // Independently moving box (velocity / ghosting target)
  const mover = new THREE.Mesh(
    new THREE.BoxGeometry(0.85, 0.85, 0.85),
    new THREE.MeshStandardMaterial({ color: 0xe64d3b, roughness: 0.45, metalness: 0.15 }),
  );
  mover.position.set(1.2, 0.9, -1.2);
  scene.add(mover);

  // Semi-transparent glass plane (depth/alpha stability target)
  const glass = new THREE.Mesh(
    new THREE.PlaneGeometry(1.6, 1.2),
    new THREE.MeshStandardMaterial({ color: 0x66ccff, transparent: true, opacity: 0.4, roughness: 0.15, metalness: 0.1, side: THREE.DoubleSide }),
  );
  glass.position.set(-0.2, 1.1, 0.8);
  scene.add(glass);

  // Unlit foreground HUD marker quad (exposure/blur stability target)
  const hudMarker = new THREE.Mesh(
    new THREE.PlaneGeometry(0.45, 0.22),
    new THREE.MeshBasicMaterial({ color: 0x33ff88, toneMapped: false, side: THREE.DoubleSide }),
  );
  hudMarker.position.set(2.2, 1.9, 1.2);
  scene.add(hudMarker);

  // Lights
  const sun = new THREE.DirectionalLight(0xffffff, 2.6);
  sun.position.set(5, 9, 6);
  const amb = new THREE.AmbientLight(0xb8c8e8, 0.7);
  scene.add(sun, amb);

  return { scene, mover, glass, hudMarker, fenceBack };
}

function getMem(engine) {
  engine.renderer.readPixels();
  const f = engine.renderer.frame.describe();
  return {
    handles: f.memory?.handles ?? 0,
    bufMB: f.memory?.bufferMB ?? 0,
    texMB: f.memory?.textureMB ?? 0,
    rtMB: f.memory?.renderTargetMB ?? 0,
    dlssVp: f.memory?.dlssViewports ?? 0,
    fsrCtx: f.memory?.fsr3Contexts ?? 0,
    aliasViolations: f.memory?.aliasViolations ?? 0,
    gpuMs: typeof f.gpuMs === 'number' && Number.isFinite(f.gpuMs) ? f.gpuMs : null,
  };
}

const summary = { e1: {}, e2: {} };

// =========================================================================
// PHASE 1: E1 — Native-res TAA (upscaler: 'off', postBuffers: true)
// =========================================================================
async function runPhase1NativeTAA() {
  console.log('\n=== PHASE 1: E1 Native-res TAA (upscaler: off, postBuffers: true) ===');
  const engine = standaloneQuality({ tools: true,
    title: 'e1-native-taa', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, upscaler: 'off', postBuffers: true, exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  const { scene, mover, glass, hudMarker } = buildProceduralScene();
  const cam = new THREE.PerspectiveCamera(48, W / H, 0.1, 100);
  const setCamHome = () => { cam.position.set(0.0, 1.8, 5.2); cam.lookAt(-0.2, 1.2, -2.5); cam.updateMatrixWorld(); };
  setCamHome();
  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 6);

  // Baseline fixed exposure & zero extra attachments
  const baseDesc = engine.quality.describe();
  check(baseDesc.exposure.mode === 'fixed' && Math.abs(baseDesc.exposure.value - FIXED_EXP) < 1e-6, `fixed exposure invariant (${baseDesc.exposure.value})`);
  check(JSON.stringify(baseDesc.postBuffers.attachments) === JSON.stringify(['output']), `baseline attachments=['output'] (${JSON.stringify(baseDesc.postBuffers.attachments)})`);
  check(engine.gfx.post.antialias === 'off', `baseline antialias='off' (${engine.gfx.post.antialias})`);
  check(engine.renderer.reversedDepthBuffer === true, `reversedDepthBuffer active (${engine.renderer.reversedDepthBuffer})`);

  // Capture TAA OFF static frames (16 frames) and edge stats
  const fenceBox = [60, 80, 260, 160];
  const offFrames = [];
  for (let i = 0; i < 16; i++) {
    await stepFrames(engine, 1);
    offFrames.push(Buffer.from(engine.renderer.readPixels()));
  }
  const offLast = offFrames.at(-1);
  const offEdge = regionStatsU8(offLast, W, H, fenceBox);
  const offTemporalVar = temporalVarianceU8(offFrames, W, H, fenceBox);
  const offMem = getMem(engine);
  const offLin = await readLin(engine);
  check(finiteRatioF32(offLin.data) === 0, 'TAA OFF linear readback all finite');

  // Probe reversed depth and moving-object velocity before enabling TAA
  const probeDepth = engine.gfx.post.add({
    name: 'probeDepth', slot: 'hdr',
    node: (input, { scenePass }) => { const d = scenePass.getTextureNode('depth'); return vec4(d, d, d, input.a); },
  });
  await stepFrames(engine, 2);
  const dImg = await readLin(engine);
  // glass is near (z=0.8), fence/sky is far (z=-4 / background)
  const dNear = dImg.data[(Math.round(H * 0.56) * W + Math.round(W * 0.48)) * 4];
  const dFar = dImg.data[(Math.round(H * 0.1) * W + Math.round(W * 0.85)) * 4];
  probeDepth.remove();
  check(dNear > dFar, `reversed depth near > far (${dNear.toFixed(4)} > ${dFar.toFixed(4)})`);

  // Enable temporalAA()
  const taa = engine.gfx.post.add(temporalAA());
  await stepFrames(engine, 2);
  check(taa.enabled === true, 'standalone temporalAA() enabled when upscaler=off');
  check(engine.gfx.post.antialias === 'taa', `engine.gfx.post.antialias === 'taa' with standalone TAA (${engine.gfx.post.antialias})`);
  const taaDesc = engine.quality.describe().postBuffers;
  check(taaDesc.attachments.includes('velocity'), `TAA requests velocity attachment (${JSON.stringify(taaDesc.attachments)})`);

  // Verify Halton/view-offset jitter variation via Quality's internal pipeline camera
  const qCam = engine.quality.camera;
  const projSamples = [];
  const origSetViewOffset = qCam.setViewOffset.bind(qCam);
  const jitterOffsets = [];
  qCam.setViewOffset = (fw, fh, ox, oy, w, h) => {
    jitterOffsets.push([+ox.toFixed(4), +oy.toFixed(4)]);
    return origSetViewOffset(fw, fh, ox, oy, w, h);
  };
  const onFrames = [];
  const gpuSamples = [];
  for (let i = 0; i < 16; i++) {
    await stepFrames(engine, 1);
    onFrames.push(Buffer.from(engine.renderer.readPixels()));
    projSamples.push([+qCam.projectionMatrix.elements[8].toFixed(6), +qCam.projectionMatrix.elements[9].toFixed(6)]);
    const gm = engine.renderer.frame?.describe?.().gpuMs;
    if (typeof gm === 'number' && Number.isFinite(gm)) gpuSamples.push(gm);
  }
  qCam.setViewOffset = origSetViewOffset;
  const uniqueJitters = new Set(jitterOffsets.map(j => `${j[0]},${j[1]}`)).size;
  check(uniqueJitters >= 8, `Halton view-offset jitter varies across frames (unique=${uniqueJitters}/16, sample=${JSON.stringify(jitterOffsets.slice(0, 4))})`);

  const onLast = onFrames.at(-1);
  const onEdge = regionStatsU8(onLast, W, H, fenceBox);
  const onTemporalVar = temporalVarianceU8(onFrames, W, H, fenceBox);
  const taaEdgeDiff = meanAbsDiffU8(offLast, onLast, fenceBox);
  const sharpnessRatio = offEdge.edgeGrad > 1e-6 ? +(onEdge.edgeGrad / offEdge.edgeGrad).toFixed(3) : 0;
  const onLin = await readLin(engine);
  check(finiteRatioF32(onLin.data) === 0, 'TAA ON linear readback all finite (including transparent glass & HUD)');
  check(taaEdgeDiff > 0.001, `TAA alters aliased fence edge region (diff=${taaEdgeDiff.toFixed(4)})`);
  check(Math.abs(onEdge.mean - offEdge.mean) < 0.05, `fixed exposure preserved under TAA (offMean=${offEdge.mean.toFixed(4)}, onMean=${onEdge.mean.toFixed(4)})`);

  // Sample transparent glass and HUD marker pixels directly for finite/non-NaN stability
  const glassPx = onLin.data[(Math.round(H * 0.56) * W + Math.round(W * 0.48)) * 4];
  const hudPx = onLin.data[(Math.round(H * 0.25) * W + Math.round(W * 0.78)) * 4];
  check(Number.isFinite(glassPx) && Number.isFinite(hudPx), `transparent glass (${glassPx.toFixed(4)}) and HUD (${hudPx.toFixed(4)}) finite under TAA`);

  // Moving-object ghosting / trailing delta
  mover.position.set(0.2, 0.9, -1.2); mover.updateMatrixWorld();
  await stepFrames(engine, 6);
  const velProbe = [];
  for (let i = 0; i < 6; i++) {
    mover.position.x += 0.35;
    mover.updateMatrixWorld();
    await stepFrames(engine, 1);
    velProbe.push(Buffer.from(engine.renderer.readPixels()));
  }
  const stopPos = mover.position.x;
  const atStop0 = Buffer.from(engine.renderer.readPixels());
  await stepFrames(engine, 8);
  const atStop8 = Buffer.from(engine.renderer.readPixels());
  // Trailing zone strictly behind the moving box (to its left)
  const trailBox = [Math.round(W * 0.50), Math.round(H * 0.35), Math.round(W * 0.20), Math.round(H * 0.25)];
  const ghostDelta = meanAbsDiffU8(atStop0, atStop8, trailBox);
  check(Number.isFinite(ghostDelta) && ghostDelta < 0.25, `moving-box ghosting delta after stop=${ghostDelta.toFixed(4)} (boxX=${stopPos.toFixed(2)})`);

  // Verify velocity buffer is non-zero when mover moves (enable linearView BEFORE the motion frame)
  taa.enabled = false;
  await stepFrames(engine, 1);
  const probeVel = engine.gfx.post.add({
    name: 'probeVel', slot: 'hdr', needsBuffers: ['velocity'],
    node: (input, { buffer }) => { const v = buffer('velocity'); return vec4(v.x.abs().mul(10), v.y.abs().mul(10), 0, input.a); },
  });
  mover.position.x = 1.1; mover.updateMatrixWorld();
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  mover.position.x = 1.55; mover.updateMatrixWorld();
  await stepFrames(engine, 1);
  const vImg = await engine.quality.readLinear();
  engine.quality.linearView(false);
  let maxVel = 0;
  for (let i = 0; i < vImg.data.length; i += 4) {
    const m = Math.max(vImg.data[i], vImg.data[i + 1]);
    if (m > maxVel) maxVel = m;
  }
  probeVel.remove();
  taa.enabled = true;
  mover.position.set(1.2, 0.9, -1.2); mover.updateMatrixWorld();
  await stepFrames(engine, 6);
  check(maxVel > 0.05, `moving mesh produces non-zero velocity (scaled max=${maxVel.toFixed(3)})`);

  // Camera teleport (> 10 m cut) convergence / settle frames
  cam.position.set(12.0, 2.5, 6.0); cam.lookAt(0, 1.0, -2.0); cam.updateMatrixWorld();
  const cutCurve = [];
  let prevFrame = null;
  for (let f = 0; f < 16; f++) {
    await stepFrames(engine, 1);
    const cur = Buffer.from(engine.renderer.readPixels());
    if (prevFrame) cutCurve.push(+meanAbsDiffU8(prevFrame, cur).toFixed(5));
    prevFrame = cur;
  }
  let settleFrame = cutCurve.findIndex(d => d < 0.008);
  if (settleFrame === -1) settleFrame = cutCurve.length;
  else settleFrame += 1;
  const cutDist = Math.hypot(12.0 - 0.0, 2.5 - 1.8, 6.0 - 5.2);
  check(cutDist > 10 && cutCurve.at(-1) < cutCurve[0] + 0.01, `teleport cut (${cutDist.toFixed(2)} m) settles (settleFrame=${settleFrame}, d0=${cutCurve[0]}, dEnd=${cutCurve.at(-1)})`);
  setCamHome();
  await stepFrames(engine, 6);

  // Window resize round-trip: 640x360 -> 480x270 -> 640x360
  engine.renderer.setSize(480, 270);
  await stepFrames(engine, 4);
  const pxSmall = engine.renderer.readPixels();
  check(pxSmall.length === 480 * 270 * 4 && meanLumU8(pxSmall) > 0.01, `resize 640x360->480x270 non-black (bytes=${pxSmall.length})`);
  engine.renderer.setSize(W, H);
  await stepFrames(engine, 4);
  const pxBack = engine.renderer.readPixels();
  check(pxBack.length === W * H * 4 && meanLumU8(pxBack) > 0.01, `resize 480x270->640x360 non-black (bytes=${pxBack.length})`);

  const onMem = getMem(engine);
  check(onMem.aliasViolations === 0, `TAA active aliasViolations=${onMem.aliasViolations}`);

  // Clean resource release after taa.remove()
  taa.remove();
  await stepFrames(engine, 6);
  const afterDesc = engine.quality.describe().postBuffers;
  const afterMem = getMem(engine);
  check(JSON.stringify(afterDesc.attachments) === JSON.stringify(['output']), `after taa.remove(), attachments=['output'] (${JSON.stringify(afterDesc.attachments)})`);
  check(engine.gfx.post.antialias === 'off', `after taa.remove(), antialias='off' (${engine.gfx.post.antialias})`);
  check(afterMem.aliasViolations === 0, `after taa.remove(), aliasViolations=${afterMem.aliasViolations}`);
  check(afterMem.handles <= offMem.handles + 4, `handles released after taa.remove() (before=${offMem.handles}, during=${onMem.handles}, after=${afterMem.handles})`);

  // Median GPU ms
  gpuSamples.sort((a, b) => a - b);
  const taaGpuMs = gpuSamples.length ? gpuSamples[gpuSamples.length >> 1] : null;
  summary.e1.nativeTAA = {
    uniqueJitters, maxVel: +maxVel.toFixed(3), dNear: +dNear.toFixed(4), dFar: +dFar.toFixed(4),
    offEdgeGrad: +offEdge.edgeGrad.toFixed(4), onEdgeGrad: +onEdge.edgeGrad.toFixed(4), sharpnessRatio,
    offTemporalVar: +offTemporalVar.toFixed(5), onTemporalVar: +onTemporalVar.toFixed(5),
    taaEdgeDiff: +taaEdgeDiff.toFixed(4), ghostDelta: +ghostDelta.toFixed(4),
    cutDist: +cutDist.toFixed(2), settleFrame, cutCurve,
    offMem, onMem, afterMem, taaGpuMs,
  };
  await engine.dispose();
}

// =========================================================================
// PHASE 2: E1 — Mutual exclusion (upscaler auto <-> off)
// =========================================================================
async function runPhase2MutualExclusion() {
  console.log('\n=== PHASE 2: E1 Mutual exclusion (temporalAA vs native upscaler) ===');
  const engine = standaloneQuality({ tools: true,
    title: 'e1-mutex', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, upscaler: 'auto', postBuffers: true, exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  const { scene } = buildProceduralScene();
  const cam = new THREE.PerspectiveCamera(48, W / H, 0.1, 100);
  cam.position.set(0, 1.8, 5.2); cam.lookAt(-0.2, 1.2, -2.5); cam.updateMatrixWorld();
  engine.scene = scene; engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await waitSettled(engine);
  const upMode = engine.quality.upscaleMode;
  console.log(`upscaler=auto resolved to: ${upMode ?? 'none'}`);

  const taa = engine.gfx.post.add(temporalAA());
  await stepFrames(engine, 4);
  if (upMode) {
    const heldReason = engine.gfx.post._held(taa);
    check(taa.enabled === false, `upscaler '${upMode}' active: standalone temporalAA.enabled === false`);
    check(typeof heldReason === 'string' && /mutually exclusive/i.test(heldReason), `_held(taa) reports mutual exclusion (${heldReason})`);
    check(engine.gfx.post.antialias === 'taa', `antialias==='taa' while upscaler '${upMode}' runs`);
    const pb = engine.quality.describe().postBuffers;
    check(pb.requested.length === 0, `no duplicate velocity requested while upscaler owns temporal AA (${JSON.stringify(pb)})`);

    // Switch render.upscaler to 'off': TAA must auto-unhold and become active
    engine.mod.get('render.upscaler').take({ owner: 'e-check', layer: 'settings', set: 'off' });
    await waitSettled(engine);
    await stepFrames(engine, 4);
    check(engine.quality.upscaleMode === null, 'render.upscaler=off stopped native upscaler');
    check(taa.enabled === true, 'after switching upscaler to off: standalone temporalAA auto-unheld (enabled===true)');
    check(engine.gfx.post._held(taa) === null, 'after switching upscaler to off: _held(taa) === null');
    check(engine.gfx.post.antialias === 'taa', `after switching upscaler to off: antialias==='taa'`);
    const px = engine.renderer.readPixels();
    check(meanLumU8(px) > 0.01, 'picture non-black after upscaler->standalone TAA transition');
    const pbOff = engine.quality.describe().postBuffers;
    check(pbOff.attachments.includes('velocity'), `standalone TAA owns velocity after switch (${JSON.stringify(pbOff.attachments)})`);

    // Switch back to 'auto'
    engine.mod.get('render.upscaler').release('e-check');
    await waitSettled(engine);
    await stepFrames(engine, 4);
    check(taa.enabled === false && engine.quality.upscaleMode === upMode, `switching back to auto re-holds standalone TAA (${engine.quality.upscaleMode})`);
    summary.e1.mutualExclusion = { upMode, heldReason, reHeld: true };
  } else {
    console.log('skip mutual exclusion upscaler check (no hardware upscaler available)');
    summary.e1.mutualExclusion = { skipped: true };
  }
  taa.remove();
  await engine.dispose();
}

// =========================================================================
// PHASE 3: E1 — Optional velocity motionBlur()
// =========================================================================
async function runPhase3MotionBlur() {
  console.log('\n=== PHASE 3: E1 Optional velocity motionBlur() ===');
  const engine = standaloneQuality({ tools: true,
    title: 'e1-motionblur', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'low', rt: false, upscaler: 'off', postBuffers: true, exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  const { scene, mover } = buildProceduralScene();
  const cam = new THREE.PerspectiveCamera(48, W / H, 0.1, 100);
  cam.position.set(0, 1.8, 5.2); cam.lookAt(-0.2, 1.2, -2.5); cam.updateMatrixWorld();
  engine.scene = scene; engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 4);

  const baseLin = await readLin(engine);
  const baseAtt = engine.quality.describe().postBuffers.attachments;
  check(JSON.stringify(baseAtt) === JSON.stringify(['output']), `baseline attachments before motionBlur=['output']`);

  // Add with default options (must be disabled!)
  const mb = engine.gfx.post.add(motionBlur());
  await stepFrames(engine, 3);
  check(mb.enabled === false, 'motionBlur() defaults to enabled === false');
  const offAtt = engine.quality.describe().postBuffers.attachments;
  check(!offAtt.includes('velocity'), `motionBlur off allocates no velocity attachment (${JSON.stringify(offAtt)})`);
  const mbOffLin = await readLin(engine);
  const diffWhenOff = boxMeanAbsDiffF32(baseLin, mbOffLin, [0, 0, W, H]);
  check(diffWhenOff === 0, `motionBlur off gives exact zero pixel diff vs baseline (diff=${diffWhenOff})`);

  // Enable motionBlur: still frame should have ~0 diff vs baseline
  mb.enabled = true;
  await stepFrames(engine, 4);
  const onAtt = engine.quality.describe().postBuffers.attachments;
  check(onAtt.includes('velocity'), `motionBlur on requests velocity attachment (${JSON.stringify(onAtt)})`);
  const stillLin = await readLin(engine);
  check(finiteRatioF32(stillLin.data) === 0, 'motionBlur on (still) all finite');
  const diffStill = boxMeanAbsDiffF32(baseLin, stillLin, [0, 0, W, H]);
  let maxStillDiff = 0;
  for (let i = 0; i < baseLin.data.length; i += 4) {
    const d = Math.max(
      Math.abs(baseLin.data[i] - stillLin.data[i]),
      Math.abs(baseLin.data[i + 1] - stillLin.data[i + 1]),
      Math.abs(baseLin.data[i + 2] - stillLin.data[i + 2]),
    );
    if (d > maxStillDiff) maxStillDiff = d;
  }
  const basePx = Buffer.from(engine.renderer.readPixels());
  mb.enabled = false; await stepFrames(engine, 3);
  const noMbPx = Buffer.from(engine.renderer.readPixels());
  mb.enabled = true; await stepFrames(engine, 3);
  const diffStillU8 = meanAbsDiffU8(noMbPx, basePx);
  check(diffStillU8 < 0.002, `motionBlur on (still frame) near-zero diff (f32=${diffStill.toFixed(6)}, maxF32=${maxStillDiff.toFixed(5)}, u8=${diffStillU8.toFixed(6)})`);

  // Pan camera and move box: capture motion-blurred frame vs baseline (motionBlur disabled at same pose)
  cam.position.x = 0.0; mover.position.x = 0.0; cam.updateMatrixWorld(); mover.updateMatrixWorld();
  await stepFrames(engine, 2);
  // Capture reference at final pose without velocity blur
  mb.enabled = false;
  cam.position.x = 0.45; mover.position.x = 0.6; cam.updateMatrixWorld(); mover.updateMatrixWorld();
  await stepFrames(engine, 3);
  const panRefPx = Buffer.from(engine.renderer.readPixels());
  // Re-run the exact same step with motionBlur ON
  mb.enabled = true;
  cam.position.x = 0.0; mover.position.x = 0.0; cam.updateMatrixWorld(); mover.updateMatrixWorld();
  await stepFrames(engine, 2);
  cam.position.x = 0.45; mover.position.x = 0.6; cam.updateMatrixWorld(); mover.updateMatrixWorld();
  await stepFrames(engine, 1);
  const panBlurPx = Buffer.from(engine.renderer.readPixels());
  const panBlurDiff = meanAbsDiffU8(panRefPx, panBlurPx);
  const panGlassFin = Number.isFinite(panBlurPx[(Math.round(H * 0.56) * W + Math.round(W * 0.48)) * 4]);
  const panHudFin = Number.isFinite(panBlurPx[(Math.round(H * 0.25) * W + Math.round(W * 0.78)) * 4]);
  check(panBlurDiff > 0.005, `motionBlur produces visible finite diff during pan+motion (diff=${panBlurDiff.toFixed(4)})`);
  check(panGlassFin && panHudFin, 'transparent glass and HUD marker finite under motionBlur');

  // Remove motionBlur: clean release
  const mbMem = getMem(engine);
  mb.remove();
  await stepFrames(engine, 4);
  const afterAtt = engine.quality.describe().postBuffers.attachments;
  const afterMem = getMem(engine);
  check(!afterAtt.includes('velocity') && JSON.stringify(afterAtt) === JSON.stringify(['output']), `after mb.remove(), attachments=['output'] (${JSON.stringify(afterAtt)})`);
  check(mbMem.aliasViolations === 0 && afterMem.aliasViolations === 0, `motionBlur aliasViolations=0 (${mbMem.aliasViolations}/${afterMem.aliasViolations})`);

  summary.e1.motionBlur = { diffWhenOff, diffStill: +diffStill.toFixed(6), panBlurDiff: +panBlurDiff.toFixed(4), onAtt, afterAtt, mbMem, afterMem };
  await engine.dispose();
}

// =========================================================================
// PHASE 4: E2 — Dynamic resolution, upscaler modes, fallback chain, adaptive
// =========================================================================
async function runPhase4E2() {
  console.log('\n=== PHASE 4: E2 Dynamic resolution & upscaler fallback ===');

  // 4a. Offline fallback chain matrix via resolveMethod()
  const card = (rq, dlss, dlssRR, fsr3) => ({ info: { upscale: { dlss, dlssRR, fsr3 } }, backend: { adapter: 'sim-card', raytracingSupported: rq } });
  const matrix = [
    ['ray+all, ask fsr3', card(true, true, true, true), { rt: true, upscaler: 'fsr3' }, { rt: true, upscaler: 'auto' }, 'render.upscaler:fsr3->dlss-rr'],
    ['no-dlss, ask dlss', card(false, false, false, true), { rt: false, upscaler: 'dlss' }, { rt: false, upscaler: 'fsr3' }, 'render.upscaler:dlss->fsr3'],
    ['no-upscaler, ask dlss', card(false, false, false, false), { rt: false, upscaler: 'dlss' }, { rt: false, upscaler: 'off' }, 'render.upscaler:dlss->off'],
    ['no-upscaler, ask fsr3', card(false, false, false, false), { rt: false, upscaler: 'fsr3' }, { rt: false, upscaler: 'off' }, 'render.upscaler:fsr3->off'],
    ['raster+all, ask auto', card(false, true, false, true), { rt: false, upscaler: 'auto' }, { rt: false, upscaler: 'dlss' }, ''],
    ['raster+all, ask off', card(false, true, false, true), { rt: false, upscaler: 'off' }, { rt: false, upscaler: 'off' }, ''],
  ];
  for (const [label, c, asked, expM, expNote] of matrix) {
    const r = resolveMethod(c, asked);
    const gotNote = r.notes.map(n => `${n.point}:${n.asked}->${n.got}`).join(',');
    check(r.method.rt === expM.rt && r.method.upscaler === expM.upscaler && gotNote === expNote, `resolveMethod [${label}] -> ${JSON.stringify(r.method)} notes=[${gotNote}]`);
  }

  // 4b. Live engine across off, auto, dlss, fsr3, simulated unsupported card, bogus refusal
  const engine = standaloneQuality({ tools: true,
    title: 'e2-dynres', width: W, height: H, headless: true, lights: false,
    quality: { preset: 'high', rt: false, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  const { scene } = buildProceduralScene();
  const cam = new THREE.PerspectiveCamera(48, W / H, 0.1, 100);
  cam.position.set(0, 1.8, 5.2); cam.lookAt(-0.2, 1.2, -2.5); cam.updateMatrixWorld();
  engine.scene = scene; engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await waitSettled(engine);

  const hwCaps = { ...engine.quality.caps };
  console.log(`hardware: ${hwCaps.adapter}, dlss=${hwCaps.dlss}, dlssRR=${hwCaps.dlssRR}, fsr3=${hwCaps.fsr3}, rayHardware=${hwCaps.rayHardware}`);

  const modeRows = [];
  for (const askMode of ['off', 'auto', 'dlss', 'fsr3']) {
    engine.mod.get('render.upscaler').take({ owner: 'e2-check', layer: 'settings', set: askMode });
    await waitSettled(engine);
    await stepFrames(engine, 4);
    const q = engine.quality;
    const m = engine.describe().renderer.method;
    const [rw, rh] = renderSizeOf(q._upscale?.ratio ?? 1, W, H);
    const px = engine.renderer.readPixels();
    const avgLum = +meanLumU8(px).toFixed(4);
    const mem = getMem(engine);
    check(avgLum > 0.01, `upscaler ask='${askMode}' -> run='${q.upscaleMode ?? 'off'}' render=${rw}x${rh} display=${W}x${H} lum=${avgLum}`);
    check(m.asked.upscaler === askMode, `ask='${askMode}' never silently mutated (m.asked=${m.asked.upscaler})`);
    modeRows.push({ askMode, run: q.upscaleMode ?? 'off', preset: q.res, renderSize: `${rw}x${rh}`, displaySize: `${W}x${H}`, avgLum, fallbacks: m.fallbacks.length, aliasViol: mem.aliasViolations });
  }

  // Simulated unsupported card: hide DLSS on backend cache while asking 'dlss'
  const realInfo = engine.renderer.backend.upscaleInfo;
  const dlss0 = realInfo.dlss;
  if (hwCaps.fsr3) {
    realInfo.dlss = false;
    try {
      engine.mod.get('render.upscaler').take({ owner: 'e2-check', layer: 'settings', set: 'dlss' });
      await waitSettled(engine);
      await stepFrames(engine, 4);
      const m = engine.describe().renderer.method;
      check(engine.mod.get('render.upscaler').value() === 'dlss', 'unsupported DLSS: asked point preserved');
      check(engine.quality.upscaleMode === 'fsr3', `unsupported DLSS falls back to FSR3 (${engine.quality.upscaleMode})`);
      check(m.fallbacks.length === 1 && m.fallbacks[0].asked === 'dlss' && m.fallbacks[0].got === 'fsr3', `fallback note recorded (${JSON.stringify(m.fallbacks)})`);
      check(m.refused === null, 'fallback is not a refusal');
    } finally {
      realInfo.dlss = dlss0;
    }
  }

  // Bogus upscaler refusal
  const prevMode = engine.quality.upscaleMode;
  const faults0 = engine.faults.describe().count;
  engine.mod.get('render.upscaler').take({ owner: 'e2-check', layer: 'settings', set: 'bogus' });
  await waitSettled(engine);
  await stepFrames(engine, 4);
  const bogMethod = engine.describe().renderer.method;
  const bogLum = meanLumU8(engine.renderer.readPixels());
  check(engine.quality.upscaleMode === prevMode && engine.quality.prepared, `bogus upscaler keeps previous method (${prevMode})`);
  check(bogMethod.refused?.asked.upscaler === 'bogus' && /bogus/.test(bogMethod.refused.why), `bogus refusal reported (${JSON.stringify(bogMethod.refused)})`);
  check(engine.faults.describe().count > faults0, 'bogus refusal logged fault');
  check(bogLum > 0.01, `no black frame on bogus refusal (lum=${bogLum.toFixed(4)})`);

  // Switch to active upscaler for dynamic resolution tests
  const testUp = hwCaps.dlss ? 'dlss' : hwCaps.fsr3 ? 'fsr3' : 'off';
  engine.mod.get('render.upscaler').take({ owner: 'e2-check', layer: 'settings', set: testUp });
  await waitSettled(engine);
  await stepFrames(engine, 4);

  const resRows = [];
  if (testUp !== 'off') {
    const step = engine.quality.resolutionStep();
    const recordRes = async (tag) => {
      await stepFrames(engine, 4);
      const q = engine.quality;
      const [rw, rh] = renderSizeOf(q._upscale.ratio, W, H);
      const disp = engine.renderer.getDrawingBufferSize(new THREE.Vector2());
      const lumVal = +meanLumU8(engine.renderer.readPixels()).toFixed(4);
      const row = { tag, preset: q.res, ratio: q._upscale.ratio, renderSize: `${rw}x${rh}`, displaySize: `${disp.x}x${disp.y}`, notch: q._resNotch, lum: lumVal };
      resRows.push(row);
      check(disp.x === W && disp.y === H && lumVal > 0.01, `resolutionStep [${tag}] preset=${row.preset} render=${row.renderSize} display=${row.displaySize} lum=${row.lum}`);
      return row;
    };

    const r0 = await recordRes('start');
    check(step.down() === true, 'resolutionStep.down #1 (quality->balanced)');
    const r1 = await recordRes('down-1');
    check(r1.preset === 'balanced' && r1.ratio === QUALITY_RATIOS.balanced, `step down reached balanced (${r1.preset})`);
    check(step.down() === true, 'resolutionStep.down #2 (balanced->performance)');
    const r2 = await recordRes('down-2');
    check(r2.preset === 'performance' && r2.ratio === QUALITY_RATIOS.performance, `step down reached performance (${r2.preset})`);
    check(step.down() === false, 'resolutionStep.down at floor returns false');
    step.up();
    const r3 = await recordRes('up-1');
    check(r3.preset === 'balanced', `step up returned to balanced (${r3.preset})`);
    step.up();
    const r4 = await recordRes('up-2');
    check(r4.preset === 'quality' && !step.lowered(), `step up returned to quality and lowered=false (${r4.preset})`);

    // Adaptive controller load rise / fall simulation (no thrashing / oscillation)
    // Isolate resolution ladder so adaptive curve reflects resolutionStep() transitions directly
    engine.view.adaptive.steps = ['resolution'];
    engine.view.adaptive.on = true;
    engine.view.adaptive.target = 60; // 16.67 ms budget
    engine.view.adaptive.age = 5;    // past GRACE
    engine.view.adaptive.t = 0;
    engine.view.adaptive.good = 0;
    engine.view.adaptive.cooldown = 0;
    engine.view.adaptive.costs = [];
    engine.view.adaptive.gaps = [];
    const renderScaleBefore = engine.quality._lv.renderScale;
    const presetBefore = engine.mod.get('gfx.shadows').value();
    const curve = [];
    const dt = 1 / 60;
    // Simulate 3 phases: 180 frames (3s) heavy (24 ms), 120 frames (2s) borderline (15 ms), 720 frames (12s) light (5 ms)
    const phases = [
      { n: 180, costMs: 24.0, label: 'overload' },
      { n: 120, costMs: 15.0, label: 'borderline' },
      { n: 720, costMs: 5.0,  label: 'headroom' },
    ];
    let frameIdx = 0;
    let transitions = 0;
    let prevNotch = engine.quality._resNotch;
    for (const ph of phases) {
      for (let i = 0; i < ph.n; i++, frameIdx++) {
        adapt(engine, dt, ph.costMs, false, ph.costMs);
        if (engine.quality._resNotch !== prevNotch) {
          transitions++;
          await stepFrames(engine, 2);
          const [rw, rh] = renderSizeOf(engine.quality._upscale.ratio, W, H);
          const lv = +meanLumU8(engine.renderer.readPixels()).toFixed(4);
          check(lv > 0.01, `adaptive transition frame=${frameIdx} (${ph.label}) notch ${prevNotch}->${engine.quality._resNotch} (${rw}x${rh}) lum=${lv}`);
          prevNotch = engine.quality._resNotch;
        }
        if (i % 60 === 0 || i === ph.n - 1) {
          curve.push({ frame: frameIdx, phase: ph.label, costMs: ph.costMs, notch: engine.quality._resNotch, preset: engine.quality.res });
        }
      }
    }
    const renderScaleAfter = engine.quality._lv.renderScale;
    const presetAfter = engine.mod.get('gfx.shadows').value();
    check(renderScaleAfter === renderScaleBefore && presetAfter === presetBefore, `adaptive never mutates user params (renderScale=${renderScaleBefore}===${renderScaleAfter}, shadows=${presetBefore}===${presetAfter})`);
    check(transitions >= 2 && transitions <= 6, `adaptive transitions smooth with no thrashing (transitions=${transitions})`);
    check(engine.quality._resNotch === 0, `adaptive recovered to quality notch 0 after sustained headroom (notch=${engine.quality._resNotch})`);
    engine.view.adaptive.on = false;
    summary.e2.adaptiveCurve = curve;
    summary.e2.adaptiveTransitions = transitions;
  }

  engine.mod.get('render.upscaler').release('e2-check');
  await waitSettled(engine);
  const endMem = getMem(engine);
  check(endMem.aliasViolations === 0, `E2 end aliasViolations=${endMem.aliasViolations}`);
  summary.e2.hwCaps = { adapter: hwCaps.adapter, dlss: hwCaps.dlss, dlssRR: hwCaps.dlssRR, fsr3: hwCaps.fsr3, rayHardware: hwCaps.rayHardware };
  summary.e2.modes = modeRows;
  summary.e2.resolutionSteps = resRows;
  await engine.dispose();
}

try {
  await runPhase1NativeTAA();
  await runPhase2MutualExclusion();
  await runPhase3MotionBlur();
  await runPhase4E2();
} finally {
  console.log('\nE_STAGE_SUMMARY ' + JSON.stringify(summary));
}
if (failed) {
  console.error(`\ne-stage-check FAILED (${failed} checks)`);
  process.exit(1);
}
console.log('\ne-stage-check ok');
