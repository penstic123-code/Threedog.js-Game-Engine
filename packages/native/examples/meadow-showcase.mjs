// Native host first. Load the optional kits through its Three.js resolver.
// node packages/native/examples/meadow-showcase.mjs [--headless] [--frames 24] [--shot out/meadow-showcase.png] [--framegen]
import { THREE, createEngine, runFrames, untilDisposed } from 'threedog-native';
const { sky, fog } = await import('@threedog/kits/open-world');
const { createTree, createRock, createGrassClump, createFlower, disposeFlora } = await import('@threedog/flora');
const { bloom, vignette } = await import('@threedog/post-effects');
const { drawOnly } = await import('threedog');

const args = process.argv.slice(2);
const has = f => args.includes(f);
const arg = (f, d) => { const i = args.indexOf(f); return i >= 0 ? args[i + 1] : d; };

const headless = has('--headless') || has('--shot');
const wantRt = has('--rt');
const wantFrameGen = has('--framegen') && !headless;
const frames = Number(arg('--frames', headless ? '18' : '0'));
const shot = arg('--shot', null);

const engine = createEngine({
  title: 'Threedog Meadow Showcase',
  width: 1280,
  height: 720,
  headless,
  lights: true,   // low-level createEngine has no implicit sun for sky() to drive
  dev: !headless,
  ...(!headless && { audio: {} }),
  quality: { preset: 'high', rt: wantRt },
  frameGen: wantFrameGen,
});

// 1. Normalized daylight and atmospheric fog
engine.use(sky({ time: '16:20', clouds: { coverage: 0.35 } }));
engine.use(fog({ distance: 140, albedo: 0xe8ddc6, density: 0.008 }));

// 2. Standard material with managed cloud shadows
const heightAt = (x, z) => Math.sin(x * 0.08) * Math.cos(z * 0.08) * 1.4 - 0.004 * (x * x + z * z) * 0.15;
const groundGeo = new THREE.PlaneGeometry(120, 120, 64, 64);
groundGeo.rotateX(-Math.PI / 2);
const pos = groundGeo.attributes.position;
for (let i = 0; i < pos.count; i++) pos.setY(i, heightAt(pos.getX(i), pos.getZ(i)));
groundGeo.computeVertexNormals();
const groundMat = engine.gfx.applyEffects(
  new THREE.MeshStandardNodeMaterial({ name: 'showcase-ground', color: 0x6ea04b, roughness: 0.92, metalness: 0 }),
  { clouds: true },
);
const ground = new THREE.Mesh(groundGeo, groundMat);
ground.name = 'meadow-ground';
ground.receiveShadow = true;
engine.scene.add(ground);

// 3. Procedural flora trees & rocks (@threedog/flora)
for (const [x, z, seed] of [[-12, -16, 11], [14, -18, 22], [-18, -26, 33], [19, -24, 44]]) {
  const tree = createTree({ preset: 'Oak Small', seed });
  tree.position.set(x, heightAt(x, z), z);
  tree.traverse(o => { if (o instanceof THREE.Mesh) { o.castShadow = true; o.receiveShadow = true; } });
  engine.scene.add(tree);
}
for (const [x, z, s] of [[-5, -7, 1.1], [6, -9, 0.85], [3, -13, 1.35]]) {
  const rock = createRock({ seed: Math.round(x * 13 + z * 7), radius: 0.8 * s });
  rock.position.set(x, heightAt(x, z) + 0.25 * s, z);
  rock.castShadow = true; rock.receiveShadow = true;
  engine.scene.add(rock);
}

// 4. The lantern uses a standard surface. Its unlit bulb follows the sky's radiance via TSL.
const lanternMat = new THREE.MeshStandardNodeMaterial({ name: 'hero-lantern', color: 0xd4a56a, roughness: 0.45, metalness: 0.1 });
const postMesh = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.16, 2.2, 12), lanternMat);
postMesh.position.set(0, heightAt(0, -6) + 1.1, -6);
postMesh.castShadow = true; postMesh.receiveShadow = true;
engine.scene.add(postMesh);

const glowMat = new THREE.MeshBasicNodeMaterial({ name: 'lantern-bulb' });
glowMat.colorNode = engine.gfx.sky.radianceColor(0xffd27a, { mode: 'emissive', boost: 1.2 });
const bulb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 16, 12), glowMat);
bulb.position.set(0, heightAt(0, -6) + 2.35, -6);
engine.scene.add(bulb);

// 5. Reuse one clump geometry in a Three.js InstancedMesh.
const clumpMesh = createGrassClump({ seed: 1337, blades: 9, height: 0.45 });
const grassGeo = clumpMesh.geometry.clone();
disposeFlora(clumpMesh);
const grassMat = engine.gfx.applyEffects(
  new THREE.MeshStandardNodeMaterial({ color: 0x73a84f, roughness: 0.88, metalness: 0, side: THREE.DoubleSide, vertexColors: !!grassGeo.attributes.color }),
  { wind: 0.08, clouds: true },
);
const grass = new THREE.InstancedMesh(grassGeo, grassMat, 1200);
grass.receiveShadow = true;
drawOnly(grass);
const dummy = new THREE.Object3D();
for (let i = 0; i < 1200; i++) {
  const a = (i * 2.399963) % (Math.PI * 2), r = Math.sqrt((i + 0.5) / 1200) * 26;
  const x = Math.cos(a) * r, z = Math.sin(a) * r;
  dummy.position.set(x, heightAt(x, z), z);
  dummy.rotation.set(0, a * 3.1, 0);
  dummy.scale.setScalar(0.8 + (i % 7) * 0.08);
  dummy.updateMatrix();
  grass.setMatrixAt(i, dummy.matrix);
}
grass.instanceMatrix.needsUpdate = true;
engine.scene.add(grass);
const flMesh = createFlower({ seed: 1354, petalColor: 0xf7f2d0 });
flMesh.position.set(-2, heightAt(-2, -5), -5);
drawOnly(flMesh);
engine.scene.add(flMesh);
let audioAmb;

// 6. Post-processing chain + optional DLSS FrameGen
engine.gfx.post.add(bloom({ strength: 0.22, threshold: 1.2 }));
engine.gfx.post.add(vignette({ strength: 0.22 }));

engine.camera.position.set(0, heightAt(0, 6) + 3.2, 6);
engine.camera.lookAt(0, heightAt(0, -8) + 1.4, -8);

try {
  await engine.start();
  if (!headless) {
    const { createWeatherAmbience } = await import('@threedog/synth');
    audioAmb = createWeatherAmbience(engine, { bus: 'ambience', wind: 0.25, rain: 0, volume: 0.5, seed: 2026 });
    if (!audioAmb.start()) throw Error('weather ambience failed to start');
  }
  if (wantFrameGen) {
    const fg = engine.frameGen.describe({ probe: true });
    if (fg.supported === true && !fg.requiresRestart) engine.frameGen.enable({ frames: 2 });
    else console.warn('Frame generation unavailable:', fg.reason);
  }
  if (headless || frames > 0) {
    await runFrames(engine, Math.max(frames, 12), { shot });
  } else {
    await untilDisposed(engine);
  }
} finally {
  audioAmb?.dispose();
  await engine.dispose();
}
