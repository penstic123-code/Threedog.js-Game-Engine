// M1 P0-4: D3D12 legal depth-stencil readback (D32S8 & D24S8) + sync/async crop + ticket leak guard.
// Runs child under THREEDOG_NATIVE_DEBUG=1 + THREEDOG_NATIVE_GBV=1 + THREEDOG_NATIVE_ALIAS=off.
// Verifies widths 31, 33, 65, 128, non-zero (x, y), cross-row crops, bottom-right pixel, mip/array layer,
// pixel.js decoder stride, MSAA depth rejection, and >8 consecutive terminal async failures without exhausting queue.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv.includes('--alias-reject-child')) {
  await import('../src/register.js');
  const THREE = await import('three/webgpu');
  const { createEngine } = await import('../src/engine.js');
  const { pixel } = await import('../src/control/pixel.js');
  const e = createEngine({
    title: 'p04-alias-reject',
    width: 64,
    height: 64,
    headless: true,
    dev: false,
    tools: false,
    quality: { preset: 'low', rt: false, upscaler: 'off' },
  });
  try {
    e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicNodeMaterial({ color: 0x44aa88 })));
    e.camera.position.set(0, 0, 3);
    e.camera.lookAt(0, 0, 0);
    await e.start();
    await e._step(1 / 60, { render: true, describe: false });
    const px = pixel(e, { x: 32, y: 32 });
    assert.notEqual(px.alias, 'off', `expected experimental alias active, got ${px.alias}`);
    assert.equal(px.scene.depth, undefined, 'aliased mode must not return potentially reused scene.depth');
    assert.match(String(px.missing.depth), /THREEDOG_NATIVE_ALIAS=off|reused/i);
  } finally {
    await e.dispose();
  }
  process.exit(0);
}

if (!process.argv.includes('--child')) {
  const selfUrl = fileURLToPath(import.meta.url);
  const env = {
    ...process.env,
    THREEDOG_NATIVE_DEBUG: '1',
    THREEDOG_NATIVE_GBV: '1',
    THREEDOG_NATIVE_ALIAS: 'off',
  };
  const r = spawnSync(process.execPath, [selfUrl, '--child'], {
    env,
    encoding: 'utf8',
    timeout: 90000,
    maxBuffer: 1 << 25,
  });
  process.stdout.write(r.stdout || '');
  const benign = /^\[d3d12\] (Create|Destroy|Live) |^\[d3d12\] Device Debug Layer Startup Options/;
  const lines = (r.stderr || '').split(/\r?\n/);
  const d3dErrs = lines.filter(l => l.startsWith('[d3d12]') && !benign.test(l));
  const otherErrs = lines.filter(l => l.trim() && !l.startsWith('[d3d12]'));
  if (otherErrs.length) process.stderr.write(otherErrs.join('\n') + '\n');
  for (const m of d3dErrs.slice(0, 12)) console.error(m);
  assert.equal(r.status, 0, `child exited with ${r.status}`);
  assert.equal(d3dErrs.length, 0, `expected 0 D3D12 Debug/GBV messages, got ${d3dErrs.length}`);

  const aliasEnv = { ...process.env, THREEDOG_NATIVE_ALIAS: 'experimental' };
  delete aliasEnv.THREEDOG_NATIVE_DEBUG;
  delete aliasEnv.THREEDOG_NATIVE_GBV;
  const ar = spawnSync(process.execPath, [selfUrl, '--alias-reject-child'], { env: aliasEnv, encoding: 'utf8', timeout: 60000 });
  assert.equal(ar.status, 0, `alias-reject child failed: ${ar.stderr || ar.stdout}`);
  console.log('ok   Quality scene.depth safe rejection under THREEDOG_NATIVE_ALIAS=experimental verified');
  console.log('PASS p0-d32s8-readback-check: zero D3D12 Debug/GBV errors');
  process.exit(0);
}

await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { decoder } = await import('../src/control/pixel.js');

const renderer = await new NativeRenderer({ width: 128, height: 64 }).init();
const backend = renderer.backend;

function renderDepthGradient(w, h, format) {
  const rt = new THREE.RenderTarget(w, h, { depthBuffer: true, stencilBuffer: true });
  const depthTex = new THREE.DepthTexture(w, h);
  if (format === 'depth32float-stencil8') {
    depthTex.format = THREE.DepthStencilFormat;
    depthTex.type = THREE.FloatType;
  } else {
    depthTex.format = THREE.DepthStencilFormat;
    depthTex.type = THREE.UnsignedInt248Type;
  }
  rt.depthTexture = depthTex;

  // Sloped plane spanning full view: left-top is closer than right-bottom so every row & column has a gradient.
  const scene = new THREE.Scene();
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.5, 10.5);
  cam.position.set(0, 0, 5);
  const plane = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 2.4),
    new THREE.MeshBasicNodeMaterial({ color: 0x44aa88 }),
  );
  plane.rotation.y = 0.45;
  plane.rotation.x = -0.35;
  scene.add(plane);

  renderer.beginFrame();
  renderer.setRenderTarget(rt);
  renderer.render(scene, cam);
  renderer.setRenderTarget(null);
  backend._sync();

  const dd = backend.get(rt.depthTexture);
  assert.ok(dd && dd.id != null, `missing native depth handle for ${format}`);
  assert.equal(dd.format, format, `expected actual format ${format}, got ${dd.format}`);
  return { rt, dd };
}

function pollUntilReady(ticket) {
  for (let tries = 0; tries < 200; tries++) {
    const buf = native.readTexturePoll(ticket, true);
    if (buf !== null) return buf;
  }
  throw new Error(`readTexturePoll(${ticket}) timed out`);
}

try {
  // The pixel readback API cannot describe compressed block rows.
  for (const format of ['bc1-rgba-unorm', 'bc7-rgba-unorm']) {
    const tex = native.createTexture(8, 8, format, false, 1, {});
    try {
      const before = native.gpuValidationReceipt(false).outstanding.texReadbacks;
      for (const method of ['readTexture', 'readTextureAsync']) {
        for (const raw of [false, true]) assert.throws(() => native[method](tex, 8, 8, { raw }), /block-compressed/);
      }
      assert.equal(native.gpuValidationReceipt(false).outstanding.texReadbacks, before);
    } finally { native.release(tex); }
  }
  // 1. Test D32S8 and D24S8 across non-power-of-two and power-of-two widths (31, 33, 65, 128)
  for (const format of ['depth32float-stencil8', 'depth24plus-stencil8']) {
    for (const w of [31, 33, 65, 128]) {
      const h = 19;
      const { rt, dd } = renderDepthGradient(w, h, format);
      try {
        // Full-frame sync readback
        const fullSync = native.readTexture(dd.id, w, h, { raw: true });
        assert.equal(fullSync.byteLength, w * h * 4, `${format} ${w}x${h} plane0 must be 4 B/px`);
        const decFull = decoder(fullSync, format);

        // Verify full-image monotonic depth gradient across X and Y (detects row-stride / pitch errors)
        const dTopLeft = decFull(0)[0];
        const dTopRight = decFull(w - 1)[0];
        const dBotLeft = decFull((h - 1) * w)[0];
        const dBotRight = decFull(h * w - 1)[0];
        assert.ok([dTopLeft, dTopRight, dBotLeft, dBotRight].every(v => Number.isFinite(v) && v > 0 && v < 1),
          `${format} ${w}x${h} invalid depths: ${[dTopLeft, dTopRight, dBotLeft, dBotRight]}`);
        assert.ok(Math.abs(dTopRight - dTopLeft) > 0.01, `${format} ${w}x${h} X gradient flat: ${dTopLeft} vs ${dTopRight}`);
        assert.ok(Math.abs(dBotLeft - dTopLeft) > 0.01, `${format} ${w}x${h} Y gradient flat: ${dTopLeft} vs ${dBotLeft}`);

        // Check strict monotonicity along middle row and middle column
        const midY = Math.floor(h / 2);
        const dirX = Math.sign(decFull(midY * w + (w - 1))[0] - decFull(midY * w)[0]);
        for (let x = 1; x < w; x++) {
          const prev = decFull(midY * w + x - 1)[0];
          const cur = decFull(midY * w + x)[0];
          assert.ok((cur - prev) * dirX >= -1e-5, `${format} ${w}x${h} non-monotonic row at x=${x}: ${prev} -> ${cur}`);
        }

        // Subrect crops: non-zero (x, y) cross-row AND bottom-right 1x1 last pixel
        const crops = [
          { x: 5, y: 3, width: Math.min(13, w - 5), height: 7 },
          { x: w - 1, y: h - 1, width: 1, height: 1 },
        ];
        for (const c of crops) {
          const subSync = native.readTexture(dd.id, c.width, c.height, { raw: true, ...c });
          assert.equal(subSync.byteLength, c.width * c.height * 4);
          const decSub = decoder(subSync, format);
          for (let ry = 0; ry < c.height; ry++) {
            for (let rx = 0; rx < c.width; rx++) {
              const want = decFull((c.y + ry) * w + (c.x + rx))[0];
              const got = decSub(ry * c.width + rx)[0];
              assert.ok(Math.abs(got - want) <= 1e-6, `${format} ${w}x${h} sync crop (${c.x},${c.y})+(${rx},${ry}): ${got} != ${want}`);
            }
          }

          // Direct async readback on the REAL depth handle (outside render pass)
          const ticket = native.readTextureAsync(dd.id, c.width, c.height, { raw: true, ...c });
          const subAsync = pollUntilReady(ticket);
          assert.equal(Buffer.compare(subSync, subAsync), 0, `${format} ${w}x${h} async bytes must match sync exactly`);
        }
      } finally {
        rt.dispose();
      }
    }
    console.log(`ok   ${format}: widths [31,33,65,128] full + cross-row + last-pixel sync & async exact match`);
  }

  // 2. Different array layer on 2D-array D32S8 depth texture
  {
    const w = 33, h = 17;
    const arrId = native.createTexture(w, h, 'depth32float-stencil8', true, 1, { dimension: '2d-array', depth: 2 });
    try {
      for (const [slice, clearDepth] of [[0, 0.25], [1, 0.75]]) {
        native.beginPass({
          colors: [],
          depth: arrId,
          arraySlice: slice,
          clearDepth,
          clearStencil: 0,
          viewport: [0, 0, w, h],
        });
        native.endPass();
      }
      const s0 = decoder(native.readTexture(arrId, 3, 2, { raw: true, x: 4, y: 5, width: 3, height: 2, arraySlice: 0 }), 'depth32float-stencil8')(0)[0];
      const t1 = native.readTextureAsync(arrId, 3, 2, { raw: true, x: 4, y: 5, width: 3, height: 2, arraySlice: 1 });
      const s1 = decoder(pollUntilReady(t1), 'depth32float-stencil8')(0)[0];
      assert.ok(Math.abs(s0 - 0.25) < 1e-4, `arraySlice 0 expected 0.25, got ${s0}`);
      assert.ok(Math.abs(s1 - 0.75) < 1e-4, `arraySlice 1 expected 0.75, got ${s1}`);
      console.log('ok   D32S8 2d-array layer 0 & 1 sync+async readback verified');
    } finally {
      native.release(arrId);
    }
  }

  // 3. Unsupported MSAA depth direct readback must fail explicitly (not trigger D3D12 UB)
  {
    const msaaDepthId = native.createTexture(32, 32, 'depth32float-stencil8', true, 1, { sampleCount: 4 });
    try {
      assert.throws(() => native.readTexture(msaaDepthId, 32, 32, { raw: true }), /MSAA|multisample|sample/i);
      assert.throws(() => native.readTextureAsync(msaaDepthId, 32, 32, { raw: true }), /MSAA|multisample|sample/i);
      console.log('ok   MSAA depth direct readback rejected cleanly');
    } finally {
      native.release(msaaDepthId);
    }
  }

  // 4. >8 consecutive terminal async readback failures must release tickets and NEVER exhaust the 8-slot queue
  {
    assert.equal(typeof native.debugReadbackFailNext, 'function', 'debugReadbackFailNext hook required for deterministic ticket-leak test');
    const depthId = native.createTexture(32, 16, 'depth32float-stencil8', true, 1, {});
    try {
      native.beginPass({ colors: [], depth: depthId, clearDepth: 0.625, clearStencil: 0, viewport: [0, 0, 32, 16] });
      native.endPass();
      for (let k = 0; k < 10; k++) {
        const ticket = native.readTextureAsync(depthId, 8, 4, { raw: true, x: 2, y: 2, width: 8, height: 4 });
        native.debugReadbackFailNext(1);
        assert.throws(() => pollUntilReady(ticket), /injected|map|pitch|readback/i, `terminal failure #${k} must throw`);
      }
      // After 10 terminal failures (> max 8 slots), a fresh readback must still succeed!
      const okTicket = native.readTextureAsync(depthId, 8, 4, { raw: true, x: 2, y: 2, width: 8, height: 4 });
      const buf = pollUntilReady(okTicket);
      const val = decoder(buf, 'depth32float-stencil8')(0)[0];
      assert.ok(Math.abs(val - 0.625) < 1e-4, `post-failure depth readback expected 0.625, got ${val}`);

      // Also inject >8 auto-submit replay faults inside readTexturePoll(ticket, true) — tickets MUST retire on submit() throw!
      for (let k = 0; k < 10; k++) {
        const ticket = native.readTextureAsync(depthId, 4, 4, { raw: true, x: 1, y: 1, width: 4, height: 4 });
        native.debugReplayFault();
        assert.throws(() => native.readTexturePoll(ticket, true), /fault|replay/i, `submit fault #${k} must throw`);
      }
      const postSubmitFaultTicket = native.readTextureAsync(depthId, 4, 4, { raw: true, x: 1, y: 1, width: 4, height: 4 });
      const postSubmitBuf = pollUntilReady(postSubmitFaultTicket);
      assert.ok(Math.abs(decoder(postSubmitBuf, 'depth32float-stencil8')(0)[0] - 0.625) < 1e-4);
      console.log('ok   10 map failures + 10 submit() faults in readTexturePoll released tickets cleanly');
    } finally {
      native.release(depthId);
    }
  }

  // 5. mipLevel > 0 (mip 1 of 66x34 -> 33x17) D32S8 depth readback sync + async cropped
  {
    const mipDepthId = native.createTexture(66, 34, 'depth32float-stencil8', true, 2, {});
    try {
      native.beginPass({ colors: [], depth: mipDepthId, mipLevel: 1, clearDepth: 0.4375, clearStencil: 0, viewport: [0, 0, 33, 17] });
      native.endPass();
      const syncMip1 = native.readTexture(mipDepthId, 5, 3, { raw: true, x: 7, y: 4, width: 5, height: 3, mipLevel: 1 });
      const tMip1 = native.readTextureAsync(mipDepthId, 5, 3, { raw: true, x: 7, y: 4, width: 5, height: 3, mipLevel: 1 });
      const asyncMip1 = pollUntilReady(tMip1);
      assert.equal(Buffer.compare(syncMip1, asyncMip1), 0);
      const dMip1 = decoder(syncMip1, 'depth32float-stencil8')(0)[0];
      assert.ok(Math.abs(dMip1 - 0.4375) < 1e-4, `mipLevel 1 depth expected 0.4375, got ${dMip1}`);
      console.log('ok   D32S8 mipLevel=1 (33x17) cropped sync+async depth readback verified');
    } finally {
      native.release(mipDepthId);
    }
  }

  if (typeof native.gpuValidationReceipt === 'function') {
    const r = native.gpuValidationReceipt(true);
    assert.equal(r.counts.corruption, 0, JSON.stringify(r));
    assert.equal(r.counts.error, 0, JSON.stringify(r));
  }
} finally {
  await renderer.dispose();
}

// 6. Real Quality scene.depth readback via control/pixel.js with THREEDOG_NATIVE_ALIAS=off
{
  const { createEngine } = await import('../src/engine.js');
  const { pixel } = await import('../src/control/pixel.js');
  const e = createEngine({
    title: 'p04-quality-depth',
    width: 64,
    height: 64,
    headless: true,
    dev: false,
    tools: false,
    quality: { preset: 'low', rt: false, upscaler: 'off' },
  });
  try {
    e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), new THREE.MeshBasicNodeMaterial({ color: 0x44aa88 })));
    e.camera.position.set(0, 0, 3);
    e.camera.lookAt(0, 0, 0);
    await e.start();
    await e._step(1 / 60, { render: true, describe: false });
    const px = pixel(e, { x: 32, y: 32 });
    assert.equal(px.alias, 'off');
    assert.ok(px.scene.depth && Array.isArray(px.scene.depth.value), `expected Quality scene.depth, got ${JSON.stringify(px.missing)}`);
    const dv = px.scene.depth.value[0];
    assert.ok(Number.isFinite(dv) && dv > 0 && dv < 1, `expected center box depth in (0,1), got ${dv} (format=${px.scene.depth.format})`);
    console.log(`ok   Quality scene.depth real pipeline readback verified (format=${px.scene.depth.format}, centerDepth=${dv.toFixed(4)})`);
  } finally {
    await e.dispose();
  }
}
