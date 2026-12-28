#!/usr/bin/env node
// The engine's default sun (lights on, in the scene from createEngine, before start) casts its cascaded shadow on native's raster path from the first frames.
// The cascades' first build can come from a pass drawn with another camera, before the renderer has drawn engine.camera; the split then has to read that camera
// in the renderer's clip space (render/cascades.tsl.js updateFrustums), or every cascade lands far from the view and the ground shows no shadow.
// Measure: the ground in the box's shadow against a sunlit ground spot, top-down camera; pass when shadow / lit < 0.7 (no shadow reads about 1).
// Usage: node examples/default-sun-shadow-check.mjs [--controls]
import '../src/register.js';
const { runFrames } = await import('../src/scripted.js');
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const controls = process.argv.includes('--controls');
const W = 320, H = 180;
const engine = createEngine({ renderProfile: { lighting: 'default', exposure: 'auto', toneMapping: 'agx' }, title: 'default-sun-shadow', name: 'default-sun-shadow', width: W, height: H, headless: true, urlState: false, quality: { preset: 'high', rt: false, log: false, ...(controls ? { ddgi: false, upscaler: 'off' } : {}) } });
await engine.start();
const fails = [];
try {
  const mat = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.6 });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), mat(0xcccccc));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat(0xaa5533));
  box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
  engine.scene.add(ground, box);
  engine.camera.position.set(0, 14, 0.5); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld(true);
  for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await runFrames(engine, 1);
  for (let i = 0; i < 8; i++) await runFrames(engine, 1);
  const px = p => { const v = p.clone().project(engine.camera); return [Math.round((v.x + 1) / 2 * (W - 1)), Math.round((1 - v.y) / 2 * (H - 1))]; };
  let data = engine.renderer.readPixels();
  const lum = p => {
    const [x, y] = px(p); let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((y + dy) * W + x + dx) * 4; s += data[i] + data[i + 1] + data[i + 2]; }
    return s / 9;
  };
  // the default sun stands at (45, 75, 35): the ray from (-1.6, 0, -1.3) toward it crosses the box's top face, (4, 0, 4) sees the sun
  const shade = lum(new THREE.Vector3(-1.6, 0, -1.3)), lit = lum(new THREE.Vector3(4, 0, 4)), ratio = shade / lit;
  if (!(Number.isFinite(lit) && lit > 0)) fails.push('empty sunlit reference');
  console.log(`path ${engine.quality.caps.path}, sun in scene ${!!engine.gfx.lights.sun.parent}, cascades ${engine._cascades?.lights?.length ?? 0}, shadow ${shade.toFixed(0)} / lit ${lit.toFixed(0)} = ${ratio.toFixed(2)}`);
  if (engine.quality.caps.path !== 'raster') fails.push(`path is ${engine.quality.caps.path}, not raster`);
  if (engine._cascades?.light !== engine.gfx.lights.sun) fails.push('the engine sun carries no cascades');
  if (!(ratio < 0.7)) fails.push(`no shadow under the box: shadow / lit ${ratio.toFixed(2)} >= 0.7`);
  if (controls) {
    // Same camera, geometry and tone curve. Change just one input between captures.
    const meter = engine.gfx.post.byRole('exposure', 'autoExposure')[0];
    const original = ground.material, fill = engine.scene.environmentIntensity;
    const basic = new THREE.MeshBasicMaterial({ color: original.color });
    const measure = async (label, frames = 10) => {
      for (let i = 0; i < frames; i++) await runFrames(engine, 1);
      data = engine.renderer.readPixels();
      const a = lum(new THREE.Vector3(-1.6, 0, -1.3)) / 3;
      const b = lum(new THREE.Vector3(4, 0, 4)) / 3;
      console.log(label, a, b, 'exposure', await engine.quality.readExposure());
      if (!(Number.isFinite(b) && b > 0)) throw Error(label + ': empty sunlit reference');
      return a / b;
    };
    try {
      await measure('auto');
      meter.enabled = false;
      const unity = await measure('unity');
      // Same geometry, shader and shadow override, different opacity uniforms.
      // Neither the first caster nor its neighbour may supply the other's mask.
      const peerMat = box.material.clone(), peer = new THREE.Mesh(box.geometry, peerMat);
      peer.position.set(4, 1, 0); peer.castShadow = true; engine.scene.add(peer);
      const peerShade = () => lum(new THREE.Vector3(2.4, 0, -1.3)) / lum(new THREE.Vector3(4, 0, 4));
      const records = engine.renderer.records, replay = records.enabled;
      const { decoder } = await import('../src/control/pixel.js');
      const depthAt = (pass, box) => {
        const backend = engine.renderer.backend, td = backend.get(pass.renderTarget.depthTexture);
        const p = box.position.clone().project(engine.camera);
        const x = Math.floor((p.x + 1) * .5 * td.width), y = Math.floor((1 - p.y) * .5 * td.height);
        const raw = backend.native.readTexture(td.id, 1, 1, { raw: true, x, y, width: 1, height: 1 });
        return decoder(raw, td.format)(0)[0];
      };
      const before = box.onBeforeRender;
      try {
        box.material.alphaTest = peerMat.alphaTest = 0.5;
        box.material.opacity = 0.49; peerMat.opacity = 0.51;
        const hole = await measure('cutout-hole', 5), peerSolid = peerShade();
        box.material.opacity = 0.5;
        const edge = await measure('cutout-equal', 2);
        box.material.opacity = 0.51; peerMat.opacity = 0.49;
        const solid = await measure('cutout-solid', 3), peerHole = peerShade();
        if (!(hole > 0.9 && edge > 0.9 && solid < 0.8 && peerSolid < 0.8 && peerHole > 0.9))
          fails.push('shadow coverage lost the cutoff or shared opacity across source materials');
        // Replay from a legitimately shared source writes native uniforms only.
        // Restoring the earlier JS value while disabling replay must still upload it.
        peer.material = box.material; box.material.opacity = 0.49;
        await measure('shared-hole', 4);
        box.material.opacity = 0.51;
        const both = await measure('shared-solid', 3), peerBoth = peerShade();
        records.enabled = false; box.material.opacity = 0.49;
        const restored = await measure('shared-restored', 2);
        if (!(both < 0.8 && peerBoth < 0.8 && restored > 0.9 && peerShade() > 0.9))
          fails.push('shadow coverage failed to recover when disabling replay');
        // Two draws of the very same source can choose opposite coverage in
        // onBeforeRender. Compare both depths with the real floor / box, then swap.
        const main = engine.quality.scenePass, guide = engine.quality._aoPrePass;
        const floor = [box, peer].map(o => depthAt(main, o));
        records.enabled = replay;
        const checkDepth = (label, first, second) => {
          for (const [i, o] of [box, peer].entries()) {
            const sceneDepth = depthAt(main, o), guideDepth = depthAt(guide, o);
            const solid = i === 0 ? first : second;
            if (!(Math.abs(sceneDepth - guideDepth) < 1e-6 && (Math.abs(sceneDepth - floor[i]) > 1e-6) === solid))
              fails.push(`${label} ${i} expected solid=${solid}, scene=${sceneDepth} guide=${guideDepth} floor=${floor[i]}`);
          }
        };
        for (const firstSolid of [false, true]) {
          box.onBeforeRender = () => { box.material.opacity = firstSolid ? .51 : .49; };
          peer.onBeforeRender = () => { peer.material.opacity = firstSolid ? .49 : .51; };
          await measure('callback-cutout-' + firstSolid, 2);
          checkDepth('callback cutout', firstSolid, !firstSolid);
        }
        // The same transparent map is consulted by materialColor and intentionally
        // ignored by a constant colorNode. Change the binding without a recompile.
        const tsl = await import('three/tsl');
        const maps = [0, 255].map(alpha => new THREE.DataTexture(new Uint8Array([255,255,255,alpha]), 1, 1));
        for (const map of maps) map.needsUpdate = true;
        const saved = box.material;
        const mapped = new THREE.MeshStandardNodeMaterial({ map: maps[0], alphaTest: .5 });
        const plain = new THREE.MeshBasicNodeMaterial({ map: maps[0], alphaTest: .5 });
        mapped.colorNode = tsl.materialColor;
        plain.colorNode = tsl.vec4(1);
        try {
          box.onBeforeRender = peer.onBeforeRender = before;
          box.castShadow = peer.castShadow = false;
          box.material = mapped; peer.material = plain;
          for (const i of [0, 1, 0]) {
            mapped.map = maps[i];
            await measure('tsl-map-' + i, 2);
            checkDepth('TSL materialColor', !!i, true);
          }
          mapped.alphaTest = 0;
          mapped.colorNode = null;
          mapped.maskNode = tsl.materialColor.a.greaterThan(.5);
          mapped.needsUpdate = true;
          await measure('tsl-mask', 2);
          checkDepth('TSL mask', false, true);
        } finally {
          box.castShadow = peer.castShadow = true;
          box.material = peer.material = saved;
          mapped.dispose(); plain.dispose();
          for (const map of maps) map.dispose();
        }
      } finally {
        box.onBeforeRender = before;
        records.enabled = replay; peer.removeFromParent(); peerMat.dispose();
        box.material.alphaTest = 0; box.material.opacity = 1;
      }
      const styled = engine.gfx.terms.overrideDiffuseResponse({
        surface: ({ albedo, visibility, cosine }) => albedo.mul(visibility.mul(cosine).add(0.015)),
      }, { mesh: ground });
      const paint = await measure('paint', 3);
      box.position.x += 6;
      const clear = await measure('paint-moved', 1);
      box.position.x -= 6;
      styled.remove();
      const reset = await measure('paint-reset', 3);
      if (!(paint < .45 && clear > .9 && Math.abs(reset - unity) < .03 && ground.material === original))
        fails.push('custom paint lost sun visibility or did not restore source');
      // The old shadow footprint must clear on the very next frame, with
      // no scene reset, camera motion, recompilation request or exposure change.
      const sun = engine.gfx.lights.sun;
      const origin = box.position.clone(), direction = sun.position.clone();
      try {
        box.position.x += 6;
        const movedBox = await measure('moved-caster', 1);
        box.position.copy(origin);
        const boxBack = await measure('restored-caster', 1);
        sun.position.x *= -1;
        const movedSun = await measure('moved-light', 1);
        sun.position.copy(direction);
        const sunBack = await measure('restored-light', 1);
        if (!(movedBox > 0.9 && movedSun > 0.9 &&
            Math.abs(boxBack - unity) < 0.03 && Math.abs(sunBack - unity) < 0.03))
          fails.push('dynamic shadows did not follow the caster or sun within one frame');
      } finally {
        box.position.copy(origin);
        sun.position.copy(direction);
      }
      engine.scene.environmentIntensity = fill / 2;
      const half = await measure('half-fill');
      engine.scene.environmentIntensity = fill;
      ground.material = basic;
      const flat = await measure('basic');
      ground.material = original;
      const restored = await measure('restored');
      if (!(unity < 0.8 && half < unity && Math.abs(flat - 1) < 0.05 && Math.abs(restored - unity) < 0.03))
        fails.push('lighting controls: unexpected shadow response or failed restoration');
    } finally {
      ground.material = original;
      engine.scene.environmentIntensity = fill;
      meter.enabled = true;
      basic.dispose();
    }
  }
  // The native fallback takes a plain game sun, but leaves a custom projection alone.
  engine.gfx.lights.sun.removeFromParent();
  const own = new THREE.DirectionalLight();
  own.castShadow = true;
  own.position.set(4, 8, 3);
  engine.scene.add(own, own.target);
  engine.gfx.shadows._beforeCompile();
  if (engine._cascades?.light !== own) fails.push('plain game sun lost its default cascades');
  const c = own.shadow.camera;
  Object.assign(c, { left: -4, right: 4, bottom: -3, top: 3 });
  engine.gfx.shadows._beforeCompile();
  if (engine._cascades || c.left !== -4 || c.top !== 3) fails.push('authored projection overwritten');
  const manual = engine.gfx.shadows.add({ kind: 'cascades', light: own, maxFar: 20 });
  if (engine._cascades?.light !== own) fails.push('explicit cascades ignored');
  manual.remove();
  if (c.left !== -4 || c.top !== 3) fails.push('manual removal lost projection');
} finally { await engine.dispose(); }
console.log(fails.length ? `FAIL\n${fails.join('\n')}` : 'default-sun-shadow-check: ok');
process.exit(fails.length ? 1 : 0);
