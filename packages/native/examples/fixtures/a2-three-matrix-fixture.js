// Shared pure-JS fixture for Three.js behavior matrix (A2, locked to three@0.188.0).
// Runs unchanged inside both real WebGPU Chromium (WebGPURenderer) and Node (NativeRenderer).
// No Node APIs, no DOM APIs.

const W = 128;
const H = 128;

function sampleRegion(px, w, h, u0, v0, u1, v1) {
  const x0 = Math.max(0, Math.min(w - 1, Math.floor(u0 * w)));
  const y0 = Math.max(0, Math.min(h - 1, Math.floor(v0 * h)));
  const x1 = Math.max(x0 + 1, Math.min(w, Math.ceil(u1 * w)));
  const y1 = Math.max(y0 + 1, Math.min(h, Math.ceil(v1 * h)));
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  let n = 0;
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      r += px[i];
      g += px[i + 1];
      b += px[i + 2];
      a += px[i + 3];
      n++;
    }
  }
  return n ? [r / n, g / n, b / n, a / n] : [0, 0, 0, 0];
}

function luma(rgba) {
  return 0.2126 * rgba[0] + 0.7152 * rgba[1] + 0.0722 * rgba[2];
}

function roundRgba(rgba) {
  return rgba.map((v) => Math.round(v * 100) / 100);
}

function approx(a, b, eps = 1e-4) {
  return Math.abs(a - b) <= eps;
}

function makeAssert(rowResults) {
  return (name, ok, detail = '') => {
    rowResults.checks.push({ name, ok: Boolean(ok), detail: String(detail) });
    if (!ok) rowResults.ok = false;
  };
}

function disposeScene(scene) {
  const geos = new Set();
  const mats = new Set();
  scene.traverse((obj) => {
    if (obj.geometry) geos.add(obj.geometry);
    if (obj.material) {
      if (Array.isArray(obj.material)) obj.material.forEach((m) => mats.add(m));
      else mats.add(obj.material);
    }
  });
  geos.forEach((g) => g.dispose?.());
  mats.forEach((m) => m.dispose?.());
}

export async function runA2Fixture(THREE, TSL, renderer, opts = {}) {
  const injectFault = opts.injectFault || null;
  const warnings = [];
  const captureWarn = (...args) => warnings.push(args.map(String).join(' '));

  const makeRT = (w = W, h = H, rtOpts = {}) => new THREE.RenderTarget(w, h, {
    type: THREE.UnsignedByteType,
    ...rtOpts,
  });

  const renderAndRead = async (scene, camera, rt) => {
    renderer.beginFrame?.();
    renderer.setRenderTarget(rt);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    return renderer.readRenderTargetPixelsAsync(rt, 0, 0, rt.width, rt.height);
  };

  const results = {
    threeRevision: THREE.REVISION,
    injectFault,
    rows: {},
  };

  const prevShadowEnabled = renderer.shadowMap.enabled;
  const prevClearAlpha = renderer.getClearAlpha ? renderer.getClearAlpha() : 1;

  // ---------------------------------------------------------------------------
  // Row 1: Scene & Camera
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'sceneCamera', ok: true, checks: [], pixels: {}, data: {} };
    const assert = makeAssert(row);
    const rt = makeRT();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x101820);

    const parent = new THREE.Group();
    parent.position.set(1, 0, 0);
    const child = new THREE.Mesh(
      new THREE.BoxGeometry(1, 1, 1),
      new THREE.MeshBasicMaterial({ color: 0xff0000 }),
    );
    child.position.set(1, 0, 0);
    parent.add(child);
    scene.add(parent);
    scene.updateMatrixWorld(true);

    const wp = new THREE.Vector3();
    child.getWorldPosition(wp);
    assert('object-identity', scene.children.includes(parent) && parent.children[0] === child,
      `parentInScene=${scene.children.includes(parent)} childMatch=${parent.children[0] === child}`);
    assert('parent-child-matrixWorld', approx(wp.x, 2) && approx(child.matrixWorld.elements[12], 2),
      `worldPos=(${wp.x.toFixed(3)},${wp.y.toFixed(3)},${wp.z.toFixed(3)}) m12=${child.matrixWorld.elements[12].toFixed(3)}`);

    scene.remove(parent);
    assert('scene-remove', !scene.children.includes(parent), `childrenAfterRemove=${scene.children.length}`);
    scene.add(parent);
    assert('scene-readd', scene.children.includes(parent), `childrenAfterReadd=${scene.children.length}`);

    // Layers + occlusion + camera swap
    const layerScene = new THREE.Scene();
    layerScene.background = new THREE.Color(0x000000);
    const greenLayer1 = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshBasicMaterial({ color: 0x00ff00 }),
    );
    greenLayer1.layers.set(1);
    layerScene.add(greenLayer1);

    const persp = new THREE.PerspectiveCamera(50, 1, 0.5, 20);
    persp.position.set(0, 0, 5);
    persp.lookAt(0, 0, 0);
    persp.updateMatrixWorld(true);

    const pxLayerOff = await renderAndRead(layerScene, persp, rt);
    const cLayerOff = sampleRegion(pxLayerOff, W, H, 0.4, 0.4, 0.6, 0.6);
    persp.layers.enable(1);
    const pxLayerOn = await renderAndRead(layerScene, persp, rt);
    const cLayerOn = sampleRegion(pxLayerOn, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.layerOff = roundRgba(cLayerOff);
    row.pixels.layerOn = roundRgba(cLayerOn);
    assert('layers-visibility', cLayerOff[1] < 10 && cLayerOn[1] > 180,
      `offG=${cLayerOff[1].toFixed(1)} onG=${cLayerOn[1].toFixed(1)}`);

    const raycaster = new THREE.Raycaster();
    // Asymmetric offset avoids the x=y diagonal shared by both triangles of a box face.
    raycaster.setFromCamera(new THREE.Vector2(0.07, 0.02), persp);
    const missLayer0 = raycaster.intersectObjects(layerScene.children, true);
    raycaster.layers.enable(1);
    const hitLayer1 = raycaster.intersectObjects(layerScene.children, true);
    assert('layers-raycaster', missLayer0.length === 0 && hitLayer1.length === 1 && hitLayer1[0].object === greenLayer1,
      `miss=${missLayer0.length} hits=${hitLayer1.length}`);

    // Occlusion, near clipping, and perspective vs orthographic swap
    const occScene = new THREE.Scene();
    occScene.background = new THREE.Color(0x000000);
    const redFront = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 1),
      new THREE.MeshBasicMaterial({ color: 0xff0000 }),
    );
    redFront.position.set(0, 0, -2);
    const blueBack = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 1),
      new THREE.MeshBasicMaterial({ color: 0x0000ff }),
    );
    blueBack.position.set(0, 0, -5);
    occScene.add(redFront, blueBack);
    occScene.updateMatrixWorld(true);

    const camP = new THREE.PerspectiveCamera(50, 1, 0.5, 20);
    camP.position.set(0, 0, 4);
    camP.lookAt(0, 0, -2);
    camP.updateMatrixWorld(true);

    const pxPersp = await renderAndRead(occScene, camP, rt);
    const cPersp = sampleRegion(pxPersp, W, H, 0.4, 0.4, 0.6, 0.6);

    raycaster.layers.set(0);
    raycaster.setFromCamera(new THREE.Vector2(0.07, 0.02), camP);
    const occHits = raycaster.intersectObjects(occScene.children, true);
    assert('raycaster-picking-order',
      occHits.length === 2 && occHits[0].object === redFront && occHits[1].object === blueBack && occHits[0].distance < occHits[1].distance,
      `hits=${occHits.length} first=${occHits[0]?.object === redFront} d0=${occHits[0]?.distance?.toFixed(2)} d1=${occHits[1]?.distance?.toFixed(2)}`);

    // Clip front occluder (front face at z=-1.5 is 5.5 from camera, back face at z=-2.5 is 6.5)
    camP.near = 7.0;
    camP.updateProjectionMatrix();
    const pxClipped = await renderAndRead(occScene, camP, rt);
    const cClipped = sampleRegion(pxClipped, W, H, 0.4, 0.4, 0.6, 0.6);

    // Swap to OrthographicCamera
    const camO = new THREE.OrthographicCamera(-2.5, 2.5, 2.5, -2.5, 0.5, 20);
    camO.position.set(0, 0, 4);
    camO.lookAt(0, 0, -2);
    camO.updateMatrixWorld(true);
    const pxOrtho = await renderAndRead(occScene, camO, rt);
    const cOrtho = sampleRegion(pxOrtho, W, H, 0.4, 0.4, 0.6, 0.6);

    row.pixels.perspOcclusion = roundRgba(cPersp);
    row.pixels.perspClipped = roundRgba(cClipped);
    row.pixels.orthoOcclusion = roundRgba(cOrtho);

    assert('occlusion-persp', cPersp[0] > 180 && cPersp[2] < 20, `rgb=${roundRgba(cPersp).slice(0, 3)}`);
    assert('near-clip-reveals-back', cClipped[2] > 180 && cClipped[0] < 20, `rgb=${roundRgba(cClipped).slice(0, 3)}`);
    assert('camera-swap-ortho', cOrtho[0] > 180 && cOrtho[2] < 20, `rgb=${roundRgba(cOrtho).slice(0, 3)}`);

    // Compare coverage ratio: ortho sees exact 2/5 = 0.40 width, persp sees closer box larger
    let redCountP = 0;
    let redCountO = 0;
    for (let i = 0; i < pxPersp.length; i += 4) {
      if (pxPersp[i] > 150 && pxPersp[i + 2] < 50) redCountP++;
      if (pxOrtho[i] > 150 && pxOrtho[i + 2] < 50) redCountO++;
    }
    row.data.redCoveragePersp = redCountP;
    row.data.redCoverageOrtho = redCountO;
    assert('persp-vs-ortho-projection', redCountP > 0 && redCountO > 0 && redCountP !== redCountO,
      `redPxPersp=${redCountP} redPxOrtho=${redCountO}`);

    disposeScene(scene);
    disposeScene(layerScene);
    disposeScene(occScene);
    rt.dispose();
    results.rows.sceneCamera = row;
  }

  // ---------------------------------------------------------------------------
  // Row 2: Standard Material & Lights
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'materialLights', ok: true, checks: [], pixels: {}, data: {} };
    const assert = makeAssert(row);
    const rt = makeRT();
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);

    const sun = new THREE.DirectionalLight(0xffffff, 1.0);
    sun.position.set(0, 0, 5);
    scene.add(sun);

    const sharedMat = new THREE.MeshStandardMaterial({
      color: 0xff0000,
      roughness: 0.9,
      metalness: 0.0,
    });
    const meshA = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 0.5), sharedMat);
    meshA.position.set(-1.1, 0, 0);
    const meshB = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 0.5), sharedMat);
    meshB.position.set(1.1, 0, 0);
    scene.add(meshA, meshB);

    const cam = new THREE.OrthographicCamera(-2.4, 2.4, 2.4, -2.4, 0.1, 20);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    // Baseline red (linear RT PBR Lambertian: 1.0 / PI * 255 ~= 81 at intensity 1.0)
    const pxRed = await renderAndRead(scene, cam, rt);
    const leftRed = sampleRegion(pxRed, W, H, 0.18, 0.4, 0.36, 0.6);
    const rightRed = sampleRegion(pxRed, W, H, 0.64, 0.4, 0.82, 0.6);
    row.pixels.baseRedLeft = roundRgba(leftRed);
    row.pixels.baseRedRight = roundRgba(rightRed);
    assert('baseline-shared-red', leftRed[0] > 60 && leftRed[1] < 20 && Math.abs(leftRed[0] - rightRed[0]) < 12,
      `L=${roundRgba(leftRed).slice(0, 3)} R=${roundRgba(rightRed).slice(0, 3)}`);

    // Runtime color mutation (fault-injection target)
    sharedMat.color.setHex(0x00ff00);
    const readbackHex = sharedMat.color.getHex();
    let pxGreen;
    if (injectFault === 'ignore-material-update') {
      // Simulate a backend/cache bug that ignores a live material color mutation
      // while leaving the JS object property updated.
      const savedHex = sharedMat.color.getHex();
      const staleMat = new THREE.MeshStandardMaterial({ color: 0xff0000, roughness: 0.9, metalness: 0.0 });
      meshA.material = staleMat;
      meshB.material = staleMat;
      pxGreen = await renderAndRead(scene, cam, rt);
      meshA.material = sharedMat;
      meshB.material = sharedMat;
      staleMat.dispose();
      sharedMat.color.setHex(savedHex);
    } else {
      pxGreen = await renderAndRead(scene, cam, rt);
    }
    const leftGreen = sampleRegion(pxGreen, W, H, 0.18, 0.4, 0.36, 0.6);
    const rightGreen = sampleRegion(pxGreen, W, H, 0.64, 0.4, 0.82, 0.6);
    row.pixels.mutatedGreenLeft = roundRgba(leftGreen);
    row.pixels.mutatedGreenRight = roundRgba(rightGreen);
    assert('material-color-update',
      readbackHex === 0x00ff00 && leftGreen[1] > 60 && leftGreen[1] - leftRed[1] > 50 && leftGreen[0] < 20,
      `ignored material color update? readback=0x${readbackHex.toString(16).padStart(6, '0')} L_before=${roundRgba(leftRed).slice(0, 3)} L_after=${roundRgba(leftGreen).slice(0, 3)}`);
    assert('shared-material-propagation',
      Math.abs(leftGreen[1] - rightGreen[1]) < 12 && rightGreen[1] > 60,
      `L=${roundRgba(leftGreen).slice(0, 3)} R=${roundRgba(rightGreen).slice(0, 3)}`);

    // Roughness & metalness mutation
    sharedMat.color.setHex(0xffffff);
    sharedMat.roughness = 0.9;
    sharedMat.metalness = 0.0;
    sun.position.set(2, 2, 4);
    const pxDielectric = await renderAndRead(scene, cam, rt);
    const cDielectric = sampleRegion(pxDielectric, W, H, 0.18, 0.4, 0.36, 0.6);

    sharedMat.roughness = 0.15;
    sharedMat.metalness = 0.95;
    const pxMetal = await renderAndRead(scene, cam, rt);
    const cMetal = sampleRegion(pxMetal, W, H, 0.18, 0.4, 0.36, 0.6);
    row.pixels.dielectricRough = roundRgba(cDielectric);
    row.pixels.metalSmooth = roundRgba(cMetal);
    assert('roughness-metalness-mutation',
      approx(sharedMat.roughness, 0.15) && approx(sharedMat.metalness, 0.95) && Math.abs(luma(cDielectric) - luma(cMetal)) > 30,
      `dielectricLum=${luma(cDielectric).toFixed(1)} metalLum=${luma(cMetal).toFixed(1)}`);

    // Light intensity linear response (unsaturated range)
    sharedMat.roughness = 1.0;
    sharedMat.metalness = 0.0;
    sharedMat.color.setRGB(0.6, 0.6, 0.6);
    sun.position.set(0, 0, 5);
    const lums = [];
    for (const intensity of [0.25, 0.5, 1.0]) {
      sun.intensity = intensity;
      // Note: WebGPURenderer only auto-advances nodeFrame in setAnimationLoop when rendering to screen.
      // Passing opts.advanceFrame lets the harness step a real frame boundary on WebGPU Chromium, matching NativeRenderer.beginFrame().
      if (opts.advanceFrame) await opts.advanceFrame();
      const px = await renderAndRead(scene, cam, rt);
      const c = sampleRegion(px, W, H, 0.18, 0.4, 0.36, 0.6);
      lums.push({ intensity, rgba: roundRgba(c), lum: luma(c) });
    }
    row.data.intensityCurve = lums;
    assert('light-intensity-readback', approx(sun.intensity, 1.0), `intensity=${sun.intensity}`);
    assert('light-intensity-monotonic', lums[0].lum < lums[1].lum && lums[1].lum < lums[2].lum,
      `lums=${lums.map((x) => x.lum.toFixed(1)).join(' < ')}`);
    const ratio01 = lums[1].lum / Math.max(1e-3, lums[0].lum);
    const ratio12 = lums[2].lum / Math.max(1e-3, lums[1].lum);
    row.data.intensityRatios = [Math.round(ratio01 * 100) / 100, Math.round(ratio12 * 100) / 100];
    assert('light-intensity-linear-response', ratio01 > 1.3 && ratio01 < 2.6 && ratio12 > 1.3 && ratio12 < 2.6,
      `ratios=[${ratio01.toFixed(2)}, ${ratio12.toFixed(2)}]`);

    // Explicit visible = false priority
    meshA.visible = false;
    const pxHidden = await renderAndRead(scene, cam, rt);
    const leftHidden = sampleRegion(pxHidden, W, H, 0.18, 0.4, 0.36, 0.6);
    const rightShown = sampleRegion(pxHidden, W, H, 0.64, 0.4, 0.82, 0.6);
    row.pixels.visibleFalseLeft = roundRgba(leftHidden);
    row.pixels.visibleTrueRight = roundRgba(rightShown);
    assert('explicit-visible-false', luma(leftHidden) < 5 && luma(rightShown) > 40,
      `leftLum=${luma(leftHidden).toFixed(1)} rightLum=${luma(rightShown).toFixed(1)}`);

    // Explicit castShadow = false priority
    renderer.shadowMap.enabled = true;
    const shScene = new THREE.Scene();
    shScene.background = new THREE.Color(0x000000);
    const shLight = new THREE.DirectionalLight(0xffffff, 2.0);
    shLight.position.set(0, 6, 0.5);
    shLight.castShadow = true;
    shLight.shadow.mapSize.set(256, 256);
    shLight.shadow.camera.left = -3;
    shLight.shadow.camera.right = 3;
    shLight.shadow.camera.top = 3;
    shLight.shadow.camera.bottom = -3;
    shLight.shadow.camera.near = 1;
    shLight.shadow.camera.far = 15;
    shScene.add(shLight);
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 1.0, metalness: 0.0 }),
    );
    floor.receiveShadow = true;
    const blocker = new THREE.Mesh(
      new THREE.BoxGeometry(1.6, 0.5, 1.6),
      new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 1.0 }),
    );
    blocker.position.set(0, 1.5, 0);
    blocker.castShadow = true;
    shScene.add(floor, blocker);
    const shCam = new THREE.OrthographicCamera(-2.5, 2.5, 2.5, -2.5, 0.1, 20);
    shCam.position.set(0, 4, 3);
    shCam.lookAt(0, 0, 0);
    shCam.updateMatrixWorld(true);
    // Keep camera looking past blocker onto the shadow spot on the floor
    shCam.position.set(0, 1.0, 4.5);
    shCam.lookAt(0, 0, 0);
    shCam.updateMatrixWorld(true);
    blocker.position.set(0, 2.2, 0.0);

    const pxShadowOn = await renderAndRead(shScene, shCam, rt);
    const floorShadowOn = sampleRegion(pxShadowOn, W, H, 0.42, 0.42, 0.58, 0.58);
    blocker.castShadow = false;
    const pxShadowOff = await renderAndRead(shScene, shCam, rt);
    const floorShadowOff = sampleRegion(pxShadowOff, W, H, 0.42, 0.42, 0.58, 0.58);
    row.pixels.shadowOn = roundRgba(floorShadowOn);
    row.pixels.shadowOff = roundRgba(floorShadowOff);
    assert('explicit-castShadow-false', luma(floorShadowOff) > luma(floorShadowOn) + 20,
      `shadowOnLum=${luma(floorShadowOn).toFixed(1)} shadowOffLum=${luma(floorShadowOff).toFixed(1)}`);

    disposeScene(scene);
    disposeScene(shScene);
    rt.dispose();
    renderer.shadowMap.enabled = prevShadowEnabled;
    results.rows.materialLights = row;
  }

  // ---------------------------------------------------------------------------
  // Row 3: Animation & Instancing
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'animationInstancing', ok: true, checks: [], pixels: {}, data: {} };
    const assert = makeAssert(row);
    const rt = makeRT();
    const cam = new THREE.OrthographicCamera(-3.5, 3.5, 3.5, -3.5, 0.1, 20);
    cam.position.set(0, 0, 6);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    // 3a. SkinnedMesh bone rotation
    const skinScene = new THREE.Scene();
    skinScene.background = new THREE.Color(0x000000);
    const skinGeo = new THREE.BoxGeometry(0.9, 3.0, 0.9, 1, 6, 1);
    skinGeo.translate(0, 1.5, 0);
    const posAttr = skinGeo.attributes.position;
    const skinIndices = [];
    const skinWeights = [];
    for (let i = 0; i < posAttr.count; i++) {
      const y = posAttr.getY(i);
      const t = Math.max(0, Math.min(1, y / 3.0));
      skinIndices.push(0, 1, 0, 0);
      skinWeights.push(1 - t, t, 0, 0);
    }
    skinGeo.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIndices, 4));
    skinGeo.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWeights, 4));
    const rootBone = new THREE.Bone();
    const childBone = new THREE.Bone();
    childBone.position.set(0, 1.5, 0);
    rootBone.add(childBone);
    const skeleton = new THREE.Skeleton([rootBone, childBone]);
    const skinned = new THREE.SkinnedMesh(skinGeo, new THREE.MeshBasicMaterial({ color: 0xffaa00 }));
    skinned.add(rootBone);
    skinned.bind(skeleton);
    skinScene.add(skinned);

    const pxSkin0 = await renderAndRead(skinScene, cam, rt);
    const topCenter0 = sampleRegion(pxSkin0, W, H, 0.45, 0.08, 0.55, 0.25);
    const midRight0 = sampleRegion(pxSkin0, W, H, 0.62, 0.22, 0.78, 0.36);

    childBone.rotation.z = -Math.PI / 2;
    const pxSkin1 = await renderAndRead(skinScene, cam, rt);
    const topCenter1 = sampleRegion(pxSkin1, W, H, 0.45, 0.08, 0.55, 0.25);
    const midRight1 = sampleRegion(pxSkin1, W, H, 0.62, 0.22, 0.78, 0.36);
    row.pixels.skinTop0 = roundRgba(topCenter0);
    row.pixels.skinTop1 = roundRgba(topCenter1);
    row.pixels.skinRight0 = roundRgba(midRight0);
    row.pixels.skinRight1 = roundRgba(midRight1);
    assert('skinned-mesh-bone-rotation',
      luma(topCenter0) > 100 && luma(midRight1) > luma(midRight0) + 25 && luma(topCenter1) < luma(topCenter0) - 25,
      `top: ${luma(topCenter0).toFixed(1)}->${luma(topCenter1).toFixed(1)} right: ${luma(midRight0).toFixed(1)}->${luma(midRight1).toFixed(1)}`);

    // 3b. Morph targets
    const morphScene = new THREE.Scene();
    morphScene.background = new THREE.Color(0x000000);
    const morphGeo = new THREE.BoxGeometry(1.5, 1.5, 1.5);
    const basePos = morphGeo.attributes.position;
    const shifted = new Float32Array(basePos.count * 3);
    for (let i = 0; i < basePos.count; i++) {
      shifted[i * 3] = basePos.getX(i) + 2.2;
      shifted[i * 3 + 1] = basePos.getY(i);
      shifted[i * 3 + 2] = basePos.getZ(i);
    }
    morphGeo.morphAttributes.position = [new THREE.Float32BufferAttribute(shifted, 3)];
    const morphMesh = new THREE.Mesh(morphGeo, new THREE.MeshBasicMaterial({ color: 0x00ffff }));
    morphMesh.morphTargetInfluences = [0];
    morphScene.add(morphMesh);

    const pxMorph0 = await renderAndRead(morphScene, cam, rt);
    const mCenter0 = sampleRegion(pxMorph0, W, H, 0.42, 0.42, 0.58, 0.58);
    const mRight0 = sampleRegion(pxMorph0, W, H, 0.72, 0.42, 0.88, 0.58);

    morphMesh.morphTargetInfluences[0] = 1;
    const pxMorph1 = await renderAndRead(morphScene, cam, rt);
    const mCenter1 = sampleRegion(pxMorph1, W, H, 0.42, 0.42, 0.58, 0.58);
    const mRight1 = sampleRegion(pxMorph1, W, H, 0.72, 0.42, 0.88, 0.58);
    row.pixels.morphCenter0 = roundRgba(mCenter0);
    row.pixels.morphCenter1 = roundRgba(mCenter1);
    row.pixels.morphRight0 = roundRgba(mRight0);
    row.pixels.morphRight1 = roundRgba(mRight1);
    assert('morph-target-influences',
      luma(mCenter0) > 120 && luma(mRight0) < 10 && luma(mCenter1) < 10 && luma(mRight1) > 120,
      `center: ${luma(mCenter0).toFixed(1)}->${luma(mCenter1).toFixed(1)} right: ${luma(mRight0).toFixed(1)}->${luma(mRight1).toFixed(1)}`);

    // 3c. InstancedMesh setMatrixAt + needsUpdate + computeBoundingBox + instanceId
    const instScene = new THREE.Scene();
    instScene.background = new THREE.Color(0x000000);
    const inst = new THREE.InstancedMesh(
      new THREE.BoxGeometry(1.0, 1.0, 1.0),
      new THREE.MeshBasicMaterial({ color: 0x44ff88 }),
      3,
    );
    const m = new THREE.Matrix4();
    inst.setMatrixAt(0, m.makeTranslation(-2.0, 0, 0));
    inst.setMatrixAt(1, m.makeTranslation(0, 0, 0));
    inst.setMatrixAt(2, m.makeTranslation(2.0, 0, 0));
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingBox();
    instScene.add(inst);
    instScene.updateMatrixWorld(true);

    const bbSpanX = inst.boundingBox.max.x - inst.boundingBox.min.x;
    const pxInst0 = await renderAndRead(instScene, cam, rt);
    const instRight0 = sampleRegion(pxInst0, W, H, 0.72, 0.44, 0.85, 0.56);
    const instTop0 = sampleRegion(pxInst0, W, H, 0.44, 0.14, 0.56, 0.28);

    const rc = new THREE.Raycaster();
    // Slight offset avoids hitting the exact diagonal shared by both triangles of a box face.
    rc.set(new THREE.Vector3(2.1, 0.1, 5), new THREE.Vector3(0, 0, -1));
    const hitInst0 = rc.intersectObject(inst);

    inst.setMatrixAt(2, m.makeTranslation(0, 2.0, 0));
    inst.instanceMatrix.needsUpdate = true;
    inst.computeBoundingBox();
    const pxInst1 = await renderAndRead(instScene, cam, rt);
    const instRight1 = sampleRegion(pxInst1, W, H, 0.72, 0.44, 0.85, 0.56);
    const instTop1 = sampleRegion(pxInst1, W, H, 0.44, 0.14, 0.56, 0.28);
    rc.set(new THREE.Vector3(0.1, 2.1, 5), new THREE.Vector3(0, 0, -1));
    const hitInst1 = rc.intersectObject(inst);

    // Note: RT readback orientation may be top-down (WebGPU/D3D12) or bottom-up; check both top/bottom band for moved instance
    const instBot1 = sampleRegion(pxInst1, W, H, 0.44, 0.72, 0.56, 0.86);
    const instMovedSample1 = luma(instTop1) > luma(instBot1) ? instTop1 : instBot1;
    const instMovedSample0 = luma(instTop1) > luma(instBot1) ? instTop0 : sampleRegion(pxInst0, W, H, 0.44, 0.72, 0.56, 0.86);
    row.pixels.instRight0 = roundRgba(instRight0);
    row.pixels.instRight1 = roundRgba(instRight1);
    row.pixels.instMoved0 = roundRgba(instMovedSample0);
    row.pixels.instMoved1 = roundRgba(instMovedSample1);
    row.data.instBoundingBoxSpanX = Math.round(bbSpanX * 100) / 100;
    assert('instanced-bounding-box', approx(bbSpanX, 5.0, 0.05), `spanX=${bbSpanX.toFixed(3)}`);
    assert('instanced-raycaster-id',
      hitInst0.length === 1 && hitInst0[0].instanceId === 2 && hitInst1.length === 1 && hitInst1[0].instanceId === 2,
      `id0=${hitInst0[0]?.instanceId} id1=${hitInst1[0]?.instanceId}`);
    assert('instanced-matrix-update-pixels',
      luma(instRight0) > 120 && luma(instRight1) < 10 && luma(instMovedSample0) < 10 && luma(instMovedSample1) > 120,
      `oldRight: ${luma(instRight0).toFixed(1)}->${luma(instRight1).toFixed(1)} newPos: ${luma(instMovedSample0).toFixed(1)}->${luma(instMovedSample1).toFixed(1)}`);

    // 3d. Negative scale winding check
    const negScene = new THREE.Scene();
    negScene.background = new THREE.Color(0x000000);
    const negBox = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 2.0, 2.0),
      new THREE.MeshBasicMaterial({ color: 0xff44ff, side: THREE.FrontSide }),
    );
    negBox.scale.set(-1, 1, 1);
    negScene.add(negBox);
    negScene.updateMatrixWorld(true);
    const det = negBox.matrixWorld.determinant();
    const pxNeg = await renderAndRead(negScene, cam, rt);
    const cNeg = sampleRegion(pxNeg, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.negScaleCenter = roundRgba(cNeg);
    row.data.negScaleDeterminant = det;
    assert('negative-scale-renders', det < 0 && cNeg[0] > 180 && cNeg[2] > 180,
      `det=${det.toFixed(2)} rgb=${roundRgba(cNeg).slice(0, 3)}`);

    disposeScene(skinScene);
    disposeScene(morphScene);
    disposeScene(instScene);
    disposeScene(negScene);
    rt.dispose();
    results.rows.animationInstancing = row;
  }

  // ---------------------------------------------------------------------------
  // Row 4: Sorting & Hooks
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'sortingHooks', ok: true, checks: [], pixels: {}, data: {} };
    const assert = makeAssert(row);
    const rt = makeRT();
    const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    // 4a. Transparent back-to-front sorting
    const sortScene = new THREE.Scene();
    sortScene.background = new THREE.Color(0x000000);
    const backRed = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.5, depthWrite: false }),
    );
    backRed.position.set(0, 0, -1);
    const frontGreen = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0x00ff00, transparent: true, opacity: 0.5, depthWrite: false }),
    );
    frontGreen.position.set(0, 0, 0);
    // Add frontGreen first to prove sorting orders by depth, not insertion order
    sortScene.add(frontGreen, backRed);

    const pxSort = await renderAndRead(sortScene, cam, rt);
    const cSort = sampleRegion(pxSort, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.transparentSort = roundRgba(cSort);
    assert('transparent-back-to-front', cSort[1] > cSort[0] * 1.4 && cSort[0] > 30,
      `rgb=${roundRgba(cSort).slice(0, 3)}`);

    // 4b. renderOrder override at identical depth
    const roScene = new THREE.Scene();
    roScene.background = new THREE.Color(0x000000);
    const planeA = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0x0000ff, transparent: true, opacity: 0.5, depthWrite: false, depthTest: false }),
    );
    const planeB = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0xff0000, transparent: true, opacity: 0.5, depthWrite: false, depthTest: false }),
    );
    planeA.renderOrder = 1;
    planeB.renderOrder = 2;
    roScene.add(planeA, planeB);

    const pxRo1 = await renderAndRead(roScene, cam, rt);
    const cRo1 = sampleRegion(pxRo1, W, H, 0.4, 0.4, 0.6, 0.6);
    planeA.renderOrder = 10;
    planeB.renderOrder = 5;
    const pxRo2 = await renderAndRead(roScene, cam, rt);
    const cRo2 = sampleRegion(pxRo2, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.renderOrderRedLast = roundRgba(cRo1);
    row.pixels.renderOrderBlueLast = roundRgba(cRo2);
    assert('renderOrder-override', cRo1[0] > cRo1[2] * 1.4 && cRo2[2] > cRo2[0] * 1.4,
      `redLast=${roundRgba(cRo1).slice(0, 3)} blueLast=${roundRgba(cRo2).slice(0, 3)}`);

    // 4c. depthWrite = false allows a later-drawn deeper plane between front transparent and bg
    const dwScene = new THREE.Scene();
    dwScene.background = new THREE.Color(0x000000);
    const frontTrans = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.1, depthWrite: false }),
    );
    frontTrans.position.set(0, 0, 1);
    frontTrans.renderOrder = 1;
    const midOpaque = new THREE.Mesh(
      new THREE.PlaneGeometry(3, 3),
      new THREE.MeshBasicMaterial({ color: 0x0088ff, depthTest: true }),
    );
    midOpaque.position.set(0, 0, 0);
    midOpaque.renderOrder = 2;
    dwScene.add(frontTrans, midOpaque);
    const pxDw = await renderAndRead(dwScene, cam, rt);
    const cDw = sampleRegion(pxDw, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.depthWriteFalse = roundRgba(cDw);
    assert('depthWrite-false-respected', cDw[2] > 180, `rgb=${roundRgba(cDw).slice(0, 3)}`);

    // 4d. onBeforeRender call count, order, arguments (across 2 consecutive frames)
    const hookScene = new THREE.Scene();
    hookScene.background = new THREE.Color(0x000000);
    const hookCalls = [];
    const h1 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xff0000 }));
    h1.position.set(-0.6, 0, 0);
    h1.renderOrder = 1;
    h1.onBeforeRender = (r, s, c, g, m) => {
      hookCalls.push({
        id: 'h1',
        rendererOk: r === renderer,
        sceneOk: s === hookScene,
        cameraOk: c === cam,
        geoOk: g === h1.geometry,
        matOk: m === h1.material,
      });
    };
    const h2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x00ff00 }));
    h2.position.set(0.6, 0, 0);
    h2.renderOrder = 2;
    h2.onBeforeRender = (r, s, c, g, m) => {
      hookCalls.push({
        id: 'h2',
        rendererOk: r === renderer,
        sceneOk: s === hookScene,
        cameraOk: c === cam,
        geoOk: g === h2.geometry,
        matOk: m === h2.material,
      });
    };
    hookScene.add(h1, h2);
    await renderAndRead(hookScene, cam, rt);
    await renderAndRead(hookScene, cam, rt);
    const orderStr = hookCalls.map((x) => x.id).join(',');
    const argsAllOk = hookCalls.length === 4 && hookCalls.every((x) => x.rendererOk && x.sceneOk && x.cameraOk && x.geoOk && x.matOk);
    row.data.onBeforeRenderCount = hookCalls.length;
    row.data.onBeforeRenderOrder = orderStr;
    assert('onBeforeRender-count-order-args', hookCalls.length === 4 && orderStr === 'h1,h2,h1,h2' && argsAllOk,
      `count=${hookCalls.length} order=${orderStr} argsOk=${argsAllOk}`);

    // 4e. onBeforeRender exception propagation is executed at the end of runA2Fixture
    // (to avoid leaving a backend render pass open before rows 5-6) and recorded onto this row.

    disposeScene(sortScene);
    disposeScene(roScene);
    disposeScene(dwScene);
    disposeScene(hookScene);
    rt.dispose();
    results.rows.sortingHooks = row;
  }

  // ---------------------------------------------------------------------------
  // Row 5: Offscreen & Resources
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'offscreenResources', ok: true, checks: [], pixels: {}, data: {} };
    const assert = makeAssert(row);
    const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    const rt = makeRT(64, 64);
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x000000);
    const quad = new THREE.Mesh(
      new THREE.PlaneGeometry(4, 4),
      new THREE.MeshBasicMaterial({ color: 0x804020 }),
    );
    scene.add(quad);

    const px1 = await renderAndRead(scene, cam, rt);
    const c1 = sampleRegion(px1, 64, 64, 0.25, 0.25, 0.75, 0.75);
    row.pixels.rtInitial = roundRgba(c1);
    row.data.colorSpace = rt.texture.colorSpace;
    row.data.initialLen = px1.length;
    assert('rt-readback-size-color',
      px1.length === 64 * 64 * 4 && c1[0] > c1[1] && c1[1] > c1[2] && c1[0] > 35 && c1[3] >= 250,
      `len=${px1.length} rgba=${roundRgba(c1)} colorSpace=${rt.texture.colorSpace}`);

    // Alpha clear check
    const emptyScene = new THREE.Scene();
    if (renderer.setClearAlpha) renderer.setClearAlpha(0.5);
    const pxAlpha = await renderAndRead(emptyScene, cam, rt);
    if (renderer.setClearAlpha) renderer.setClearAlpha(prevClearAlpha);
    const cAlpha = sampleRegion(pxAlpha, 64, 64, 0.25, 0.25, 0.75, 0.75);
    row.pixels.rtAlphaHalf = roundRgba(cAlpha);
    assert('rt-clear-alpha', cAlpha[3] >= 115 && cAlpha[3] <= 140, `alpha=${cAlpha[3].toFixed(1)}`);

    // Resize
    rt.setSize(96, 48);
    const pxResized = await renderAndRead(scene, cam, rt);
    const cResized = sampleRegion(pxResized, 96, 48, 0.25, 0.25, 0.75, 0.75);
    row.pixels.rtResized = roundRgba(cResized);
    row.data.resizedLen = pxResized.length;
    assert('rt-resize',
      rt.width === 96 && rt.height === 48 && pxResized.length === 96 * 48 * 4 && Math.abs(cResized[0] - c1[0]) < 8,
      `size=${rt.width}x${rt.height} len=${pxResized.length} rgba=${roundRgba(cResized)}`);

    // Dispose + recreate
    rt.dispose();
    const rt2 = makeRT(64, 64);
    quad.material.color.setHex(0x2080ff);
    const px2 = await renderAndRead(scene, cam, rt2);
    const c2 = sampleRegion(px2, 64, 64, 0.25, 0.25, 0.75, 0.75);
    row.pixels.rtRecreated = roundRgba(c2);
    assert('rt-dispose-recreate',
      px2.length === 64 * 64 * 4 && c2[2] > c2[1] && c2[1] > c2[0] && c2[2] > 180,
      `rgba=${roundRgba(c2)}`);

    disposeScene(scene);
    rt2.dispose();
    results.rows.offscreenResources = row;
  }

  // ---------------------------------------------------------------------------
  // Row 6: Custom Effects (TSL NodeMaterial + ShaderMaterial / WebGL-only probe)
  // ---------------------------------------------------------------------------
  {
    const row = { id: 'customEffects', ok: true, checks: [], pixels: {}, data: {}, limitations: [] };
    const assert = makeAssert(row);
    const rt = makeRT();
    const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    // 6a. TSL MeshStandardNodeMaterial with live uniform update
    const tslScene = new THREE.Scene();
    tslScene.background = new THREE.Color(0x000000);
    tslScene.add(new THREE.DirectionalLight(0xffffff, 2.0).translateZ(5));
    const liveTint = TSL.uniform(new THREE.Color(1, 0, 0));
    const nodeMat = new THREE.MeshStandardNodeMaterial({ roughness: 0.8, metalness: 0.0 });
    nodeMat.colorNode = liveTint;
    const nodeMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 0.5), nodeMat);
    tslScene.add(nodeMesh);

    const pxTslRed = await renderAndRead(tslScene, cam, rt);
    const cTslRed = sampleRegion(pxTslRed, W, H, 0.4, 0.4, 0.6, 0.6);

    liveTint.value.setRGB(0, 0, 1);
    const pxTslBlue = await renderAndRead(tslScene, cam, rt);
    const cTslBlue = sampleRegion(pxTslBlue, W, H, 0.4, 0.4, 0.6, 0.6);
    row.pixels.tslRed = roundRgba(cTslRed);
    row.pixels.tslBlue = roundRgba(cTslBlue);
    assert('tsl-node-uniform-live-update',
      cTslRed[0] > 120 && cTslRed[2] < 20 && cTslBlue[2] > 120 && cTslBlue[0] < 20,
      `red=${roundRgba(cTslRed).slice(0, 3)} blue=${roundRgba(cTslBlue).slice(0, 3)}`);

    // 6b. Raw GLSL ShaderMaterial boundary probe (honestly recorded as restricted)
    const glslScene = new THREE.Scene();
    const origWarn = console.warn;
    const origError = console.error;
    const captured = [];
    console.warn = (...a) => { captured.push(`warn: ${a.map(String).join(' ')}`); origWarn(...a); };
    console.error = (...a) => { captured.push(`error: ${a.map(String).join(' ')}`); origError(...a); };
    let glslStatus = 'unknown';
    let glslDiag = '';
    try {
      const glslMat = new THREE.ShaderMaterial({
        vertexShader: 'void main() { gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
        fragmentShader: 'void main() { gl_FragColor = vec4(1.0, 0.0, 1.0, 1.0); }',
      });
      const glslMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), glslMat);
      glslScene.add(glslMesh);
      const pxGlsl = await renderAndRead(glslScene, cam, rt);
      const cGlsl = sampleRegion(pxGlsl, W, H, 0.4, 0.4, 0.6, 0.6);
      row.pixels.glslProbe = roundRgba(cGlsl);
      glslStatus = cGlsl[0] > 180 && cGlsl[2] > 180 ? 'unexpected-pass' : 'restricted';
      glslDiag = `did not render GLSL magenta (rgb=${roundRgba(cGlsl).slice(0, 3)}); captured=${captured.join(' | ') || 'none'}`;
    } catch (e) {
      glslStatus = 'restricted';
      glslDiag = `threw: ${e?.message || String(e)}`;
    } finally {
      console.warn = origWarn;
      console.error = origError;
    }
    row.data.shaderMaterialProbe = { status: glslStatus, diagnostic: glslDiag };
    row.limitations.push(`Raw GLSL ShaderMaterial: ${glslStatus} (${glslDiag})`);

    // 6c. WebGL-only renderer.getContext() probe
    const hasGetContext = typeof renderer.getContext === 'function';
    let ctxDiag = 'renderer.getContext is undefined';
    if (hasGetContext) {
      try {
        const ctx = renderer.getContext();
        ctxDiag = `returned ${ctx === null ? 'null' : ctx === undefined ? 'undefined' : ctx.constructor?.name || typeof ctx}`;
      } catch (e) {
        ctxDiag = `threw: ${e?.message || String(e)}`;
      }
    }
    row.data.webglContextProbe = { hasGetContext, diagnostic: ctxDiag };
    row.limitations.push(`WebGL-only getContext(): restricted (${ctxDiag})`);

    disposeScene(tslScene);
    disposeScene(glslScene);
    rt.dispose();
    results.rows.customEffects = row;
  }

  // ---------------------------------------------------------------------------
  // Row 4e (executed last): onBeforeRender exception propagation + post-throw recovery
  // ---------------------------------------------------------------------------
  {
    const row = results.rows.sortingHooks;
    const assert = makeAssert(row);
    const rt = makeRT(32, 32);
    const cam = new THREE.OrthographicCamera(-2, 2, 2, -2, 0.1, 20);
    cam.position.set(0, 0, 5);
    cam.lookAt(0, 0, 0);
    cam.updateMatrixWorld(true);

    const errScene = new THREE.Scene();
    const errMesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0xffffff }));
    errMesh.onBeforeRender = () => {
      throw new Error('A2_HOOK_BOOM');
    };
    errScene.add(errMesh);

    let caughtMsg = null;
    try {
      renderer.beginFrame?.();
      renderer.setRenderTarget(rt);
      renderer.render(errScene, cam);
    } catch (e) {
      caughtMsg = e?.message || String(e);
    } finally {
      renderer.setRenderTarget(null);
    }
    row.data.hookException = caughtMsg;
    assert('onBeforeRender-exception-propagation', caughtMsg === 'A2_HOOK_BOOM', `caught=${caughtMsg}`);

    // Probe whether a subsequent render recovers cleanly without leaking an open render pass
    const okScene = new THREE.Scene();
    okScene.background = new THREE.Color(0x00ff00);
    let postThrowRecoverOk = false;
    let postThrowError = null;
    try {
      await renderAndRead(okScene, cam, rt);
      postThrowRecoverOk = true;
    } catch (e) {
      postThrowError = e?.message || String(e);
    }
    row.data.postThrowRecoverOk = postThrowRecoverOk;
    row.data.postThrowError = postThrowError;
    if (!postThrowRecoverOk) {
      row.limitations ??= [];
      row.limitations.push(`onBeforeRender throw leaves render pass open: ${postThrowError}`);
    }

    disposeScene(errScene);
    disposeScene(okScene);
    rt.dispose();
  }

  if (renderer.setClearAlpha) renderer.setClearAlpha(prevClearAlpha);
  renderer.shadowMap.enabled = prevShadowEnabled;
  if (warnings.length) results.warnings = warnings;
  // Unused helper reference guard
  void captureWarn;

  return results;
}
