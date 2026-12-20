#!/usr/bin/env node
// The engine's default sun (lights on, in the scene from createEngine, before start) casts its cascaded shadow on native's raster path from the first frames.
// The cascades' first build can come from a pass drawn with another camera, before the renderer has drawn engine.camera; the split then has to read that camera
// in the renderer's clip space (render/cascades.tsl.js updateFrustums), or every cascade lands far from the view and the ground shows no shadow.
// Measure: the ground in the box's shadow against a sunlit ground spot, top-down camera; pass when shadow / lit < 0.7 (no shadow reads about 1).
// Usage: node examples/default-sun-shadow-check.mjs
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const W = 320, H = 180;
const engine = createEngine({ title: 'default-sun-shadow', name: 'default-sun-shadow', width: W, height: H, headless: true, urlState: false, quality: { preset: 'high', rt: false, log: false } });
await engine.start();
const fails = [];
try {
  const mat = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.6 });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), mat(0xcccccc));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat(0xaa5533));
  box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
  engine.scene.add(ground, box);
  engine.camera.position.set(0, 14, 0.5); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld(true);
  for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await engine.dev.step(1 / 60);
  for (let i = 0; i < 8; i++) await engine.dev.step(1 / 60);
  const px = p => { const v = p.clone().project(engine.camera); return [Math.round((v.x + 1) / 2 * (W - 1)), Math.round((1 - v.y) / 2 * (H - 1))]; };
  const data = engine.renderer.readPixels();
  const lum = p => {
    const [x, y] = px(p); let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((y + dy) * W + x + dx) * 4; s += data[i] + data[i + 1] + data[i + 2]; }
    return s / 9;
  };
  // the default sun stands at (45, 75, 35): the ray from (-1.6, 0, -1.3) toward it crosses the box's top face, (4, 0, 4) sees the sun
  const shade = lum(new THREE.Vector3(-1.6, 0, -1.3)), lit = lum(new THREE.Vector3(4, 0, 4)), ratio = shade / Math.max(1, lit);
  console.log(`path ${engine.quality.caps.path}, sun in scene ${!!engine.gfx.lights.sun.parent}, cascades ${engine._cascades?.lights?.length ?? 0}, shadow ${shade.toFixed(0)} / lit ${lit.toFixed(0)} = ${ratio.toFixed(2)}`);
  if (engine.quality.caps.path !== 'raster') fails.push(`path is ${engine.quality.caps.path}, not raster`);
  if (engine._cascades?.light !== engine.gfx.lights.sun) fails.push('the engine sun carries no cascades');
  if (!(ratio < 0.7)) fails.push(`no shadow under the box: shadow / lit ${ratio.toFixed(2)} >= 0.7`);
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
