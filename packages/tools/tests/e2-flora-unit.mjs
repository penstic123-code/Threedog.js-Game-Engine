// E2 unit tests for @threedog/flora:
// - listTreePresets, createTree (preset string, options, procedural: true, determinism, y ~= 0 grounding, windWeight, attribute parity, AO, Trellis, overrides)
// - createBush, createGrassClump, createFlower, createRock (same-seed determinism, different-seed distinctness, y ~= 0 grounding, windWeight, bakeVertexAO, moss tint, null/NaN option safety)
// - disposeFlora idempotency and shared texture protection
// - zero pollution of packages/engine/index.js & core-entry.js
// - MIT license hygiene, R24 package boundary, R86 pure English comments, zero GLSL / Math.random(), npm pack hygiene
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as THREE from 'three/webgpu';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'e2-flora unit: @threedog/flora trees, bushes, grass, flowers, rocks, AO, wind weights, zero core pollution, MIT license and R24/R86 hygiene';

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

function collectMeshes(obj) {
  const meshes = [];
  obj.traverse(n => {
    if (n.isMesh) meshes.push(n);
  });
  return meshes;
}

function measureObject(obj) {
  const meshes = collectMeshes(obj);
  let verts = 0;
  let minY = Infinity;
  let maxY = -Infinity;
  let allFinite = true;
  let windMin = Infinity;
  let windMax = -Infinity;
  let hasWind = meshes.length > 0;
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let colorCount = 0;

  for (const m of meshes) {
    const pos = m.geometry?.attributes?.position;
    if (!pos || pos.count === 0) {
      allFinite = false;
      continue;
    }
    verts += pos.count;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) allFinite = false;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const w = m.geometry?.attributes?.windWeight;
    if (!w || w.count !== pos.count) {
      hasWind = false;
    } else {
      for (let i = 0; i < w.count; i++) {
        const v = w.getX(i);
        if (!Number.isFinite(v)) allFinite = false;
        if (v < windMin) windMin = v;
        if (v > windMax) windMax = v;
      }
    }
    const c = m.geometry?.attributes?.color;
    if (c && c.count === pos.count) {
      for (let i = 0; i < c.count; i++) {
        const r = c.getX(i);
        const g = c.getY(i);
        const b = c.getZ(i);
        if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) allFinite = false;
        sumR += r;
        sumG += g;
        sumB += b;
        colorCount++;
      }
    }
  }

  return {
    meshCount: meshes.length,
    verts,
    minY,
    maxY,
    allFinite,
    hasWind,
    windMin,
    windMax,
    meanColor: colorCount > 0 ? [sumR / colorCount, sumG / colorCount, sumB / colorCount] : null,
  };
}

function samePositions(a, b) {
  const ma = collectMeshes(a);
  const mb = collectMeshes(b);
  if (ma.length !== mb.length) return false;
  for (let i = 0; i < ma.length; i++) {
    const pa = ma[i].geometry.attributes.position;
    const pb = mb[i].geometry.attributes.position;
    if (pa.count !== pb.count) return false;
    for (let j = 0; j < pa.count; j++) {
      if (pa.getX(j) !== pb.getX(j) || pa.getY(j) !== pb.getY(j) || pa.getZ(j) !== pb.getZ(j)) {
        return false;
      }
    }
  }
  return true;
}

function meanBrightness(meanRgb) {
  if (!meanRgb) return 0;
  return (meanRgb[0] + meanRgb[1] + meanRgb[2]) / 3;
}

export async function run({ check }) {
  const floraDir = join(ROOT, 'packages', 'flora');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const floraPkg = JSON.parse(readFileSync(join(floraDir, 'package.json'), 'utf8'));

  check('packages/flora is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/flora') && ADDONS_REL.includes('packages/flora'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 4 subpaths import cleanly in headless Node and match root barrel
  const [rootMod, treeMod, foliageMod, rockMod] = await Promise.all([
    import('@threedog/flora'),
    import('@threedog/flora/tree'),
    import('@threedog/flora/foliage'),
    import('@threedog/flora/rock'),
  ]);

  const missingExports = [
    ...['listTreePresets', 'createTree'].filter(k => typeof treeMod[k] !== 'function' || rootMod[k] !== treeMod[k]),
    ...['createBush', 'createGrassClump', 'createFlower'].filter(k => typeof foliageMod[k] !== 'function' || rootMod[k] !== foliageMod[k]),
    ...['createRock'].filter(k => typeof rockMod[k] !== 'function' || rootMod[k] !== rockMod[k]),
    ...(typeof rootMod.disposeFlora === 'function' ? [] : ['disposeFlora']),
  ];
  check('@threedog/flora root and all 3 subpath entry points export exact matching bindings',
    missingExports.length === 0 && typeof globalThis.document === 'undefined',
    JSON.stringify({ missingExports, docType: typeof globalThis.document }));

  // TypeScript .d.ts syntax check on all 4 declaration files
  const dtsFiles = ['index.d.ts', 'tree.d.ts', 'foliage.d.ts', 'rock.d.ts'].map(f => join(floraDir, f));
  const dtsProgram = ts.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const dtsSyntaxErrors = dtsFiles.flatMap(f => {
    const sf = dtsProgram.getSourceFile(f);
    return sf ? dtsProgram.getSyntacticDiagnostics(sf).map(d => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) : [`missing ${f}`];
  });
  check('all 4 @threedog/flora .d.ts files parse with zero syntax errors',
    dtsSyntaxErrors.length === 0,
    dtsSyntaxErrors.join(' | '));

  const { listTreePresets, createTree, createBush, createGrassClump, createFlower, createRock, disposeFlora } = rootMod;

  // 2. listTreePresets & createTree
  const presets = listTreePresets();
  const hasCorePresets = ['Oak Medium', 'Pine Small', 'Ash Small', 'Aspen Small', 'Bush 1', 'Trellis'].every(p => presets.includes(p));
  check('listTreePresets() returns sorted non-empty array including core ez-tree presets',
    presets.length >= 16 && hasCorePresets && presets.every((p, i) => i === 0 || presets[i - 1] <= p),
    JSON.stringify({ count: presets.length, sample: presets.slice(0, 6) }));

  const tStr = createTree('Oak Small');
  const tA = createTree({ preset: 'oak-small', seed: 42, scale: 0.1, procedural: true, barkColor: 0x6b4f3a, leafColor: 0x4c8838 });
  const tB = createTree({ preset: 'Oak Small', seed: 42, scale: 0.1, procedural: true, barkColor: 0x6b4f3a, leafColor: 0x4c8838 });
  const tDiff = createTree({ preset: 'Oak Small', seed: 99, scale: 0.1, procedural: true });
  const tAo = createTree({ preset: 'Aspen Small', seed: 11, scale: 0.1, procedural: true, ao: { samples: 8, strength: 0.8 } });
  const tNoAo = createTree({ preset: 'Aspen Small', seed: 11, scale: 0.1, procedural: true, ao: false });
  const tBushPreset = createTree({ preset: 'Bush 1', seed: 7, procedural: true });
  const tTrellis = createTree({ preset: 'Trellis', seed: 5, procedural: true });

  const mStr = measureObject(tStr);
  const mA = measureObject(tA);
  const mBushPreset = measureObject(tBushPreset);
  const mTrellis = measureObject(tTrellis);
  const mAo = measureObject(tAo);
  const mNoAo = measureObject(tNoAo);

  // Attribute parity across child meshes (required so vegetation.define merges without warnings)
  const attrSets = collectMeshes(tA).map(m => Object.keys(m.geometry.attributes).sort().join(','));
  const attrParity = attrSets.length >= 2 && attrSets.every(s => s === attrSets[0]);
  const allStdMats = collectMeshes(tA).every(m => m.material instanceof THREE.MeshStandardMaterial);

  check('createTree builds grounded, deterministic, WebGPU-safe MeshStandardMaterial trees with attribute parity and wind weights',
    tStr.isGroup
    && tStr.userData.floraKind === 'tree'
    && mStr.verts > 500 && mStr.allFinite && Math.abs(mStr.minY) < 1e-4 && mStr.maxY > 1
    && mA.hasWind && mA.windMin >= 0 && mA.windMax <= 1 && mA.windMax > 0.5
    && Math.abs(mBushPreset.minY) < 1e-4
    && mTrellis.meshCount >= 3 && Math.abs(mTrellis.minY) < 1e-4
    && samePositions(tA, tB)
    && !samePositions(tA, tDiff)
    && attrParity
    && allStdMats
    && meanBrightness(mAo.meanColor) < meanBrightness(mNoAo.meanColor) - 0.01
    && throwsMatching(() => createTree('Not A Real Tree'), /unknown tree preset/i).ok
    && throwsMatching(() => createTree({ scale: -1 }), /scale must be/i).ok,
    JSON.stringify({
      mStr: { verts: mStr.verts, minY: mStr.minY, maxY: mStr.maxY },
      mA: { windMin: mA.windMin, windMax: mA.windMax },
      bushPresetMinY: mBushPreset.minY,
      trellisMeshes: mTrellis.meshCount,
      attrSets,
      allStdMats,
      aoDarker: meanBrightness(mAo.meanColor) < meanBrightness(mNoAo.meanColor),
    }));

  // 3. createBush, createGrassClump, createFlower, createRock
  const bush1 = createBush({ seed: 101, radius: 0.9, height: 1.0, clusters: 7 });
  const bush2 = createBush({ seed: 101, radius: 0.9, height: 1.0, clusters: 7 });
  const bushDiff = createBush({ seed: 202, radius: 0.9, height: 1.0, clusters: 7 });
  const bushAo = createBush({ seed: 101, radius: 0.9, height: 1.0, clusters: 7, ao: { samples: 12, strength: 0.85 } });
  const recolored = createBush({ seed: 101, radius: 0.9, height: 1.0, clusters: 7, colorVar: 0, color: 0xff0099 });
  check('palette and variation do not move branches', samePositions(bush1, recolored));
  check('single-color slots have editable material albedo and neutral detail', [tA, recolored].every(group =>
    collectMeshes(group).every(mesh => {
      const c = mesh.geometry.attributes.color;
      for (let i = 0; i < c.count; ++i) if (c.getX(i) !== c.getY(i) || c.getX(i) !== c.getZ(i)) return false;
      return !!mesh.geometry.attributes.windWeight;
    })) && recolored.getObjectByName('foliage').material.color.getHex() === 0xff0099);
  disposeFlora(recolored);
  const mBush1 = measureObject(bush1);
  const mBushAo = measureObject(bushAo);
  const bushAttrSets = collectMeshes(bush1).map(m => Object.keys(m.geometry.attributes).sort().join(','));

  check('createBush is deterministic, grounded at y=0, has windWeight in [0,1], attribute parity, and AO darkening',
    bush1.isGroup && bush1.userData.floraKind === 'bush'
    && mBush1.meshCount === 2 && mBush1.verts > 200 && mBush1.allFinite
    && Math.abs(mBush1.minY) < 1e-4 && mBush1.maxY > 0.5
    && mBush1.hasWind && mBush1.windMin >= 0 && mBush1.windMax <= 1 && mBush1.windMax > 0.5
    && bushAttrSets[0] === bushAttrSets[1]
    && samePositions(bush1, bush2) && !samePositions(bush1, bushDiff)
    && meanBrightness(mBushAo.meanColor) < meanBrightness(mBush1.meanColor) - 0.01,
    JSON.stringify({ mBush1, bushAttrSets, aoB: meanBrightness(mBushAo.meanColor), baseB: meanBrightness(mBush1.meanColor) }));

  const grass1 = createGrassClump({ seed: 33, blades: 20, width: 0.06, height: 0.6, bend: 0.35 });
  const grass2 = createGrassClump({ seed: 33, blades: 20, width: 0.06, height: 0.6, bend: 0.35 });
  const grassDiff = createGrassClump({ seed: 77, blades: 20, width: 0.06, height: 0.6, bend: 0.35 });
  const grassNull = createGrassClump(null);
  const mGrass = measureObject(grass1);

  check('createGrassClump produces a grounded 1-draw-call mesh with curved tapered blades, windWeight [0,1], and deterministic seed',
    grass1.isMesh && grass1.userData.floraKind === 'grass'
    && mGrass.meshCount === 1 && mGrass.verts > 200 && mGrass.allFinite
    && Math.abs(mGrass.minY) < 1e-4 && mGrass.maxY > 0.3
    && mGrass.hasWind && mGrass.windMin === 0 && mGrass.windMax === 1
    && samePositions(grass1, grass2) && !samePositions(grass1, grassDiff)
    && measureObject(grassNull).allFinite,
    JSON.stringify({ mGrass }));

  const flower1 = createFlower({ seed: 55, height: 0.5, petals: 6, count: 3, petalColor: 0xe85d75, centerColor: 0xf4c430 });
  const flower2 = createFlower({ seed: 55, height: 0.5, petals: 6, count: 3, petalColor: 0xe85d75, centerColor: 0xf4c430 });
  const flowerDiff = createFlower({ seed: 88, height: 0.5, petals: 6, count: 3 });
  const mFlower = measureObject(flower1);

  check('createFlower builds a grounded cluster with stem/leaves/petals/disc, windWeight [0,1], and deterministic seed',
    flower1.isGroup && flower1.userData.floraKind === 'flower'
    && mFlower.meshCount === 1 && mFlower.verts > 150 && mFlower.allFinite
    && Math.abs(mFlower.minY) < 1e-4 && mFlower.maxY > 0.3
    && mFlower.hasWind && mFlower.windMin >= 0 && mFlower.windMax === 1
    && samePositions(flower1, flower2) && !samePositions(flower1, flowerDiff),
    JSON.stringify({ mFlower }));

  const rock1 = createRock({ seed: 12, radius: 1.1, detail: 2, flatness: 0.35, angularity: 0.6, color: 0x7a7976, mossAmount: 0 });
  const rock2 = createRock({ seed: 12, radius: 1.1, detail: 2, flatness: 0.35, angularity: 0.6, color: 0x7a7976, mossAmount: 0 });
  const rockDiff = createRock({ seed: 44, radius: 1.1, detail: 2, flatness: 0.35, angularity: 0.6 });
  const rockMoss = createRock({ seed: 12, radius: 1.1, detail: 2, flatness: 0.35, angularity: 0.6, color: 0x7a7976, mossColor: 0x2d8a2e, mossAmount: 0.85 });
  const rockAo = createRock({ seed: 12, radius: 1.1, detail: 2, flatness: 0.35, angularity: 0.6, color: 0x7a7976, mossAmount: 0, ao: { samples: 16, strength: 0.85 } });
  const rockNan = createRock({ radius: Number.NaN, detail: Number.NaN, mossAmount: Number.NaN });
  const mRock = measureObject(rock1);
  const mRockMoss = measureObject(rockMoss);
  const mRockAo = measureObject(rockAo);

  // Mossy rock should have higher green-minus-red channel bias than bare gray rock
  const bareGreenBias = mRock.meanColor[1] - mRock.meanColor[0];
  const mossGreenBias = mRockMoss.meanColor[1] - mRockMoss.meanColor[0];
  check('createRock is deterministic, grounded at y=0, modulates upward moss tint, bakes vertex AO, and guards NaN options',
    rock1.isMesh && rock1.userData.floraKind === 'rock'
    && mRock.meshCount === 1 && mRock.verts > 200 && mRock.allFinite
    && Math.abs(mRock.minY) < 1e-4 && mRock.maxY > 0.5
    && mRock.hasWind && mRock.windMin === 0 && mRock.windMax === 0
    && samePositions(rock1, rock2) && !samePositions(rock1, rockDiff)
    && mossGreenBias > bareGreenBias + 0.02
    && meanBrightness(mRockAo.meanColor) < meanBrightness(mRock.meanColor) - 0.01
    && measureObject(rockNan).allFinite,
    JSON.stringify({ mRock, bareGreenBias, mossGreenBias, aoB: meanBrightness(mRockAo.meanColor), baseB: meanBrightness(mRock.meanColor) }));

  // 4. disposeFlora idempotency, array materials, and floraShared texture protection
  const sharedTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  sharedTex.userData.floraShared = true;
  let sharedDisposed = 0;
  sharedTex.dispose = () => { sharedDisposed++; };

  const ownedTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  let ownedDisposed = 0;
  ownedTex.dispose = () => { ownedDisposed++; };

  const customMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    [
      new THREE.MeshStandardMaterial({ map: sharedTex }),
      new THREE.MeshStandardMaterial({ map: ownedTex }),
    ],
  );
  disposeFlora(null);
  disposeFlora(undefined);
  disposeFlora(customMesh);
  disposeFlora(customMesh); // idempotent second call
  for (const obj of [tStr, tA, tB, tDiff, tAo, tNoAo, tBushPreset, tTrellis, bush1, bush2, bushDiff, bushAo, grass1, grass2, grassDiff, grassNull, flower1, flower2, flowerDiff, rock1, rock2, rockDiff, rockMoss, rockAo, rockNan]) {
    disposeFlora(obj);
    disposeFlora(obj); // repeated call must never throw
  }
  check('disposeFlora handles null, array materials, repeated calls idempotently, disposes owned textures once, and preserves floraShared textures',
    sharedDisposed === 0 && ownedDisposed === 1,
    JSON.stringify({ sharedDisposed, ownedDisposed }));

  // 5. Zero pollution of threedog/core (packages/engine/index.js, core-entry.js, package.json)
  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };
  check('packages/engine/index.js, core-entry.js and engine package.json have zero @threedog/flora or @dgreenheck/ez-tree pollution',
    !/@threedog\/flora|@dgreenheck\/ez-tree/.test(engineIndexSrc)
    && !/@threedog\/flora|@dgreenheck\/ez-tree/.test(coreEntrySrc)
    && !('@threedog/flora' in engineDeps)
    && !('@dgreenheck/ez-tree' in engineDeps),
    JSON.stringify({ engineDeps: Object.keys(engineDeps) }));

  // 6. MIT license & zero GPL runtime dependencies check
  const ezTreePkg = JSON.parse(readFileSync(join(ROOT, 'node_modules', '@dgreenheck', 'ez-tree', 'package.json'), 'utf8'));
  check('@threedog/flora and @dgreenheck/ez-tree are MIT-licensed with zero runtime sub-dependencies',
    floraPkg.license === 'MIT'
    && ezTreePkg.license === 'MIT'
    && Object.keys(ezTreePkg.dependencies ?? {}).length === 0,
    JSON.stringify({ floraLic: floraPkg.license, ezTreeLic: ezTreePkg.license, ezTreeDeps: ezTreePkg.dependencies ?? {} }));

  // 7. R24 package boundary, R86 pure English comments, zero GLSL, zero Math.random()
  const floraFiles = readdirSync(floraDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenGlsl = [];
  const forbiddenMathRandom = [];
  for (const f of floraFiles) {
    const src = readFileSync(join(floraDir, f), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.\//.test(src)) badRelative.push(f);
    const cjk = cjkCommentLines(src.split('\n'));
    if (cjk.length) badCjk.push(`${f}:${cjk.join(',')}`);
    const codeOnly = src.replace(/\/\/.*$/gm, '');
    if (/\b(?:ShaderMaterial|RawShaderMaterial|onBeforeCompile)\b/.test(codeOnly)) forbiddenGlsl.push(f);
    if (/\bMath\.random\s*\(/.test(codeOnly)) forbiddenMathRandom.push(f);
  }
  check('R24/R86/WebGPU/determinism: packages/flora/ has zero cross-package relative imports, zero CJK comments, zero GLSL hooks, and zero Math.random()',
    floraFiles.length >= 8 && badRelative.length === 0 && badCjk.length === 0 && forbiddenGlsl.length === 0 && forbiddenMathRandom.length === 0,
    JSON.stringify({ count: floraFiles.length, badRelative, badCjk, forbiddenGlsl, forbiddenMathRandom }));

  // 8. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: floraDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = ['package.json', 'common.js', 'index.js', 'index.d.ts', 'tree.js', 'tree.d.ts', 'foliage.js', 'foliage.d.ts', 'rock.js', 'rock.d.ts'];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/flora npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0,
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
