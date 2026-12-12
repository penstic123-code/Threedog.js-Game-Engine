#!/usr/bin/env node
// Regression check for Queue Item 8: getArrayBufferAsync inside an open render pass (MeshletDrawingPipeline._readCounters)
// must route through readBufferAsync so frame 1 does not force flush-open, while pass-outside callers still read back synchronously.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const nativeRoot = resolve(dirname(__filename), '..');

async function runChildPipeline() {
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { Fn, instancedArray, instanceIndex, uint } = await import('three/tsl');
  const { MeshletDrawingPipeline } = await import('three/addons/pipelines/MeshletDrawingPipeline.js');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

  const renderer = new NativeRenderer({ width: 128, height: 128, warp: true });
  renderer.shadowMap.enabled = true;
  await renderer.init();

  try {
    const pipeline = new MeshletDrawingPipeline({ occlusionCulling: false });
    renderer.drawingPipeline = pipeline;

    const scene = new THREE.Scene();

    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(4, 8, 4);
    sun.castShadow = true;
    sun.shadow.autoUpdate = false;
    sun.shadow.mapSize.setScalar(256);
    scene.add(sun);

    const sphere = new THREE.Mesh(
      new THREE.SphereGeometry(1, 24, 16),
      new THREE.MeshStandardNodeMaterial({ color: 0x88aacc, roughness: 0.5 })
    );
    sphere.position.set(0, 1, 0);
    sphere.castShadow = true;
    sphere.receiveShadow = true;
    scene.add(sphere);

    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100);
    camera.position.set(0, 3, 5);
    camera.lookAt(0, 0.5, 0);
    camera.updateMatrixWorld();

    await renderer.compileAsync(scene, camera);

    for (let f = 0; f < 4; f++) {
      renderer.beginFrame();
      renderer.render(scene, camera);
    }

    // Stop calling beginFrame(): the background poll timer must still resolve _readCounters.
    const deadline = Date.now() + 3000;
    while (pipeline.info.clusters === 0 && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 10));
    }
    if (!(pipeline.info.clusters > 0)) {
      throw new Error(`expected pipeline.info.clusters > 0 after counter readback, got ${pipeline.info.clusters}`);
    }

    // Verify pass-outside synchronous getArrayBufferAsync data integrity (both null target and caller-supplied ArrayBuffer).
    const buf = instancedArray(4, 'uint');
    const computeNode = Fn(() => {
      buf.element(instanceIndex).assign(uint(instanceIndex).mul(uint(10)).add(uint(42)));
    })().compute(4);
    renderer.beginFrame();
    renderer.compute(computeNode);

    const ab = await renderer.getArrayBufferAsync(buf.value);
    const got = [...new Uint32Array(ab)];
    const expected = [42, 52, 62, 72];
    if (got.length !== expected.length || got.some((v, i) => v !== expected[i])) {
      throw new Error(`synchronous getArrayBufferAsync(null) mismatch: got [${got.join(', ')}], expected [${expected.join(', ')}]`);
    }

    const target = new ArrayBuffer(16);
    const ret = await renderer.getArrayBufferAsync(buf.value, target);
    if (ret !== target) throw new Error('getArrayBufferAsync(target) did not return the supplied target buffer');
    const gotTarget = [...new Uint32Array(target)];
    if (gotTarget.length !== expected.length || gotTarget.some((v, i) => v !== expected[i])) {
      throw new Error(`synchronous getArrayBufferAsync(target) mismatch: got [${gotTarget.join(', ')}], expected [${expected.join(', ')}]`);
    }

    console.log(`ok   self-contained MeshletDrawingPipeline clusters=${pipeline.info.clusters}, sync-compute=${got.join(',')}`);
  } finally {
    await renderer.dispose();
  }
}

function runTraced(label, scriptArgs) {
  const workDir = join(tmpdir(), `threedog-meshlets-flush-${process.pid}-${Date.now()}`);
  mkdirSync(workDir, { recursive: true });
  const tracePrefix = join(workDir, 'rg-trace');
  try {
    const res = spawnSync(process.execPath, scriptArgs, {
      cwd: nativeRoot,
      env: { ...process.env, THREEDOG_NATIVE_RG_TRACE: tracePrefix },
      encoding: 'utf8',
      timeout: 180000,
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.error) throw res.error;
    if (res.status !== 0) {
      throw new Error(`${label} exited with code ${res.status}`);
    }
    const files = readdirSync(workDir).filter(f => f.startsWith('rg-trace.'));
    if (!files.length) {
      throw new Error(`${label}: no THREEDOG_NATIVE_RG_TRACE file produced`);
    }
    let totalFrames = 0;
    let totalSplits = 0;
    let totalFlushOpen = 0;
    let foundSummary = false;
    for (const f of files) {
      const text = readFileSync(join(workDir, f), 'utf8');
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('flush-open ')) console.error(`[${label}] ${line}`);
        const m = /^summary frames=(\d+) splits=(\d+) flushOpen=(\d+)$/.exec(line);
        if (m) {
          foundSummary = true;
          totalFrames += Number(m[1]);
          totalSplits += Number(m[2]);
          totalFlushOpen += Number(m[3]);
        }
      }
    }
    if (!foundSummary) {
      throw new Error(`${label}: trace file missing summary line`);
    }
    if (!(totalFrames > 0)) {
      throw new Error(`${label}: expected frames > 0, got ${totalFrames}`);
    }
    if (totalFlushOpen !== 0) {
      throw new Error(`${label}: expected flushOpen=0, got ${totalFlushOpen} (frames=${totalFrames}, splits=${totalSplits})`);
    }
    console.log(`ok   ${label}: frames=${totalFrames} splits=${totalSplits} flushOpen=${totalFlushOpen}`);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

if (process.argv.includes('--child-pipeline')) {
  await runChildPipeline();
} else {
  runTraced('meshlets-self-contained', [__filename, '--child-pipeline']);

  if (process.argv.includes('--examples')) {
    const { findLocal } = await import('../tools/local-sources.mjs');
    const examplesDir = findLocal('thirdparty/three-examples', 'webgpu_meshlets_meshes.html');
    if (!examplesDir) {
      throw new Error('thirdparty/three-examples not found in current or sibling worktrees');
    }
    const examples = [
      'webgpu_meshlets_ibl.html',
      'webgpu_meshlets_instanced.html',
      'webgpu_meshlets_materials.html',
      'webgpu_meshlets_meshes.html',
      'webgpu_meshlets_city.html',
    ];
    const tmpOut = join(tmpdir(), `threedog-meshlets-shot-${process.pid}-${Date.now()}`);
    mkdirSync(tmpOut, { recursive: true });
    try {
      for (const name of examples) {
        const htmlPath = join(examplesDir, name);
        if (!existsSync(htmlPath)) throw new Error(`missing example ${htmlPath}`);
        const outPng = join(tmpOut, `${name}.png`);
        runTraced(name, [join(nativeRoot, 'tools/scoreboard-native.mjs'), htmlPath, outPng, '--frames', '5']);
      }
    } finally {
      rmSync(tmpOut, { recursive: true, force: true });
    }
  }
}
