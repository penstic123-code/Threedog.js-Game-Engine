// M1 P0-2: Transient render-target memory aliasing safety isolation, honest violation counting,
// early-replay hazard guard, process-isolated mode checks, and rebuild failure atomicity.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);

if (process.argv.includes('--child')) {
  const scenario = process.argv[process.argv.indexOf('--child') + 1];
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { native } = await import('../src/addon.js');

  const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
  const backend = renderer.backend;
  try {
    renderer.beginFrame();
    const mode = renderer.frame.describe().memory?.aliasMode;
    assert.equal(mode, native.frameStats().memory?.aliasMode, 'frame.describe() aliasMode must match native.frameStats()');
    console.log('ALIAS_MODE ' + mode);

    if (scenario === 'default-safe') {
      assert.equal(mode, 'off', `default aliasMode must be safe isolated "off", got ${mode}`);
      // Build two transient RTs A and B; separate lifetimes for 4 frames, then overlap with early replay on frame 5.
      const rtA = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      const rtB = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      cam.position.z = 0.5;
      const mkScene = color => {
        const s = new THREE.Scene();
        s.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ color })));
        return s;
      };
      const redScene = mkScene(0xff0000);
      const blueScene = mkScene(0x0000ff);
      const sampleA = new THREE.Scene();
      sampleA.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ map: rtA.texture })));
      const outRt = new THREE.RenderTarget(64, 64, { depthBuffer: false });

      for (let f = 0; f < 4; f++) {
        renderer.beginFrame();
        renderer.setRenderTarget(rtA); renderer.render(redScene, cam);
        renderer.setRenderTarget(outRt); renderer.render(sampleA, cam);
        renderer.setRenderTarget(rtB); renderer.render(blueScene, cam);
        renderer.setRenderTarget(null);
      }
      // Frame 5: A writes red -> trigger early replay -> B writes blue -> sample A into outRt
      native.debugEarlyReplayBytes(1);
      const scratchBuf = native.createBuffer(1024, 'structured', 4);
      renderer.beginFrame();
      renderer.setRenderTarget(rtA); renderer.render(redScene, cam);
      native.writeBuffer(scratchBuf, 0, new Uint32Array(256)); // triggers early replay at node end
      renderer.setRenderTarget(rtB); renderer.render(blueScene, cam);
      renderer.setRenderTarget(outRt); renderer.render(sampleA, cam);
      renderer.setRenderTarget(null);
      backend._sync();
      const px = native.readTexture(backend.get(outRt.texture).id, 1, 1, { x: 32, y: 32, width: 1, height: 1 });
      const mem = renderer.frame.describe().memory;
      assert.ok(px[0] > 240 && px[2] < 15, `default safe mode must preserve A=red, got RGBA=${[...px]}`);
      assert.equal(mem.aliasViolations, 0, JSON.stringify(mem));
      assert.equal(mem.transients, 0, 'safe isolated mode must place 0 textures in alias heap');
      native.release(scratchBuf);
      rtA.dispose(); rtB.dispose(); outRt.dispose();
    } else if (scenario === 'experimental-atomic-fail') {
      assert.equal(mode, 'experimental-alias', `expected experimental-alias, got ${mode}`);
      assert.equal(typeof native.debugAliasFailStep, 'function', 'debugAliasFailStep hook required');
      const rtA = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      const rtB = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      const outRt = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      cam.position.z = 0.5;
      const redScene = new THREE.Scene();
      redScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ color: 0xff0000 })));
      const blueScene = new THREE.Scene();
      blueScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ color: 0x0000ff })));
      const sampleA = new THREE.Scene();
      sampleA.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ map: rtA.texture })));

      // First establish a real placed alias heap across 4 normal frames (transients >= 2),
      // THEN introduce a 3rd transient RT rtC with debugAliasFailStep(2) to inject mid-rebuild failure on an active placed heap!
      for (let f = 0; f < 4; f++) {
        renderer.beginFrame();
        renderer.setRenderTarget(rtA); renderer.render(redScene, cam);
        renderer.setRenderTarget(outRt); renderer.render(sampleA, cam);
        renderer.setRenderTarget(rtB); renderer.render(blueScene, cam);
        renderer.setRenderTarget(null);
      }
      renderer.beginFrame();
      assert.ok(renderer.frame.describe().memory.transients >= 2,
        `expected >=2 placed transients before failure injection, got ${JSON.stringify(renderer.frame.describe().memory)}`);

      const rtC = new THREE.RenderTarget(64, 64, { depthBuffer: false });
      native.debugAliasFailStep(2);
      let threwOnRebuild = false;
      for (let f = 0; f < 4; f++) {
        try {
          renderer.beginFrame();
        } catch (err) {
          threwOnRebuild = true;
          assert.match(String(err), /injected|alias|bind|slot/i);
          // After failed rebuild, clear fault and draw normally: old placed textures & descriptors MUST still work!
          native.debugAliasFailStep(0);
          renderer.beginFrame();
        }
        renderer.setRenderTarget(rtA); renderer.render(redScene, cam);
        renderer.setRenderTarget(outRt); renderer.render(sampleA, cam);
        renderer.setRenderTarget(rtB); renderer.render(blueScene, cam);
        renderer.setRenderTarget(rtC); renderer.render(blueScene, cam);
        renderer.setRenderTarget(null);
      }
      backend._sync();
      assert.equal(threwOnRebuild, true, 'injected 2nd-item rebuild failure on placed heap must throw');
      const px = native.readTexture(backend.get(outRt.texture).id, 1, 1, { x: 32, y: 32, width: 1, height: 1 });
      assert.ok(px[0] > 240 && px[2] < 15, `after failed alias rebuild, old texture A must still draw red, got RGBA=${[...px]}`);
      rtA.dispose(); rtB.dispose(); rtC.dispose(); outRt.dispose();
    } else if (scenario === 'experimental-clobber-mode') {
      assert.equal(mode, 'experimental-clobber', `expected experimental-clobber, got ${mode}`);
      const rtA = new THREE.RenderTarget(32, 32, { depthBuffer: false });
      const outRt = new THREE.RenderTarget(32, 32, { depthBuffer: false });
      const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
      cam.position.z = 0.5;
      const greenScene = new THREE.Scene();
      greenScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ color: 0x00ff00 })));
      const sampleA = new THREE.Scene();
      sampleA.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicNodeMaterial({ map: rtA.texture })));
      for (let f = 0; f < 4; f++) {
        renderer.beginFrame();
        renderer.setRenderTarget(rtA); renderer.render(greenScene, cam);
        renderer.setRenderTarget(outRt); renderer.render(sampleA, cam);
        renderer.setRenderTarget(null);
      }
      backend._sync();
      const px = native.readTexture(backend.get(outRt.texture).id, 1, 1, { x: 16, y: 16, width: 1, height: 1 });
      assert.ok(px[1] > 240, `clobber mode rendered green must survive valid lifetime, got RGBA=${[...px]}`);
      rtA.dispose(); outRt.dispose();
    } else if (scenario === 'explicit-off') {
      assert.equal(mode, 'off', `expected off, got ${mode}`);
    } else {
      throw new Error('Unknown scenario: ' + scenario);
    }

    if (typeof native.gpuValidationReceipt === 'function') {
      const r = native.gpuValidationReceipt(true);
      assert.equal(r.counts.corruption, 0, JSON.stringify(r));
      assert.equal(r.counts.error, 0, JSON.stringify(r));
    }
  } finally {
    await renderer.dispose();
  }
  process.exit(0);
}

function runScenario(name, envExtra) {
  const env = { ...process.env };
  delete env.THREEDOG_NATIVE_ALIAS;
  delete env.THREEDOG_NATIVE_DEBUG;
  delete env.THREEDOG_NATIVE_GBV;
  Object.assign(env, envExtra);
  const r = spawnSync(process.execPath, [selfPath, '--child', name], { env, encoding: 'utf8', timeout: 60000 });
  if (r.status !== 0) {
    console.error(`FAIL scenario=${name} status=${r.status}\nSTDOUT:\n${r.stdout}\nSTDERR:\n${r.stderr}`);
    process.exit(1);
  }
  console.log(`ok   p0-alias-overlap scenario=${name}`);
}

runScenario('default-safe', { THREEDOG_NATIVE_DEBUG: '1', THREEDOG_NATIVE_GBV: '1' });
runScenario('explicit-off', { THREEDOG_NATIVE_ALIAS: 'off', THREEDOG_NATIVE_DEBUG: '1,clobber' });
runScenario('experimental-atomic-fail', { THREEDOG_NATIVE_ALIAS: 'experimental', THREEDOG_NATIVE_DEBUG: '1' });
runScenario('experimental-clobber-mode', { THREEDOG_NATIVE_ALIAS: 'experimental', THREEDOG_NATIVE_DEBUG: '1,clobber' });

console.log('PASS p0-alias-overlap-check: default safe isolation, process-isolated env modes, and atomic rebuild rollback all verified');
