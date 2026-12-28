// Dual-backend (WebGPU + WebGL2) runtime, pixel, VRM MToonNodeMaterial, Chinese Text3D,
// floating text pool, spatial UI panel, and procedural character rig harness for @threedog/characters-ext.
import * as THREE from 'three/webgpu';
import { createEngine, world } from 'threedog';
import { characters, Character } from '@threedog/kits/rpg';
import {
  loadVrm,
  verifyVrmNodeMaterials,
  createText3D,
  createFloatingTextPool,
  createSpatialPanel,
} from '@threedog/characters-ext';
import {
  createStylizedHumanoid,
  createStylizedQuadruped,
  disposeCharacterAsset,
} from './creatures.js';

const hostEngine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e5-char-ext-host',
});
hostEngine.start();

async function makeEngine(mode, saveKey, w, h) {
  const canvas = document.createElement('canvas');
  canvas.style.width = `${w}px`;
  canvas.style.height = `${h}px`;
  document.body.appendChild(canvas);

  const webglHost = {
    ...hostEngine.host,
    renderer: (c, o) => hostEngine.host.renderer(c, { ...o, forceWebGL: true }),
  };

  const opts = {
    canvas,
    headless: true,
    urlState: false,
    saveKey,
    ui: { loading: false },
    pixelRatio: 1,
    adaptiveResolution: false,
    autoExposure: false,
    ...(mode === 'webgl2' ? { host: webglHost } : {}),
  };

  return { engine: createEngine(opts), canvas };
}

/** Synthesize a valid VRM 1.0 binary GLB with VRMC_vrm, VRMC_materials_mtoon, 17 humanoid bones, and a happy morph target. */
function buildMinimalVrm1Glb() {
  const positions = new Float32Array([
    -0.55, 0.0, 0.35,
     0.55, 0.0, 0.35,
     0.55, 1.8, 0.35,
    -0.55, 1.8, 0.35,
    -0.55, 0.0, -0.35,
     0.55, 0.0, -0.35,
     0.55, 1.8, -0.35,
    -0.55, 1.8, -0.35,
  ]);
  const normals = new Float32Array([
    0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1,
    0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1,
  ]);
  const uvs = new Float32Array([
    0, 0, 1, 0, 1, 1, 0, 1,
    0, 0, 1, 0, 1, 1, 0, 1,
  ]);
  const morphDelta = new Float32Array([
    0, 0, 0, 0, 0, 0, 0, 0.14, 0.08, 0, 0.14, 0.08,
    0, 0, 0, 0, 0, 0, 0, 0.14, -0.08, 0, 0.14, -0.08,
  ]);
  const indices = new Uint16Array([
    0, 1, 2, 0, 2, 3,
    5, 4, 7, 5, 7, 6,
    4, 0, 3, 4, 3, 7,
    1, 5, 6, 1, 6, 2,
    3, 2, 6, 3, 6, 7,
    4, 5, 1, 4, 1, 0,
  ]);

  const align4 = n => (n + 3) & ~3;
  const offPos = 0;
  const offNrm = align4(offPos + positions.byteLength);
  const offUv = align4(offNrm + normals.byteLength);
  const offMorph = align4(offUv + uvs.byteLength);
  const offIdx = align4(offMorph + morphDelta.byteLength);
  const binLen = align4(offIdx + indices.byteLength);

  const binBuf = new Uint8Array(binLen);
  binBuf.set(new Uint8Array(positions.buffer), offPos);
  binBuf.set(new Uint8Array(normals.buffer), offNrm);
  binBuf.set(new Uint8Array(uvs.buffer), offUv);
  binBuf.set(new Uint8Array(morphDelta.buffer), offMorph);
  binBuf.set(new Uint8Array(indices.buffer), offIdx);

  const nodes = [
    { name: 'hips', translation: [0, 0.9, 0], children: [1, 5, 8] },
    { name: 'spine', translation: [0, 0.16, 0], children: [2] },
    { name: 'chest', translation: [0, 0.2, 0], children: [3, 11, 14] },
    { name: 'neck', translation: [0, 0.16, 0], children: [4] },
    { name: 'head', translation: [0, 0.14, 0] },
    { name: 'leftUpperLeg', translation: [-0.12, -0.05, 0], children: [6] },
    { name: 'leftLowerLeg', translation: [0, -0.42, 0], children: [7] },
    { name: 'leftFoot', translation: [0, -0.42, 0] },
    { name: 'rightUpperLeg', translation: [0.12, -0.05, 0], children: [9] },
    { name: 'rightLowerLeg', translation: [0, -0.42, 0], children: [10] },
    { name: 'rightFoot', translation: [0, -0.42, 0] },
    { name: 'leftUpperArm', translation: [-0.25, 0.1, 0], children: [12] },
    { name: 'leftLowerArm', translation: [-0.25, 0, 0], children: [13] },
    { name: 'leftHand', translation: [-0.22, 0, 0] },
    { name: 'rightUpperArm', translation: [0.25, 0.1, 0], children: [15] },
    { name: 'rightLowerArm', translation: [0.25, 0, 0], children: [16] },
    { name: 'rightHand', translation: [0.22, 0, 0] },
    { name: 'VrmAvatarMesh', mesh: 0 },
  ];

  const gltf = {
    asset: { version: '2.0', generator: 'threedog-e5-playwright' },
    scene: 0,
    scenes: [{ nodes: [0, 17] }],
    nodes,
    meshes: [
      {
        name: 'VrmAvatarMesh',
        weights: [0],
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 4,
            material: 0,
            targets: [{ POSITION: 3 }],
          },
        ],
      },
    ],
    materials: [
      {
        name: 'MToonAvatarMat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.96, 0.72, 0.56, 1.0],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
        extensions: {
          VRMC_materials_mtoon: {
            specVersion: '1.0',
            shadeColorFactor: [0.46, 0.25, 0.36],
            shadingShiftFactor: -0.05,
            shadingToonyFactor: 0.85,
            parametricRimColorFactor: [0.35, 0.78, 1.0],
            parametricRimFresnelPowerFactor: 2.5,
            outlineWidthMode: 'none',
          },
        },
      },
    ],
    buffers: [{ byteLength: binLen }],
    bufferViews: [
      { buffer: 0, byteOffset: offPos, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offNrm, byteLength: normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offUv, byteLength: uvs.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offMorph, byteLength: morphDelta.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offIdx, byteLength: indices.byteLength, target: 34963 },
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-0.55, 0, -0.35], max: [0.55, 1.8, 0.35] },
      { bufferView: 1, componentType: 5126, count: 8, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 8, type: 'VEC2' },
      { bufferView: 3, componentType: 5126, count: 8, type: 'VEC3', min: [0, 0, -0.08], max: [0, 0.14, 0.08] },
      { bufferView: 4, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    extensionsUsed: ['VRMC_vrm', 'VRMC_materials_mtoon'],
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0',
        meta: {
          name: 'PlaywrightVRM',
          authors: ['threedog'],
          licenseUrl: 'https://vrm.dev/licenses/1.0/',
        },
        humanoid: {
          humanBones: {
            hips: { node: 0 },
            spine: { node: 1 },
            chest: { node: 2 },
            neck: { node: 3 },
            head: { node: 4 },
            leftUpperLeg: { node: 5 },
            leftLowerLeg: { node: 6 },
            leftFoot: { node: 7 },
            rightUpperLeg: { node: 8 },
            rightLowerLeg: { node: 9 },
            rightFoot: { node: 10 },
            leftUpperArm: { node: 11 },
            leftLowerArm: { node: 12 },
            leftHand: { node: 13 },
            rightUpperArm: { node: 14 },
            rightLowerArm: { node: 15 },
            rightHand: { node: 16 },
          },
        },
        expressions: {
          preset: {
            happy: {
              morphTargetBinds: [{ node: 17, index: 0, weight: 1.0 }],
            },
          },
        },
        lookAt: {
          offsetFromHeadBone: [0, 0.1, 0],
          type: 'expression',
          rangeMapHorizontalInner: { inputMaxValue: 90, outputScale: 1 },
          rangeMapHorizontalOuter: { inputMaxValue: 90, outputScale: 1 },
          rangeMapVerticalDown: { inputMaxValue: 90, outputScale: 1 },
          rangeMapVerticalUp: { inputMaxValue: 90, outputScale: 1 },
        },
      },
    },
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
  const jsonPaddedLen = align4(jsonBytes.byteLength);
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binLen;
  const out = new ArrayBuffer(totalLen);
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);

  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  u8.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPaddedLen; i++) u8[20 + i] = 0x20;
  const binChunkOff = 20 + jsonPaddedLen;
  dv.setUint32(binChunkOff, binLen, true);
  dv.setUint32(binChunkOff + 4, 0x004e4942, true);
  u8.set(binBuf, binChunkOff + 8);
  return out;
}

/** Measure non-background pixel coverage and luminance std within a grid cell (col, row). */
function cellStats(pixels, width, height, cols, rows, col, row, bgRgb) {
  const pw = width / cols;
  const ph = height / rows;
  const x0 = Math.floor(col * pw) + 4;
  const x1 = Math.floor((col + 1) * pw) - 4;
  const y0 = Math.floor(row * ph) + 4;
  const y1 = Math.floor((row + 1) * ph) - 4;

  let total = 0;
  let fgCount = 0;
  const lums = [];

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const dist = Math.abs(r - bgRgb[0]) + Math.abs(g - bgRgb[1]) + Math.abs(b - bgRgb[2]);
      total++;
      if (dist > 20) {
        fgCount++;
        lums.push(0.2126 * r + 0.7152 * g + 0.722 * b);
      }
    }
  }

  const meanLum = lums.length ? lums.reduce((a, b) => a + b, 0) / lums.length : 0;
  const variance = lums.length ? lums.reduce((a, v) => a + (v - meanLum) ** 2, 0) / lums.length : 0;
  return {
    fgPct: +((100 * fgCount) / Math.max(total, 1)).toFixed(2),
    fgCount,
    std: +Math.sqrt(variance).toFixed(2),
  };
}

/**
 * Render all E5 systems in a 3x2 orthographic showcase grid on the requested backend:
 * Row 0: [0,0] VRM 1.0 (MToonNodeMaterial)  [1,0] Text3D (Chinese + English)  [2,0] FloatingTextPool
 * Row 1: [0,1] SpatialPanel (Canvas2D UI)   [1,1] Stylized Humanoid + rig     [2,1] Stylized Quadruped + rig
 */
async function runShowcaseSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e5-char-ext-${mode}`, 660, 400);
  let vrmHandle = null;
  let vrmAttach = null;
  let textHandle = null;
  let textAttach = null;
  let pool = null;
  let panel = null;
  let panelAttach = null;
  let humanChar = null;
  let quadChar = null;
  let humanObj = null;
  let quadObj = null;

  try {
    E.use(world());
    E.use(characters());
    E.scene.background = new THREE.Color(0x090e1a);
    E.camera = new THREE.OrthographicCamera(-6.6, 6.6, 4.0, -4.0, 0.1, 100);
    E.camera.position.set(0, 0, 16);
    E.camera.lookAt(0, 0, 0);

    const sun = new THREE.DirectionalLight(0xfff4e0, 2.8);
    sun.position.set(8, 12, 14);
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x353238, 1.1);
    E.scene.add(sun, hemi);

    await E.start();
    E.dev.halt();

    // [0, 0] VRM 1.0 GLB with MToonNodeMaterial forced
    vrmHandle = await loadVrm(buildMinimalVrm1Glb(), { ground: true });
    const vrmMatReport = verifyVrmNodeMaterials(vrmHandle.vrm);
    vrmHandle.setExpression('happy', 0.85);
    const happyWeight = vrmHandle.getExpression('happy');
    vrmHandle.lookAtTarget(E.camera);
    vrmAttach = vrmHandle.attachToEngine(E, { position: [-4.4, 0.9, 0] });
    vrmHandle.scene.rotation.y = 0.35;
    vrmHandle.update(0.016);

    // [1, 0] Pure TSL Text3D (Chinese + English + outline)
    textHandle = createText3D('中文测试 Text3D', {
      fontSize: 46,
      color: '#fff4a3',
      outlineColor: '#111827',
      outlineWidth: 4,
      backgroundColor: 'rgba(30, 58, 138, 0.92)',
      padding: 18,
      scale: 0.9,
      position: [0, 2.0, 0],
    });
    textAttach = textHandle.attachToEngine(E);

    // [2, 0] FloatingTextPool
    pool = createFloatingTextPool(E, { poolSize: 8, duration: 2.0, riseSpeed: 0.6, scale: 0.75 });
    const spawned = pool.spawn('+128 暴击!', [4.4, 1.8, 0], { color: '#ff6b6b' });
    const floatYBefore = spawned.mesh.position.y;
    pool.update(0.25, E.camera);
    const floatYAfter = spawned.mesh.position.y;

    // [0, 1] SpatialPanel (Canvas2D -> MeshBasicNodeMaterial + clickAtUv + pick)
    const panelClicks = [];
    panel = createSpatialPanel({
      width: 3.4,
      height: 2.2,
      pixelWidth: 512,
      pixelHeight: 320,
      title: '技能面板 Panel',
      position: [-4.4, -2.0, 0],
      buttons: [
        { id: 'cast', x: 0.08, y: 0.32, w: 0.84, h: 0.24, label: '释放技能 Cast', onClick: b => panelClicks.push(b.id) },
        { id: 'close', x: 0.08, y: 0.64, w: 0.84, h: 0.24, label: '关闭 Close', color: '#475569', onClick: b => panelClicks.push(b.id) },
      ],
    });
    panelAttach = panel.attachToEngine(E);
    panel.clickAtUv({ x: 0.5, y: 0.56 }); // hits 'cast' (py = 0.44 inside [0.32, 0.56])
    panel.setButtonLabel('cast', '已触发 Ready');

    // [1, 1] Stylized Humanoid mounted into engine Character (proceduralRig + tintParts + live limb swing)
    humanObj = createStylizedHumanoid({ proportions: 'heroic', height: 2.4, seed: 42, ao: { samples: 8, strength: 0.4 } });
    humanChar = new Character(E, { model: humanObj, colors: { body: 0xe11d48, accent: 0xfacc15 } });
    humanChar.root.position.set(0, -3.2, 0);
    E.scene.add(humanChar.root);

    // [2, 1] Stylized Quadruped mounted into engine Character (diagonal trot + tintParts)
    quadObj = createStylizedQuadruped({ style: 'deer', height: 2.1, length: 2.4, seed: 19, ao: { samples: 8, strength: 0.4 } });
    quadChar = new Character(E, { model: quadObj, colors: { body: 0x0ea5e9 } });
    quadChar.root.position.set(4.4, -3.0, 0);
    quadChar.root.rotation.y = -0.75;
    E.scene.add(quadChar.root);

    // Verify tintParts applied cleanly on both procedural characters
    let humanTinted = false;
    humanObj.traverse(o => {
      if (o.isMesh && o.userData.part === 'body' && o.material.color.getHex() === 0xe11d48) humanTinted = true;
    });
    let quadTinted = false;
    quadObj.traverse(o => {
      if (o.isMesh && o.userData.part === 'body' && o.material.color.getHex() === 0x0ea5e9) quadTinted = true;
    });

    // Advance character locomotion so proceduralRig animateRig swings limbs!
    const armLBefore = humanChar.armL?.rotation.x ?? 0;
    const legFLBefore = quadChar.legFL?.rotation.x ?? 0;
    for (let i = 0; i < 12; i++) {
      humanChar.move(0, 1, false, 1 / 60);
      humanChar.animate(1 / 60);
      quadChar.move(0, 1, false, 1 / 60);
      quadChar.animate(1 / 60);
      E.dev.step(1 / 60, { describe: false });
    }
    // Keep them centered in their showcase grid cells after stepping and re-render
    humanChar.root.position.set(0, -3.2, 0);
    quadChar.root.position.set(4.4, -3.0, 0);
    quadChar.root.rotation.y = -0.75;
    E.dev.step(1 / 60, { describe: false });
    const armLAfter = humanChar.armL?.rotation.x ?? 0;
    const legFLAfter = quadChar.legFL?.rotation.x ?? 0;

    // Render frame 1
    const frame1 = await E.dev.pixels();
    const backend = E.describe('renderer').renderer.backend;
    const bgRgb = [frame1.data[0], frame1.data[1], frame1.data[2]];

    const stats = {
      vrm: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 0, 0, bgRgb),
      text3d: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 1, 0, bgRgb),
      floating: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 2, 0, bgRgb),
      panel: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 0, 1, bgRgb),
      humanoid: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 1, 1, bgRgb),
      quadruped: cellStats(frame1.data, frame1.width, frame1.height, 3, 2, 2, 1, bgRgb),
    };

    // Exercise dynamic Text3D setText() resize on live WebGPU/WebGL2 renderer
    textHandle.setText('动态更新 Dynamic 2026!');
    E.dev.step(1 / 60, { describe: false });
    const frame2 = await E.dev.pixels();
    const textAfterSet = cellStats(frame2.data, frame2.width, frame2.height, 3, 2, 1, 0, bgRgb);
    const textPixelsChanged = textAfterSet.fgCount !== stats.text3d.fgCount;

    // Idempotent double remove & dispose teardown verification
    const addedRoots = [
      vrmHandle.scene,
      textHandle.mesh,
      pool.group,
      panel.mesh,
      humanChar.root,
      quadChar.root,
    ];
    const sceneCountBeforeCleanup = E.scene.children.length;

    vrmAttach.remove(); vrmAttach.remove();
    vrmHandle.dispose(); vrmHandle.dispose();
    textAttach.remove(); textAttach.remove();
    textHandle.dispose(); textHandle.dispose();
    pool.remove(); pool.remove();
    pool.dispose(); pool.dispose();
    panelAttach.remove(); panelAttach.remove();
    panel.dispose(); panel.dispose();
    humanChar.dispose();
    quadChar.dispose();
    disposeCharacterAsset(humanObj); disposeCharacterAsset(humanObj);
    disposeCharacterAsset(quadObj); disposeCharacterAsset(quadObj);

    const removedCount = sceneCountBeforeCleanup - E.scene.children.length;
    const leakedAddedRoots = addedRoots.filter(r => r.parent !== null || E.scene.children.includes(r)).length;
    const leakedSceneChildren = (addedRoots.length - removedCount) + leakedAddedRoots;

    return {
      ok: true,
      mode,
      backend,
      vrmMatReport,
      happyWeight,
      floatRose: +(floatYAfter - floatYBefore).toFixed(3),
      panelClicks,
      humanTinted,
      quadTinted,
      humanLimbMoved: Math.abs(armLAfter - armLBefore) > 0.02,
      quadLimbMoved: Math.abs(legFLAfter - legFLBefore) > 0.02,
      stats,
      textAfterSet,
      textPixelsChanged,
      removedCount,
      expectedRemovedCount: addedRoots.length,
      leakedAddedRoots,
      leakedSceneChildren,
    };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    try { vrmAttach?.remove(); } catch {}
    try { vrmHandle?.dispose(); } catch {}
    try { textAttach?.remove(); } catch {}
    try { textHandle?.dispose(); } catch {}
    try { pool?.dispose(); } catch {}
    try { panelAttach?.remove(); } catch {}
    try { panel?.dispose(); } catch {}
    try { humanChar?.dispose(); } catch {}
    try { quadChar?.dispose(); } catch {}
    try { disposeCharacterAsset(humanObj); } catch {}
    try { disposeCharacterAsset(quadObj); } catch {}
    E.dispose();
    canvas.remove();
  }
}

window.runE5CharactersExtSuite = async () => {
  hostEngine.dev.halt();
  const webgpu = await runShowcaseSuite('webgpu');
  const webgl2 = await runShowcaseSuite('webgl2');
  return { webgpu, webgl2 };
};
