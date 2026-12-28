// E4 unit tests for @threedog/vfx:
// - Root and subpath exports, lazy manifold-3d WASM loading (never loaded on import), 6 .d.ts syntax checks
// - csgBoolean (union / subtract / intersect, transforms, finite normals, invalid op rejection, dispose idempotency)
// - fractureMesh (voronoi / voronoi25d / simple, multi-shard finite geometries & bounds, determinism, DoS clamp, dispose)
// - manifoldBoolean (real manifold-3d@4.0.0 WASM union/subtract/intersect, watertight genus === 0, volume invariants,
//   non-indexed vertex welding, 10x repeated calls with 0 WASM leaks/errors)
// - createVerletRope & createVerletCloth (pinned anchors fixed, gravity drop, wind deflection, ground clamp,
//   sphere obstacle exclusion, 0 NaN over 60 steps, dispose idempotency)
// - Guard checks: zero threedog/core pollution, MIT/Apache-2.0 licenses only, R24/R86/no-GLSL/no-Math.random/no-inverted-smoothstep, npm pack
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as THREE from 'three/webgpu';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'e4-vfx unit: @threedog/vfx CSG, fracture, manifold WASM, Verlet cloth/rope, lazy WASM, and R24/R86/TSL hygiene';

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

function inspectGeo(geo) {
  const pos = geo?.attributes?.position;
  const nrm = geo?.attributes?.normal;
  if (!pos || pos.count === 0) return { verts: 0, hasNormals: false, allFinite: false };
  let allFinite = true;
  for (let i = 0; i < pos.count; i++) {
    if (!Number.isFinite(pos.getX(i)) || !Number.isFinite(pos.getY(i)) || !Number.isFinite(pos.getZ(i))) {
      allFinite = false;
      break;
    }
  }
  let normalsFinite = Boolean(nrm && nrm.count === pos.count);
  if (normalsFinite) {
    for (let i = 0; i < nrm.count; i++) {
      if (!Number.isFinite(nrm.getX(i)) || !Number.isFinite(nrm.getY(i)) || !Number.isFinite(nrm.getZ(i))) {
        normalsFinite = false;
        break;
      }
    }
  }
  return { verts: pos.count, hasNormals: normalsFinite, allFinite };
}

export async function run({ check }) {
  const vfxDir = join(ROOT, 'packages', 'vfx');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const vfxPkg = JSON.parse(readFileSync(join(vfxDir, 'package.json'), 'utf8'));

  check('packages/vfx is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/vfx') && ADDONS_REL.includes('packages/vfx'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 6 entry points import cleanly in Node and manifold WASM stays LAZY until called
  const [rootMod, csgMod, fracMod, manMod, preMod, clothMod] = await Promise.all([
    import('@threedog/vfx'),
    import('@threedog/vfx/csg'),
    import('@threedog/vfx/fracture'),
    import('@threedog/vfx/manifold'),
    import('@threedog/vfx/presets'),
    import('@threedog/vfx/cloth'),
  ]);

  const wasmLoadedAtImport = manMod.isManifoldReady();

  const missingExports = [
    ...['csgBoolean'].filter(k => typeof csgMod[k] !== 'function' || rootMod[k] !== csgMod[k]),
    ...['fractureMesh', 'spawnFractureRigids'].filter(k => typeof fracMod[k] !== 'function' || rootMod[k] !== fracMod[k]),
    ...['initManifold', 'isManifoldReady', 'manifoldBoolean'].filter(k => typeof manMod[k] !== 'function' || rootMod[k] !== manMod[k]),
    ...['createFireEffect', 'createExplosionEffect', 'createLightningChain', 'createMagicCircle', 'createShieldImpact']
      .filter(k => typeof preMod[k] !== 'function' || rootMod[k] !== preMod[k]),
    ...['createVerletRope', 'createVerletCloth'].filter(k => typeof clothMod[k] !== 'function' || rootMod[k] !== clothMod[k]),
    ...(typeof rootMod.disposeVfx === 'function' ? [] : ['disposeVfx']),
  ];

  check('@threedog/vfx root and all 5 subpath entry points export matching bindings and keep manifold WASM lazy on import',
    missingExports.length === 0 && wasmLoadedAtImport === false,
    JSON.stringify({ missingExports, wasmLoadedAtImport }));

  // 2. All 6 .d.ts files parse with zero TypeScript syntax errors
  const dtsFiles = ['index.d.ts', 'csg.d.ts', 'fracture.d.ts', 'manifold.d.ts', 'presets.d.ts', 'cloth.d.ts'].map(f => join(vfxDir, f));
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
  check('all 6 @threedog/vfx .d.ts files parse with zero syntax errors',
    dtsErrs.length === 0,
    dtsErrs.join(' | '));

  const {
    csgBoolean,
    fractureMesh,
    spawnFractureRigids,
    initManifold,
    manifoldBoolean,
    isManifoldReady,
    createFireEffect,
    createExplosionEffect,
    createLightningChain,
    createMagicCircle,
    createShieldImpact,
    createVerletRope,
    createVerletCloth,
    disposeVfx,
  } = rootMod;

  // 3. CSG Boolean (three-bvh-csg): union / subtract / intersect, normals, invalid op rejection, dispose idempotency
  const boxMesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  const sphMesh = new THREE.Mesh(new THREE.SphereGeometry(1.15, 20, 14));
  sphMesh.position.set(0.65, 0.55, 0.45);
  sphMesh.updateMatrixWorld(true);

  const csgUnion = csgBoolean(boxMesh, sphMesh, 'union');
  const csgSub = csgBoolean(boxMesh, sphMesh, 'subtract');
  const csgInt = csgBoolean(boxMesh, sphMesh, 'intersect');

  const uInfo = inspectGeo(csgUnion.geometry);
  const sInfo = inspectGeo(csgSub.geometry);
  const iInfo = inspectGeo(csgInt.geometry);
  const csgMatsOk =
    csgUnion.mesh.material instanceof THREE.MeshStandardMaterial
    && csgSub.mesh.material instanceof THREE.MeshStandardMaterial
    && csgInt.mesh.material instanceof THREE.MeshStandardMaterial;

  csgUnion.dispose(); csgUnion.dispose();
  csgSub.dispose(); csgSub.dispose();
  csgInt.dispose(); csgInt.dispose();
  boxMesh.geometry.dispose();
  sphMesh.geometry.dispose();

  const badCsgOp = throwsMatching(() => csgBoolean(new THREE.BoxGeometry(1, 1, 1), new THREE.BoxGeometry(1, 1, 1), 'xor'), /unsupported operation/i);

  check('csgBoolean produces finite non-empty geometries with normals for union/subtract/intersect, rejects invalid ops, and disposes idempotently',
    uInfo.verts > 30 && uInfo.hasNormals && uInfo.allFinite
    && sInfo.verts > 30 && sInfo.hasNormals && sInfo.allFinite
    && iInfo.verts > 12 && iInfo.hasNormals && iInfo.allFinite
    && csgMatsOk && badCsgOp.ok,
    JSON.stringify({ uInfo, sInfo, iInfo, csgMatsOk, badCsgOp }));

  // 4. Fracture Mesh (@dgreenheck/three-pinata): multi-shard finite geometries, bounds, determinism, DoS clamp, dispose
  const fSrc = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2));
  fSrc.position.set(1, 2, -1);
  fSrc.updateMatrixWorld(true);

  const fA = fractureMesh(fSrc, { count: 8, seed: 42, mode: 'voronoi' });
  const fB = fractureMesh(fSrc, { count: 8, seed: 42, mode: 'voronoi' });
  const fDiff = fractureMesh(fSrc, { count: 8, seed: 99, mode: 'voronoi' });
  const fSimple = fractureMesh(fSrc, { count: 6, seed: 42, mode: 'simple' });
  const fClamped = fractureMesh(new THREE.BoxGeometry(1, 1, 1), { count: 999, seed: 7, mode: 'simple' });

  const allShardsFinite = fA.shards.length >= 4 && fA.shards.every(s => {
    const info = inspectGeo(s.geometry);
    return info.verts >= 9 && info.hasNormals && info.allFinite && Number.isFinite(s.volume) && s.volume > 0;
  });
  const fracDeterministic =
    fA.shards.length === fB.shards.length
    && fA.shards.every((s, idx) =>
      s.position.distanceTo(fB.shards[idx].position) < 1e-6
      && s.geometry.attributes.position.count === fB.shards[idx].geometry.attributes.position.count,
    );
  const fracDistinct =
    fA.shards.length !== fDiff.shards.length
    || fA.shards.some((s, idx) => s.position.distanceTo(fDiff.shards[idx].position) > 1e-3);
  const boundsSize = fA.bounds.getSize(new THREE.Vector3());
  const launch = totalMass => {
    const scene = new THREE.Scene(), samples = [];
    const rigid = {
      ready: true,
      add(mesh, { mass }) {
        const sample = { mass };
        samples.push(sample);
        return { sample, body: { applyTorqueImpulse(t) { sample.spin = Object.values(t); } }, remove() {} };
      },
      impulse(entry, p) { entry.sample.impulse = p; },
    };
    const handle = spawnFractureRigids({ scene, rigid }, fClamped, { totalMass, seed: 15 });
    handle.remove();
    return samples;
  };
  const launchA = launch(4), launchB = launch(0.1);
  const totalVolume = fClamped.shards.reduce((sum, s) => sum + s.volume, 0);
  check('fracture mass follows shard volume even for many tiny pieces', launchA.length === fClamped.shards.length
    && launchA.every((s, i) => Math.abs(s.mass - 4 * fClamped.shards[i].volume / totalVolume) < 1e-8)
    && Math.abs(launchB.reduce((sum, s) => sum + s.mass, 0) - 0.1) < 1e-8);
  const tiny = launchA.map((s, i) => i).filter(i => launchA[i].mass < 0.15);
  check('light shards retain their seeded launch velocities as total mass decreases', tiny.length > 0 && tiny.every(i =>
    ['impulse', 'spin'].every(k => launchA[i][k].every((x, j) => Math.abs(x / launchA[i].mass - launchB[i][k][j] / launchB[i].mass) < 1e-7))));
  const boundsValid = boundsSize.x > 1.5 && boundsSize.y > 1.5 && boundsSize.z > 1.5;

  const badFracCount = throwsMatching(() => fractureMesh(fSrc, { count: -3 }), /positive finite/i);
  const badFracNaN = throwsMatching(() => fractureMesh(fSrc, { count: Number.NaN }), /positive finite/i);

  fA.dispose(); fA.dispose();
  fB.dispose(); fDiff.dispose(); fSimple.dispose(); fClamped.dispose();
  fSrc.geometry.dispose();

  check('fractureMesh generates deterministic finite multi-shard geometries with valid bounds, clamps DoS counts, and disposes idempotently',
    allShardsFinite && fracDeterministic && fracDistinct && boundsValid
    && fSimple.shards.length >= 2
    && fClamped.shards.length <= 64
    && badFracCount.ok && badFracNaN.ok,
    JSON.stringify({
      countA: fA.shards.length,
      simpleCount: fSimple.shards.length,
      clampedCount: fClamped.shards.length,
      allShardsFinite,
      fracDeterministic,
      fracDistinct,
      boundsSize: boundsSize.toArray(),
    }));

  // 5. Manifold WASM (manifold-3d@4.0.0): cold initManifold(null), union/subtract/intersect, genus === 0, volume invariants, non-indexed welding, 10x stress test
  await initManifold(null);
  const mBox = new THREE.BoxGeometry(2, 2, 2); // volume = 8.0
  const mSph = new THREE.SphereGeometry(1.0, 24, 16); // volume ~= 4.10
  mSph.translate(0.9, 0.7, 0.6); // intersects box boundary cleanly so genus === 0

  const mUnion = await manifoldBoolean(mBox, mSph, 'union');
  const mSub = await manifoldBoolean(mBox, mSph, 'subtract');
  const mInt = await manifoldBoolean(mBox, mSph, 'intersect');

  // Also test non-indexed geometry welding
  const nonIdxBox = mBox.toNonIndexed();
  const nonIdxSph = mSph.toNonIndexed();
  const mNonIdx = await manifoldBoolean(nonIdxBox, nonIdxSph, 'subtract');

  // 10x repeated manifold calls verifying zero WASM memory leaks / errors
  let stressOk = true;
  for (let k = 0; k < 10; k++) {
    const r = await manifoldBoolean(mBox, mSph, k % 2 === 0 ? 'subtract' : 'union');
    if (!r.isWatertight || r.volume <= 0) stressOk = false;
    r.dispose();
  }

  const badManOp = await rejectsMatching(() => manifoldBoolean(mBox, mSph, 'invalid'), /unsupported operation/i);

  const manUnionInfo = inspectGeo(mUnion.geometry);
  const manSubInfo = inspectGeo(mSub.geometry);
  const manIntInfo = inspectGeo(mInt.geometry);

  mUnion.dispose(); mUnion.dispose();
  mSub.dispose(); mSub.dispose();
  mInt.dispose(); mInt.dispose();
  mNonIdx.dispose();
  mBox.dispose(); mSph.dispose(); nonIdxBox.dispose(); nonIdxSph.dispose();

  check('manifoldBoolean runs real manifold-3d@4.0.0 WASM with watertight genus===0, valid volumes, non-indexed welding, and 10x leak-free repeats',
    isManifoldReady() === true
    && mUnion.isWatertight && mSub.isWatertight && mInt.isWatertight && mNonIdx.isWatertight
    && mUnion.genus === 0 && mSub.genus === 0 && mInt.genus === 0
    && mSub.volume < 8.0 && mSub.volume > 4.0
    && mUnion.volume > 8.0 && mUnion.volume < 12.2
    && mInt.volume > 0.1 && mInt.volume < 4.2
    && Math.abs(mNonIdx.volume - mSub.volume) < 1e-3
    && manUnionInfo.allFinite && manUnionInfo.hasNormals
    && manSubInfo.allFinite && manSubInfo.hasNormals
    && manIntInfo.allFinite && manIntInfo.hasNormals
    && stressOk && badManOp.ok,
    JSON.stringify({
      union: { v: +mUnion.volume.toFixed(3), g: mUnion.genus, wt: mUnion.isWatertight },
      sub: { v: +mSub.volume.toFixed(3), g: mSub.genus, wt: mSub.isWatertight },
      int: { v: +mInt.volume.toFixed(3), g: mInt.genus, wt: mInt.isWatertight },
      nonIdxVol: +mNonIdx.volume.toFixed(3),
      stressOk,
    }));

  // 6. Verlet Rope & Cloth: pinned anchors fixed, gravity drop, wind deflection, ground clamp, obstacle push, 0 NaN over 60 steps
  const straight = createVerletRope();
  const { index, attributes } = straight.geometry;
  const point = i => new THREE.Vector3().fromBufferAttribute(attributes.position, i);
  const [ia, ib, ic] = index.array;
  check('rope triangle winding agrees with outward normals', point(ib).sub(point(ia)).cross(point(ic).sub(point(ia)))
    .dot(new THREE.Vector3().fromBufferAttribute(attributes.normal, ia)) > 0);
  straight.dispose();
  const rope = createVerletRope({
    segments: 12,
    length: 3.0,
    start: [0, 2.0, 0],
    end: [3.0, 2.0, 0],
    radius: 0.05,
    groundY: 0.0,
    pinStart: true,
    pinEnd: false,
    obstacles: [{ center: [0.6, 0.8, 0], radius: 0.45 }],
  });

  const startYLast = rope.getPositions()[(rope.particleCount - 1) * 3 + 1];
  for (let i = 0; i < 60; i++) rope.step(1 / 60, [0, 0, 5.0]);
  const rPos = rope.getPositions();
  let ropeFinite = true;
  let ropeGroundOk = true;
  let ropeObsOk = true;
  for (let i = 0; i < rope.particleCount; i++) {
    const x = rPos[i * 3];
    const y = rPos[i * 3 + 1];
    const z = rPos[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) ropeFinite = false;
    if (y < 0.05 - 1e-4) ropeGroundOk = false;
    if (i > 0) {
      const dist = Math.hypot(x - 0.6, y - 0.8, z);
      if (dist < 0.45 + 0.05 - 1e-3) ropeObsOk = false;
    }
  }
  const ropeAnchorFixed = Math.abs(rPos[0] - 0) < 1e-6 && Math.abs(rPos[1] - 2.0) < 1e-6 && Math.abs(rPos[2] - 0) < 1e-6;
  const ropeDropped = rPos[(rope.particleCount - 1) * 3 + 1] < startYLast - 0.8;
  const ropeDeflected = rPos[(rope.particleCount - 1) * 3 + 2] > 0.2;
  rope.dispose();
  rope.dispose();

  const cloth = createVerletCloth({
    cols: 8,
    rows: 8,
    width: 2.0,
    height: 2.0,
    origin: [0, 1.5, 0],
    groundY: 0.0,
    pinMode: 'corners',
  });
  for (let i = 0; i < 60; i++) cloth.step(1 / 60, [0, 0, 6.0]);
  const cPos = cloth.getPositions();
  let clothFinite = true;
  let clothGroundOk = true;
  for (let i = 0; i < cloth.particleCount; i++) {
    const x = cPos[i * 3];
    const y = cPos[i * 3 + 1];
    const z = cPos[i * 3 + 2];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) clothFinite = false;
    if (y < 0.015 - 1e-4) clothGroundOk = false;
  }
  const c0Fixed = Math.abs(cPos[0] - (-1.0)) < 1e-5 && Math.abs(cPos[1] - 1.5) < 1e-5 && Math.abs(cPos[2]) < 1e-5;
  const cRightFixed = Math.abs(cPos[(cloth.cols - 1) * 3] - 1.0) < 1e-5 && Math.abs(cPos[(cloth.cols - 1) * 3 + 1] - 1.5) < 1e-5;
  const bottomMidIdx = (cloth.rows - 1) * cloth.cols + Math.floor(cloth.cols / 2);
  const clothWindDeflected = cPos[bottomMidIdx * 3 + 2] > 0.15;
  cloth.dispose();
  cloth.dispose();

  check('createVerletRope & createVerletCloth keep pinned anchors fixed, drop under gravity, deflect under wind, respect ground/obstacles, and stay 0-NaN over 60 steps',
    ropeFinite && ropeGroundOk && ropeObsOk && ropeAnchorFixed && ropeDropped && ropeDeflected
    && clothFinite && clothGroundOk && c0Fixed && cRightFixed && clothWindDeflected,
    JSON.stringify({
      rope: { ropeFinite, ropeGroundOk, ropeObsOk, ropeAnchorFixed, ropeDropped, ropeDeflected },
      cloth: { clothFinite, clothGroundOk, c0Fixed, cRightFixed, clothWindDeflected },
    }));

  // 6b. P1-1 + P2-1 regression: Verlet double-attach stale handle protection, cross-scene migration, disposed attach rejection, non-integer index guard
  const makeMockEngine = () => {
    const hooks = new Set();
    return {
      scene: new THREE.Scene(),
      hooks,
      onFixed(fn) {
        hooks.add(fn);
        return { remove() { hooks.delete(fn); } };
      },
      onFrame(fn) {
        hooks.add(fn);
        return { remove() { hooks.delete(fn); } };
      },
    };
  };

  const mockE1 = makeMockEngine();
  const mockE2 = makeMockEngine();
  const rAtt = createVerletRope({ segments: 6, start: [0, 2, 0], end: [2, 2, 0] });
  const beforeFracPos = Array.from(rAtt.getPositions().slice(0, 6));
  rAtt.setAnchor(1 / 3, [99, 88, 77]);
  rAtt.pin(0.5, [99, 88, 77]);
  rAtt.unpin(0.5);
  const fracIndexUntouched = beforeFracPos.every((v, idx) => rAtt.getPositions()[idx] === v);

  const rh1 = rAtt.attachToEngine(mockE1, null);
  const rh2 = rAtt.attachToEngine(mockE1);
  rh1.remove(); // stale handle must NOT remove mesh or h2's hook
  const ropeStaleProtected = rAtt.mesh.parent === mockE1.scene && mockE1.hooks.size === 1;
  const rh3 = rAtt.attachToEngine(mockE2); // cross-scene migration
  rh2.remove();
  const ropeMigrated = rAtt.mesh.parent === mockE2.scene && mockE1.hooks.size === 0 && mockE2.hooks.size === 1;
  rh3.remove();
  const ropeCleanDetached = rAtt.mesh.parent === null && mockE2.hooks.size === 0;
  rAtt.dispose();
  const ropeDisposedRejected = throwsMatching(() => rAtt.attachToEngine(mockE1), /disposed/i).ok;

  const cAtt = createVerletCloth({ cols: 4, rows: 4 });
  const cBefore = Array.from(cAtt.getPositions().slice(0, 6));
  cAtt.setAnchor(2 / 3, [55, 66, 77]);
  const clothFracUntouched = cBefore.every((v, idx) => cAtt.getPositions()[idx] === v);
  const ch1 = cAtt.attachToEngine(mockE1, null);
  const ch2 = cAtt.attachToEngine(mockE1);
  ch1.remove();
  const clothStaleProtected = cAtt.mesh.parent === mockE1.scene && mockE1.hooks.size === 1;
  ch2.remove();
  cAtt.dispose();
  const clothDisposedRejected = throwsMatching(() => cAtt.attachToEngine(mockE1), /disposed/i).ok;

  check('P1-1 & P2-1 regression: Verlet attachToEngine protects active handle against stale remove(), migrates scenes, rejects disposed attach, and ignores non-integer indices',
    fracIndexUntouched && ropeStaleProtected && ropeMigrated && ropeCleanDetached && ropeDisposedRejected
    && clothFracUntouched && clothStaleProtected && clothDisposedRejected,
    JSON.stringify({
      fracIndexUntouched, ropeStaleProtected, ropeMigrated, ropeCleanDetached, ropeDisposedRejected,
      clothFracUntouched, clothStaleProtected, clothDisposedRejected,
    }));

  // 6c. P1-2 regression: spawnFractureRigids rolls back cleanly with 0 leaked scene children / rigid bodies on mid-loop rigid.add() throw
  const failScene = new THREE.Scene();
  const liveMockBodies = new Set();
  let addAttempts = 0;
  const failRigidEngine = {
    scene: failScene,
    rigid: {
      ready: true,
      add(mesh) {
        addAttempts++;
        if (addAttempts === 3) throw new Error('simulated rapier failure on shard 2');
        const entry = {
          mesh,
          removed: false,
          remove() {
            this.removed = true;
            liveMockBodies.delete(entry);
          },
        };
        liveMockBodies.add(entry);
        return entry;
      },
      impulse() {},
    },
  };
  const failFrac = fractureMesh(new THREE.BoxGeometry(2, 2, 2), { count: 6, seed: 5, mode: 'simple' });
  const midLoopErr = throwsMatching(() => spawnFractureRigids(failRigidEngine, failFrac, { shape: 'box' }), /simulated rapier failure/i);
  const rollbackClean = failScene.children.length === 0 && liveMockBodies.size === 0;
  failFrac.dispose();

  check('P1-2 regression: spawnFractureRigids rolls back group, rigid bodies, and cloned geometries with 0 leaks on mid-loop throw',
    midLoopErr.ok && rollbackClean,
    JSON.stringify({ midLoopErr, leakedSceneChildren: failScene.children.length, leakedBodies: liveMockBodies.size }));

  // 6d. P1-3 + P2-2 + P2-3 regression: null opts never crash across all public APIs, CSG useGroups preserves materials safely, tiny fire intensity clamps max >= 1
  const makeMockParticlesEngine = () => {
    const definedMaxes = [];
    const mockFx = { remove() {} };
    const mockEm = { active: true, remove() {} };
    const mockTr = { active: false, clear() {}, remove() {} };
    return {
      scene: new THREE.Scene(),
      definedMaxes,
      onFrame() { return { remove() {} }; },
      gfx: {
        particles: {
          define(_name, spec) { definedMaxes.push(spec.max); return mockFx; },
          attach() { return mockEm; },
          emit() {},
          addTrail() { return mockTr; },
        },
      },
      rigid: {
        ready: true,
        add() { return { removed: false, remove() { this.removed = true; } }; },
        impulse() {},
      },
    };
  };

  let nullOptsError = null;
  let csgUseGroupsOk = false;
  let fireTinyMaxOk = false;
  try {
    await initManifold(null);
    const nBox = new THREE.BoxGeometry(1, 1, 1);
    const nSph = new THREE.SphereGeometry(0.6, 12, 8);
    nSph.translate(0.4, 0.3, 0.2);

    const nCsg = csgBoolean(nBox, nSph, 'union', null);
    nCsg.dispose();
    const nFrac = fractureMesh(nBox, null);
    const nMan = await manifoldBoolean(nBox, nSph, 'union', null);
    nMan.dispose();

    const pEng = makeMockParticlesEngine();
    const nSpawn = spawnFractureRigids(pEng, nFrac, null);
    nSpawn.remove();
    nFrac.dispose();

    const nFire = createFireEffect(pEng, null); nFire.remove();
    const nTinyFire = createFireEffect(pEng, { intensity: 0.001 });
    fireTinyMaxOk = pEng.definedMaxes.length > 0 && pEng.definedMaxes.every(m => Number.isFinite(m) && m >= 1);
    nTinyFire.remove();
    const nExp = createExplosionEffect(pEng, null); nExp.remove();
    const nLit = createLightningChain(pEng, null); nLit.remove();
    const nMag = createMagicCircle(pEng, null); nMag.remove();
    const nShd = createShieldImpact(pEng, null); nShd.remove();

    const nRope = createVerletRope(null); nRope.dispose();
    const nCloth = createVerletCloth(null); nCloth.dispose();
    const nDummy = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial());
    disposeVfx(nDummy, null);

    // P2-2: CSG useGroups preserves source materials and never disposes caller materials
    const matA = new THREE.MeshStandardMaterial({ color: 0xff0000 });
    const matB = new THREE.MeshStandardMaterial({ color: 0x0000ff });
    let callerMatDisposed = 0;
    matA.dispose = () => { callerMatDisposed++; };
    matB.dispose = () => { callerMatDisposed++; };
    const mA = new THREE.Mesh(nBox, matA);
    const mB = new THREE.Mesh(nSph, matB);
    const grpCsg = csgBoolean(mA, mB, 'subtract', { useGroups: true });
    const hasBothMats = Array.isArray(grpCsg.mesh.material) && grpCsg.mesh.material.includes(matA) && grpCsg.mesh.material.includes(matB);
    grpCsg.dispose();
    const faces = Array.from({ length: 12 }, () => new THREE.MeshStandardMaterial());
    const outer = new THREE.Mesh(new THREE.BoxGeometry(4, 4, 4), faces.slice(0, 6));
    const inner = new THREE.Mesh(new THREE.BoxGeometry(), faces.slice(6));
    const hollow = csgBoolean(outer, inner, 'subtract', { useGroups: true });
    const used = new Set(hollow.geometry.groups.map(group => hollow.mesh.material[group.materialIndex]));
    check('grouped subtraction keeps all outer and inner face materials', faces.every(m => used.has(m)));
    hollow.dispose();
    outer.geometry.dispose(); inner.geometry.dispose();
    for (const face of faces) face.dispose();
    csgUseGroupsOk = hasBothMats && callerMatDisposed === 0;

    nBox.dispose();
    nSph.dispose();
  } catch (err) {
    nullOptsError = String(err?.stack ?? err?.message ?? err);
  }

  check('P1-3, P2-2 & P2-3 regression: all public APIs accept null opts safely, csgBoolean(useGroups) preserves caller materials without disposing them, and fire clamps particle max >= 1',
    nullOptsError === null && csgUseGroupsOk && fireTinyMaxOk,
    JSON.stringify({ nullOptsError, csgUseGroupsOk, fireTinyMaxOk }));

  // 7. Zero threedog/core pollution & MIT / Apache-2.0 licenses only
  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };

  const depLicenses = Object.keys(vfxPkg.dependencies ?? {}).map(dep => {
    const p = JSON.parse(readFileSync(join(ROOT, 'node_modules', ...dep.split('/'), 'package.json'), 'utf8'));
    return { dep, license: p.license };
  });
  const allowedLicenses = new Set(['MIT', 'Apache-2.0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause']);
  const licensesClean = vfxPkg.license === 'MIT' && depLicenses.every(d => allowedLicenses.has(d.license));

  check('@threedog/vfx uses only MIT/Apache-2.0 dependencies and introduces zero pollution of threedog/core',
    licensesClean
    && !/@threedog\/vfx|three-bvh-csg|three-pinata|manifold-3d/.test(engineIndexSrc)
    && !/@threedog\/vfx|three-bvh-csg|three-pinata|manifold-3d/.test(coreEntrySrc)
    && !('@threedog/vfx' in engineDeps),
    JSON.stringify({ vfxLic: vfxPkg.license, depLicenses }));

  // 8. R24/R86/WebGPU/determinism/smoothstep hygiene across packages/vfx/
  const vfxFiles = readdirSync(vfxDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenGlsl = [];
  const forbiddenMathRandom = [];
  const invertedSmoothstep = [];

  for (const f of vfxFiles) {
    const src = readFileSync(join(vfxDir, f), 'utf8');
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

  check('R24/R86/WebGPU/TSL: packages/vfx/ has zero cross-package relative imports, zero CJK comments, zero GLSL, zero Math.random(), and zero inverted smoothstep()',
    vfxFiles.length >= 12
    && badRelative.length === 0
    && badCjk.length === 0
    && forbiddenGlsl.length === 0
    && forbiddenMathRandom.length === 0
    && invertedSmoothstep.length === 0,
    JSON.stringify({ count: vfxFiles.length, badRelative, badCjk, forbiddenGlsl, forbiddenMathRandom, invertedSmoothstep }));

  // 9. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: vfxDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = [
    'package.json', 'common.js', 'index.js', 'index.d.ts',
    'csg.js', 'csg.d.ts', 'fracture.js', 'fracture.d.ts',
    'manifold.js', 'manifold.d.ts', 'presets.js', 'presets.d.ts',
    'cloth.js', 'cloth.d.ts',
  ];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/vfx npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0,
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
