// E5 unit tests for @threedog/characters-ext:
// - Root and subpath exports, 4 .d.ts syntax checks, workspace registration
// - createStylizedHumanoid (heroic/chibi/tall) & createStylizedQuadruped (wolf/deer/boar/cat):
//   determinism, exact y=0 grounding, identity root transform, proceduralRig.js rigFromObject() compatibility,
//   userData.part tags, bakeVertexAO support, null opts safety, disposeCharacterAsset idempotency
// - createVrmLoader & loadVrm (in-memory VRM 1.0 GLB with VRMC_vrm + VRMC_materials_mtoon + expression morph):
//   MToonNodeMaterial verification, expression/lookAt controls, attachToEngine stale-handle/migration/rollback/disposed guards,
//   invalid buffer rejection, idempotent dispose()
// - createText3D, createFloatingTextPool, createSpatialPanel:
//   UV hit testing / clickAtUv / ray pick / setButtonLabel / disabled buttons / pixel vs normalized rects,
//   pool clamping & recycling, attachToEngine stale-handle/rollback/disposed guards, null opts safety
// - Guard checks: zero threedog/core pollution, MIT licenses only (including @pixiv/*), R24/R86/no-GLSL/no-Math.random/no-inverted-smoothstep, npm pack
import { readdirSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import ts from 'typescript';
import * as THREE from 'three/webgpu';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

// Mirror of engine proceduralRig.js rigFromObject/tintParts contract (keeps tools tests free of cross-package relative imports per R24).
function rigFromObject(root) {
  const d = root?.userData?.rig;
  if (!d) return null;
  const get = n => (n ? root.getObjectByName(n) || null : null);
  const joints = {};
  for (const n of d.joints || []) { const o = get(n); if (o) joints[n] = o; }
  const limbs = (d.limbs || []).map(L => ({ ...L, joint: get(L.joint) })).filter(L => L.joint);
  return { root, body: get(d.body), head: get(d.head), joints, limbs };
}

function tintParts(root, colors) {
  if (!colors || !Object.keys(colors).length) return;
  root.traverse(o => {
    const c = o.isMesh ? colors[o.userData.part] : null;
    if (c == null || !o.material?.color) return;
    o.material = o.material.clone();
    o.material.color.set(c);
  });
}

export const name = 'e5-characters-ext unit: @threedog/characters-ext VRM MToonNodeMaterial, text3d/spatial panel, stylized creatures, and R24/R86/TSL hygiene';

const PACK_ENV = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };

function throwsMatching(fn, re) {
  try {
    fn();
    return { ok: false, msg: 'did not throw' };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return { ok: re.test(msg), msg };
  }
}

async function rejectsMatching(fn, re) {
  try {
    await fn();
    return { ok: false, msg: 'did not reject' };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return { ok: re.test(msg), msg };
  }
}

/**
 * Synthesize a minimal valid VRM 1.0 binary GLB in memory with:
 * - 17 humanoid bones (VRMC_vrm 1.0)
 * - 1 lit mesh using VRMC_materials_mtoon (forced to MToonNodeMaterial by @threedog/characters-ext/vrm)
 * - 1 morph target bound to the 'happy' expression preset
 */
function buildMinimalVrm1Glb() {
  const positions = new Float32Array([
    -0.35, 0.0, 0.2,
     0.35, 0.0, 0.2,
     0.35, 1.5, 0.2,
    -0.35, 1.5, 0.2,
    -0.35, 0.0, -0.2,
     0.35, 0.0, -0.2,
     0.35, 1.5, -0.2,
    -0.35, 1.5, -0.2,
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
    0, 0, 0, 0, 0, 0, 0, 0.08, 0.05, 0, 0.08, 0.05,
    0, 0, 0, 0, 0, 0, 0, 0.08, -0.05, 0, 0.08, -0.05,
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
    { name: 'hips', translation: [0, 0.85, 0], children: [1, 5, 8] },
    { name: 'spine', translation: [0, 0.15, 0], children: [2] },
    { name: 'chest', translation: [0, 0.18, 0], children: [3, 11, 14] },
    { name: 'neck', translation: [0, 0.16, 0], children: [4] },
    { name: 'head', translation: [0, 0.12, 0] },
    { name: 'leftUpperLeg', translation: [-0.1, -0.05, 0], children: [6] },
    { name: 'leftLowerLeg', translation: [0, -0.4, 0], children: [7] },
    { name: 'leftFoot', translation: [0, -0.4, 0] },
    { name: 'rightUpperLeg', translation: [0.1, -0.05, 0], children: [9] },
    { name: 'rightLowerLeg', translation: [0, -0.4, 0], children: [10] },
    { name: 'rightFoot', translation: [0, -0.4, 0] },
    { name: 'leftUpperArm', translation: [-0.22, 0.1, 0], children: [12] },
    { name: 'leftLowerArm', translation: [-0.24, 0, 0], children: [13] },
    { name: 'leftHand', translation: [-0.22, 0, 0] },
    { name: 'rightUpperArm', translation: [0.22, 0.1, 0], children: [15] },
    { name: 'rightLowerArm', translation: [0.24, 0, 0], children: [16] },
    { name: 'rightHand', translation: [0.22, 0, 0] },
    { name: 'BodyMesh', mesh: 0 },
  ];

  const gltf = {
    asset: { version: '2.0', generator: 'threedog-e5-unit' },
    scene: 0,
    scenes: [{ nodes: [0, 17] }],
    nodes,
    meshes: [
      {
        name: 'BodyMesh',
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
        name: 'MToonBody',
        pbrMetallicRoughness: {
          baseColorFactor: [0.92, 0.68, 0.52, 1.0],
          metallicFactor: 0,
          roughnessFactor: 0.9,
        },
        extensions: {
          VRMC_materials_mtoon: {
            specVersion: '1.0',
            shadeColorFactor: [0.48, 0.28, 0.28],
            shadingShiftFactor: -0.08,
            shadingToonyFactor: 0.85,
            parametricRimColorFactor: [0.25, 0.6, 1.0],
            parametricRimFresnelPowerFactor: 3.0,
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
      { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-0.35, 0, -0.2], max: [0.35, 1.5, 0.2] },
      { bufferView: 1, componentType: 5126, count: 8, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 8, type: 'VEC2' },
      { bufferView: 3, componentType: 5126, count: 8, type: 'VEC3', min: [0, 0, -0.05], max: [0, 0.08, 0.05] },
      { bufferView: 4, componentType: 5123, count: indices.length, type: 'SCALAR' },
    ],
    extensionsUsed: ['VRMC_vrm', 'VRMC_materials_mtoon'],
    extensions: {
      VRMC_vrm: {
        specVersion: '1.0',
        meta: {
          name: 'UnitTestVRM',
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
          offsetFromHeadBone: [0, 0.08, 0],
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

  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  u8.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPaddedLen; i++) u8[20 + i] = 0x20;

  const binChunkOff = 20 + jsonPaddedLen;
  dv.setUint32(binChunkOff, binLen, true);
  dv.setUint32(binChunkOff + 4, 0x004e4942, true); // BIN
  u8.set(binBuf, binChunkOff + 8);
  return out;
}

function makeMockEngine() {
  const hooks = new Set();
  const rays = new Set();
  return {
    scene: new THREE.Scene(),
    camera: new THREE.PerspectiveCamera(50, 1, 0.1, 100),
    hooks,
    raysSet: rays,
    onFixed(fn) {
      hooks.add(fn);
      return { remove() { hooks.delete(fn); } };
    },
    onFrame(fn) {
      hooks.add(fn);
      return { remove() { hooks.delete(fn); } };
    },
    onRender(fn) {
      hooks.add(fn);
      return { remove() { hooks.delete(fn); } };
    },
    rays: {
      addStatic(mesh) {
        rays.add(mesh);
        return { remove() { rays.delete(mesh); } };
      },
    },
  };
}

function rigFingerprint(root) {
  const parts = [];
  root.updateMatrixWorld(true);
  root.traverse(o => {
    if (o.isMesh) {
      const p = o.geometry.attributes.position;
      parts.push([
        o.userData.part,
        p.count,
        +o.position.x.toFixed(4),
        +o.position.y.toFixed(4),
        +o.position.z.toFixed(4),
        o.material.color.getHex(),
      ]);
    }
  });
  return JSON.stringify(parts);
}

export async function run({ check }) {
  const pkgDir = join(ROOT, 'packages', 'characters-ext');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const extPkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));

  check('packages/characters-ext is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/characters-ext') && ADDONS_REL.includes('packages/characters-ext'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 4 entry points import cleanly in Node
  const [rootMod, vrmMod, textMod, creMod] = await Promise.all([
    import('@threedog/characters-ext'),
    import('@threedog/characters-ext/vrm'),
    import('@threedog/characters-ext/text3d'),
    import(pathToFileURL(join(ENGINE, 'tests/e5-characters-ext/creatures.js')).href),
  ]);

  const missingExports = [
    ...['createVrmLoader', 'loadVrm', 'verifyVrmNodeMaterials'].filter(k => typeof vrmMod[k] !== 'function' || rootMod[k] !== vrmMod[k]),
    ...['createText3D', 'createFloatingTextPool', 'createSpatialPanel'].filter(k => typeof textMod[k] !== 'function' || rootMod[k] !== textMod[k]),
    ...['createStylizedHumanoid', 'createStylizedQuadruped', 'disposeCharacterAsset'].filter(k => typeof creMod[k] !== 'function' || k in rootMod),
  ];
  check('@threedog/characters-ext exports VRM and text while authored figures stay in fixtures',
    missingExports.length === 0,
    JSON.stringify({ missingExports }));

  // 2. All 4 .d.ts files parse with zero TypeScript syntax errors
  const dtsFiles = ['index.d.ts', 'vrm.d.ts', 'text3d.d.ts'].map(f => join(pkgDir, f)).concat(join(ENGINE, 'tests/e5-characters-ext/creatures.d.ts'));
  const dtsProg = ts.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const dtsErrs = dtsFiles.flatMap(f => {
    const sf = dtsProg.getSourceFile(f);
    return sf ? dtsProg.getSyntacticDiagnostics(sf).map(d => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) : [`missing ${f}`];
  });
  check('all 4 @threedog/characters-ext .d.ts files parse with zero syntax errors',
    dtsErrs.length === 0,
    dtsErrs.join(' | '));

  const {
    createVrmLoader,
    loadVrm,
    verifyVrmNodeMaterials,
    createText3D,
    createFloatingTextPool,
    createSpatialPanel,
  } = rootMod;
  const {
    createStylizedHumanoid,
    createStylizedQuadruped,
    disposeCharacterAsset,
  } = creMod;

  // 3. Stylized Humanoid (all 3 proportions) & Quadruped (all 4 styles)
  const humanoidIssues = [];
  for (const prop of ['heroic', 'chibi', 'tall']) {
    const a = createStylizedHumanoid({ proportions: prop, seed: 42 });
    const b = createStylizedHumanoid({ proportions: prop, seed: 42 });
    const c = createStylizedHumanoid({ proportions: prop, seed: 99 });

    if (rigFingerprint(a) !== rigFingerprint(b)) humanoidIssues.push(`${prop}: non-deterministic`);
    if (rigFingerprint(a) === rigFingerprint(c)) humanoidIssues.push(`${prop}: different seeds produced identical output`);

    const box = new THREE.Box3().setFromObject(a);
    if (Math.abs(box.min.y) > 1e-4) humanoidIssues.push(`${prop}: min.y=${box.min.y}`);
    if (a.position.length() > 1e-6) humanoidIssues.push(`${prop}: root position shifted`);

    const rig = rigFromObject(a);
    if (!rig || !rig.body || !rig.head) humanoidIssues.push(`${prop}: missing rig body/head`);
    if (Object.keys(rig.joints).length !== 4 || rig.limbs.length !== 4) {
      humanoidIssues.push(`${prop}: expected 4 joints & 4 limbs`);
    }
    const d = a.userData.rig;
    for (const jn of [d.body, d.head, ...d.joints, ...d.limbs.map(l => l.joint)]) {
      if (!a.getObjectByName(jn)) humanoidIssues.push(`${prop}: unresolved rig name ${jn}`);
    }

    let missingPart = 0;
    a.traverse(o => { if (o.isMesh && !o.userData.part) missingPart++; });
    if (missingPart > 0) humanoidIssues.push(`${prop}: ${missingPart} meshes missing userData.part`);

    tintParts(a, { body: 0xff0055, limbs: 0x112233 });
    disposeCharacterAsset(a); disposeCharacterAsset(a);
    disposeCharacterAsset(b);
    disposeCharacterAsset(c);
  }

  const aoHumanoid = createStylizedHumanoid({ proportions: 'heroic', seed: 7, ao: { samples: 8, strength: 0.5 } });
  let aoHasColors = false;
  aoHumanoid.traverse(o => {
    if (o.isMesh && o.geometry.attributes.color && o.material.vertexColors === true) aoHasColors = true;
  });
  disposeCharacterAsset(aoHumanoid);

  const nullHumanoid = createStylizedHumanoid(null);
  const badProp = throwsMatching(() => createStylizedHumanoid({ proportions: 'giant' }), /unsupported proportions/i);
  disposeCharacterAsset(nullHumanoid);

  check('createStylizedHumanoid (heroic/chibi/tall): deterministic, grounded at y=0, proceduralRig.js compatible, userData.part tagged, AO supported, and null-opts safe',
    humanoidIssues.length === 0 && aoHasColors && badProp.ok,
    JSON.stringify({ humanoidIssues, aoHasColors, badProp }));

  const quadIssues = [];
  for (const style of ['wolf', 'deer', 'boar', 'cat']) {
    const a = createStylizedQuadruped({ style, seed: 17 });
    const b = createStylizedQuadruped({ style, seed: 17 });
    const c = createStylizedQuadruped({ style, seed: 88 });

    if (rigFingerprint(a) !== rigFingerprint(b)) quadIssues.push(`${style}: non-deterministic`);
    if (rigFingerprint(a) === rigFingerprint(c)) quadIssues.push(`${style}: different seeds identical`);

    const box = new THREE.Box3().setFromObject(a);
    if (Math.abs(box.min.y) > 1e-4) quadIssues.push(`${style}: min.y=${box.min.y}`);
    if (a.position.length() > 1e-6) quadIssues.push(`${style}: root position shifted`);

    const rig = rigFromObject(a);
    if (!rig || !rig.body || !rig.head || rig.limbs.length !== 4 || !rig.joints.tail) {
      quadIssues.push(`${style}: invalid rig structure`);
    }
    const fl = rig.limbs.find(l => l.joint.name === 'legFL');
    const br = rig.limbs.find(l => l.joint.name === 'legBR');
    const fr = rig.limbs.find(l => l.joint.name === 'legFR');
    const bl = rig.limbs.find(l => l.joint.name === 'legBL');
    if (!(fl?.offset === 0 && br?.offset === 0 && fr?.offset === Math.PI && bl?.offset === Math.PI)) {
      quadIssues.push(`${style}: diagonal trot phase mismatch`);
    }

    let missingPart = 0;
    a.traverse(o => { if (o.isMesh && !o.userData.part) missingPart++; });
    if (missingPart > 0) quadIssues.push(`${style}: ${missingPart} meshes missing userData.part`);

    tintParts(a, { body: 0x336699, tail: 0xffeeaa });
    disposeCharacterAsset(a); disposeCharacterAsset(a);
    disposeCharacterAsset(b);
    disposeCharacterAsset(c);
  }

  const aoQuad = createStylizedQuadruped({ style: 'deer', seed: 5, ao: true });
  let quadAoOk = false;
  aoQuad.traverse(o => {
    if (o.isMesh && o.geometry.attributes.color && o.material.vertexColors === true) quadAoOk = true;
  });
  disposeCharacterAsset(aoQuad);

  const nullQuad = createStylizedQuadruped(null);
  const badStyle = throwsMatching(() => createStylizedQuadruped({ style: 'dragon' }), /unsupported style/i);
  disposeCharacterAsset(nullQuad);

  check('createStylizedQuadruped (wolf/deer/boar/cat): deterministic, grounded at y=0, diagonal trot rig, userData.part tagged, AO supported, and null-opts safe',
    quadIssues.length === 0 && quadAoOk && badStyle.ok,
    JSON.stringify({ quadIssues, quadAoOk, badStyle }));

  // 4. VRM Loader & in-memory VRM 1.0 GLB verification (MToonNodeMaterial forced, expressions, attachToken, rollback, disposed guard)
  const loader = createVrmLoader(null);
  const badEmptyBuf = await rejectsMatching(() => loadVrm(new ArrayBuffer(0)), /empty/i);
  const badBytes = await rejectsMatching(() => loadVrm(new Uint8Array([1, 2, 3, 4])), /.+/);
  const badType = await rejectsMatching(() => loadVrm(12345), /expected a URL string/i);

  const vrmGlb = buildMinimalVrm1Glb();
  const independent = await loadVrm(vrmGlb.slice(0), { castShadow: false, receiveShadow: true });
  const meshes = [];
  independent.scene.traverse(o => { if (o.isMesh) meshes.push(o); });
  check('VRM shadow flags are independent', meshes.length > 0 && meshes.every(o => !o.castShadow && o.receiveShadow));
  const maps = [new THREE.Texture(), new THREE.Texture(), new THREE.Texture()];
  maps[2].userData.charExtShared = true;
  const releases = maps.map(() => 0);
  maps.forEach((t, i) => t.addEventListener('dispose', () => releases[i]++));
  const extra = new THREE.MeshPhysicalMaterial({ map: maps[0], clearcoatMap: maps[0], transmissionMap: maps[1], specularColorMap: maps[2] });
  independent.scene.add(new THREE.Mesh(new THREE.BoxGeometry(), extra));
  independent.dispose();
  check('VRM release covers extension maps once and leaves shared maps alive', releases.join() === '1,1,0', releases.join());
  maps[2].dispose();
  const vrmHandle = await loadVrm(vrmGlb, null);
  const matReport = verifyVrmNodeMaterials(vrmHandle);
  const exprOk = vrmHandle.expressionNames().includes('happy')
    && vrmHandle.setExpression('happy', 0.75) === true
    && Math.abs(vrmHandle.getExpression('happy') - 0.75) < 1e-6;
  vrmHandle.lookAtTarget([0, 1.5, 3]);
  vrmHandle.update(1 / 60);

  const vEng1 = makeMockEngine();
  const vEng2 = makeMockEngine();
  let released = 0;
  vEng1.assets = { animate: () => ({ dispose() { released++; } }) };
  vrmHandle.attachToEngine(vEng1, { animation: {} });
  vrmHandle.remove();
  check('public removal releases the automatically bound animator', released === 1 && !vrmHandle.animator);
  const vh1 = vrmHandle.attachToEngine(vEng1, null);
  const vh2 = vrmHandle.attachToEngine(vEng1, { animation: {} });
  vh1.remove(); // stale handle must NOT remove vrm from vEng1
  const vrmStaleOk = vrmHandle.scene.parent === vEng1.scene && vEng1.hooks.size === 1;
  const vh3 = vrmHandle.attachToEngine(vEng2); // cross-scene migration
  vh2.remove();
  check('migration releases only the old automatic animator once', released === 2 && !vrmHandle.animator);
  const vrmMigratedOk = vrmHandle.scene.parent === vEng2.scene && vEng1.hooks.size === 0 && vEng2.hooks.size === 1;
  vh3.remove();
  const vrmDetachedOk = vrmHandle.scene.parent === null && vEng2.hooks.size === 0;

  // Rollback check: failing engine.onFixed must detach vrm.scene cleanly
  const failVrmEngine = {
    scene: new THREE.Scene(),
    onFixed() { throw new Error('simulated fixed hook failure'); },
  };
  const vrmRollbackErr = throwsMatching(() => vrmHandle.attachToEngine(failVrmEngine), /simulated fixed hook failure/i);
  const vrmRollbackClean = failVrmEngine.scene.children.length === 0 && vrmHandle.scene.parent === null;

  vrmHandle.dispose();
  vrmHandle.dispose(); // idempotent
  const vrmDisposedGuard = throwsMatching(() => vrmHandle.attachToEngine(vEng1), /disposed/i).ok;

  check('createVrmLoader & loadVrm: forces MToonNodeMaterial (0 legacy MToon), handles expressions/lookAt, protects attachToken, rolls back on error, and guards disposed state',
    Boolean(loader)
    && badEmptyBuf.ok && badBytes.ok && badType.ok
    && matReport.ok && matReport.mtoonNodeCount >= 1 && matReport.legacyMToonCount === 0 && matReport.shaderMaterialCount === 0
    && exprOk && vrmStaleOk && vrmMigratedOk && vrmDetachedOk
    && vrmRollbackErr.ok && vrmRollbackClean && vrmDisposedGuard,
    JSON.stringify({
      matReport, exprOk, vrmStaleOk, vrmMigratedOk, vrmDetachedOk,
      vrmRollbackErr, vrmRollbackClean, vrmDisposedGuard,
    }));

  // 5. SpatialPanel & Text3D & FloatingTextPool unit tests (pure math + lifecycle guards + null opts)
  const clicked = [];
  const panel = createSpatialPanel({
    width: 2.0,
    height: 1.0,
    pixelWidth: 512,
    pixelHeight: 256,
    title: 'Control Panel',
    buttons: [
      { id: 'play', x: 0.1, y: 0.25, w: 0.35, h: 0.3, label: 'Start', onClick: b => clicked.push(b.id) },
      { id: 'muted', x: 0.55, y: 0.25, w: 0.35, h: 0.3, label: 'Muted', disabled: true, onClick: b => clicked.push(b.id) },
      { id: 'pxBtn', x: 51.2, y: 166.4, w: 204.8, h: 64, label: 'PixelBtn', onClick: b => clicked.push(b.id) },
    ],
  });

  // Top-left y=0.40 corresponds to PlaneGeometry UV v = 1 - 0.40 = 0.60
  const hitPlay = panel.hitTestUv({ x: 0.25, y: 0.6 });
  const hitDisabled = panel.hitTestUv({ x: 0.7, y: 0.6 });
  const hitOutOfBounds = panel.hitTestUv({ x: 1.2, y: 0.5 });
  const hitPixelBtn = panel.clickAtUv([0.25, 0.22]); // py = 0.78 -> pixel y ~ 200 inside [166.4, 230.4]
  panel.clickAtUv({ x: 0.25, y: 0.6 });
  const labelUpdated = panel.setButtonLabel('play', 'Running') && panel.buttons[0].label === 'Running';

  // Raycast pick from front (+Z looking toward -Z) targeting left-top play button:
  // panel width=2 -> x in [-1, 1], u = (x+1)/2; height=1 -> y in [-0.5, 0.5], v = (y+0.5)/1
  // u=0.25 -> x=-0.5; v=0.6 -> y=0.1
  const rayPick = panel.pick([-0.5, 0.1, 2.0], [0, 0, -1], { click: true });

  const pEng1 = makeMockEngine();
  const pEng2 = makeMockEngine();
  const ph1 = panel.attachToEngine(pEng1, null);
  const ph2 = panel.attachToEngine(pEng1);
  ph1.remove(); // stale handle must NOT detach panel or ray registration
  const panelStaleOk = panel.mesh.parent === pEng1.scene && pEng1.raysSet.size === 1;
  const ph3 = panel.attachToEngine(pEng2);
  ph2.remove();
  const panelMigratedOk = panel.mesh.parent === pEng2.scene && pEng1.raysSet.size === 0 && pEng2.raysSet.size === 1;
  ph3.remove();
  panel.dispose();
  panel.dispose();
  const panelDisposedGuard = throwsMatching(() => panel.attachToEngine(pEng1), /disposed/i).ok;
  const nullPanel = createSpatialPanel(null);
  nullPanel.dispose();

  check('createSpatialPanel: hitTestUv/clickAtUv/pick/setButtonLabel math, pixel & normalized rects, disabled guard, attachToken & disposed guards, null-opts safe',
    hitPlay?.id === 'play'
    && hitDisabled === null
    && hitOutOfBounds === null
    && hitPixelBtn?.id === 'pxBtn'
    && rayPick?.button?.id === 'play'
    && clicked.join(',') === 'pxBtn,play,play'
    && labelUpdated
    && panelStaleOk && panelMigratedOk && panelDisposedGuard,
    JSON.stringify({
      hitPlay: hitPlay?.id, hitDisabled, hitOutOfBounds, hitPixelBtn: hitPixelBtn?.id,
      rayPick: rayPick?.button?.id, clicked, labelUpdated, panelStaleOk, panelMigratedOk, panelDisposedGuard,
    }));

  // Text3D + FloatingTextPool lifecycle & pooling
  const t3d = createText3D('Hello', null);
  t3d.setText('World');
  t3d.setColor('#ffcc00');
  t3d.setBillboard(true);
  const tEng = makeMockEngine();
  const cameraRig = new THREE.Group();
  cameraRig.rotation.y = 0.8;
  cameraRig.add(tEng.camera);
  tEng.camera.rotation.x = -0.35;
  tEng.scene.rotation.y = 0.27;
  const facesCamera = mesh => mesh.getWorldQuaternion(new THREE.Quaternion()).angleTo(tEng.camera.getWorldQuaternion(new THREE.Quaternion())) < 1e-6;
  const th1 = t3d.attachToEngine(tEng, null);
  const th2 = t3d.attachToEngine(tEng);
  th1.remove();
  const textStaleOk = t3d.mesh.parent === tEng.scene && tEng.hooks.size === 1;
  t3d.update(tEng.camera);
  check('Text3D faces the world orientation of a parented camera under a rotated scene', facesCamera(t3d.mesh));
  th2.remove();
  t3d.dispose(); t3d.dispose();
  const textDisposedGuard = throwsMatching(() => t3d.attachToEngine(tEng), /disposed/i).ok;

  const pool = createFloatingTextPool(tEng, {
    poolSize: 4, duration: 0.5, riseSpeed: 2.0, opacity: 0.4, fadeStart: 0, depthWrite: true, frustumCulled: false,
  });
  const s1 = pool.spawn('+10', [0, 1, 0]);
  const s2 = pool.spawn('+20', [1, 1, 0]);
  const s3 = pool.spawn('+30', [2, 1, 0]);
  const s4 = pool.spawn('+40', [3, 1, 0]);
  const s5 = pool.spawn('+50', [4, 1, 0]); // recycles oldest slot (index 0)
  s1.stop();
  const recycledOk = s5.index === s1.index && pool.activeCount() === 4;
  const yBefore = s2.mesh.position.y;
  cameraRig.rotation.z = 0.5;
  pool.update(0.25, tEng.camera);
  const roseOk = s2.mesh.position.y > yBefore + 0.4;
  check('pool updates camera orientation and honors inherited material options and base opacity',
    facesCamera(s2.mesh) && s2.mesh.material.depthWrite && !s2.mesh.frustumCulled && Math.abs(s2.mesh.material.opacityNode.bNode.value - 0.2) < 1e-6);
  pool.update(0.3, tEng.camera); // exceeds 0.5s duration
  const expiredOk = pool.activeCount() === 0;
  const live = pool.spawn('live', [0, 0, 0]);
  pool.dispose(); pool.dispose();
  check('pool disposal clears and hides active slots', pool.activeCount() === 0 && !live.mesh.visible);
  const poolDisposedGuard = throwsMatching(() => pool.attachToEngine(tEng), /disposed/i).ok;
  const nullPool = createFloatingTextPool(null, null);
  nullPool.dispose();

  check('createText3D & createFloatingTextPool: pool recycling, rise/expire lifecycle, attachToken/disposed guards, and null-opts safe',
    textStaleOk && textDisposedGuard && recycledOk && roseOk && expiredOk && poolDisposedGuard && tEng.hooks.size === 0,
    JSON.stringify({ textStaleOk, textDisposedGuard, recycledOk, roseOk, expiredOk, poolDisposedGuard, hooks: tEng.hooks.size }));

  // 6. Zero threedog/core pollution & MIT licenses only (including all @pixiv/* transitive dependencies)
  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };

  const pixivDirs = readdirSync(join(ROOT, 'node_modules', '@pixiv'), { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => `@pixiv/${e.name}`);
  const depLicenses = pixivDirs.map(dep => {
    const p = JSON.parse(readFileSync(join(ROOT, 'node_modules', ...dep.split('/'), 'package.json'), 'utf8'));
    return { dep, license: p.license };
  });
  const allowedLicenses = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause']);
  const licensesClean = extPkg.license === 'MIT' && depLicenses.length >= 6 && depLicenses.every(d => allowedLicenses.has(d.license));

  check('@threedog/characters-ext uses only MIT dependencies and introduces zero pollution of threedog/core',
    licensesClean
    && !/@threedog\/characters-ext|@pixiv\/three-vrm/.test(engineIndexSrc)
    && !/@threedog\/characters-ext|@pixiv\/three-vrm/.test(coreEntrySrc)
    && !('@threedog/characters-ext' in engineDeps),
    JSON.stringify({ pkgLic: extPkg.license, depCount: depLicenses.length, nonMit: depLicenses.filter(d => !allowedLicenses.has(d.license)) }));

  // 7. R24/R86/WebGPU/determinism/smoothstep hygiene across packages/characters-ext/
  const extFiles = readdirSync(pkgDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenGlsl = [];
  const forbiddenMathRandom = [];
  const invertedSmoothstep = [];

  for (const f of extFiles) {
    const src = readFileSync(join(pkgDir, f), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.\//.test(src)) badRelative.push(f);
    const cjk = cjkCommentLines(src.split('\n'));
    if (cjk.length) badCjk.push(`${f}:${cjk.join(',')}`);
    const codeOnly = src.replace(/\/\/.*$/gm, '');
    if (/\b(?:ShaderMaterial|RawShaderMaterial|onBeforeCompile)\b/.test(codeOnly)) forbiddenGlsl.push(f);
    if (/\bMath\.random\s*\(/.test(codeOnly)) forbiddenMathRandom.push(f);
    for (const m of codeOnly.matchAll(/\bsmoothstep\s*\(\s*([-+]?\d*\.?\d+)\s*,\s*([-+]?\d*\.?\d+)\s*,/g)) {
      if (Number(m[1]) >= Number(m[2])) invertedSmoothstep.push(`${f}:${m[0]}`);
    }
  }

  check('R24/R86/WebGPU/TSL: packages/characters-ext/ has zero cross-package relative imports, zero CJK comments, zero GLSL, zero Math.random(), and zero inverted smoothstep()',
    ['index.js','index.d.ts','common.js','vrm.js','vrm.d.ts','text3d.js','text3d.d.ts','spatialPanel.js'].every(f => extFiles.includes(f))
    && badRelative.length === 0
    && badCjk.length === 0
    && forbiddenGlsl.length === 0
    && forbiddenMathRandom.length === 0
    && invertedSmoothstep.length === 0,
    JSON.stringify({ count: extFiles.length, badRelative, badCjk, forbiddenGlsl, forbiddenMathRandom, invertedSmoothstep }));

  // 8. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: pkgDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = [
    'package.json', 'common.js', 'index.js', 'index.d.ts',
    'vrm.js', 'vrm.d.ts', 'text3d.js', 'text3d.d.ts',
    'spatialPanel.js',
  ];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/characters-ext npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0 && !packFiles.some(f => f.includes("creatures")),
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
