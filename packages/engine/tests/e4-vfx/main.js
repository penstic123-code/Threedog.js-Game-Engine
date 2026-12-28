// Dual-backend (WebGPU + WebGL2) runtime, pixel, Rapier physics, and cleanup leak harness for @threedog/vfx.
// Exercises CSG boolean mesh, fractured shards spawned into real engine.rigid, all 5 TSL VFX presets on
// engine.gfx.particles + addTrail, and Verlet cloth/rope attached via engine.onFixed.
import * as THREE from 'three/webgpu';
import { createEngine, colliders, particles, rigid } from 'threedog';
import {
  csgBoolean,
  fractureMesh,
  spawnFractureRigids,
  isManifoldReady,
  manifoldBoolean,
  createFireEffect,
  createExplosionEffect,
  createLightningChain,
  createMagicCircle,
  createShieldImpact,
  createVerletCloth,
  createVerletRope,
} from '@threedog/vfx';

const hostEngine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e4-vfx-host',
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
  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  const lums = [];

  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * width + x) * 4;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];
      const dist = Math.abs(r - bgRgb[0]) + Math.abs(g - bgRgb[1]) + Math.abs(b - bgRgb[2]);
      total++;
      if (dist > 22) {
        fgCount++;
        sumR += r;
        sumG += g;
        sumB += b;
        lums.push(0.2126 * r + 0.7152 * g + 0.0722 * b);
      }
    }
  }

  const meanLum = lums.length ? lums.reduce((a, b) => a + b, 0) / lums.length : 0;
  const variance = lums.length ? lums.reduce((a, v) => a + (v - meanLum) ** 2, 0) / lums.length : 0;
  return {
    fgPct: +((100 * fgCount) / Math.max(total, 1)).toFixed(2),
    fgCount,
    meanRgb: fgCount > 0 ? [+(sumR / fgCount).toFixed(1), +(sumG / fgCount).toFixed(1), +(sumB / fgCount).toFixed(1)] : [0, 0, 0],
    std: +Math.sqrt(variance).toFixed(2),
  };
}

/**
 * Render all visual @threedog/vfx systems in a 4x2 orthographic showcase grid:
 * Row 0: [0,0] CSG Boolean  [1,0] Fire Preset      [2,0] Explosion + Trails  [3,0] Lightning Chain
 * Row 1: [0,1] Magic Circle [1,1] Shield Impact    [2,1] Verlet Cloth      [3,1] Verlet Rope
 * Also verifies zero leaked particle effects/emitters/trails/scene children after remove()/dispose().
 */
async function runVfxShowcaseSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e4-showcase-${mode}`, 640, 320);
  const handles = [];
  try {
    E.use(particles());
    E.scene.background = new THREE.Color(0x090d18);
    E.camera = new THREE.OrthographicCamera(-8, 8, 4, -4, 0.1, 100);
    E.camera.position.set(0, 0.6, 18);
    E.camera.lookAt(0, 0, 0);

    const sun = new THREE.DirectionalLight(0xfff4e0, 2.8);
    sun.position.set(8, 12, 14);
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x353238, 1.1);
    E.scene.add(sun, hemi);

    const baseChildren = E.scene.children.length;

    // [0, 0] CSG Boolean (box - sphere)
    const box = new THREE.Mesh(new THREE.BoxGeometry(2.1, 2.1, 2.1));
    const sph = new THREE.Mesh(new THREE.SphereGeometry(1.3, 20, 14));
    sph.position.set(0.7, 0.65, 0.7);
    sph.updateMatrixWorld(true);
    const csgRes = csgBoolean(box, sph, 'subtract', { center: true });
    box.geometry.dispose();
    sph.geometry.dispose();
    csgRes.mesh.position.set(-6, 2, 0);
    csgRes.mesh.rotation.set(0.35, -0.5, 0);
    E.scene.add(csgRes.mesh);
    handles.push(csgRes);

    // [1, 0] Fire Preset (engine.gfx.particles + TSL core)
    const fire = createFireEffect(E, { position: [-2, 1.1, 0], scale: 1.35, intensity: 1.2 });
    handles.push(fire);

    // [2, 0] Explosion Preset (engine.gfx.particles + addTrail + TSL shockwave)
    const explosion = createExplosionEffect(E, { position: [2, 2.0, 0], scale: 1.05, seed: 7 });
    explosion.group.rotation.x = 0.65;
    handles.push(explosion);

    // [3, 0] Lightning Chain Preset
    const lightning = createLightningChain(E, {
      start: [4.6, 1.0, 0],
      end: [7.4, 3.0, 0],
      width: 0.28,
      jitter: 0.45,
      seed: 11,
    });
    handles.push(lightning);

    // [0, 1] Magic Circle Preset (tilted toward camera so orthographic front view sees full disc)
    const magic = createMagicCircle(E, { position: [-6, -2, 0], radius: 1.55, color: 0x3ae2ff, accentColor: 0xc26eff });
    magic.group.rotation.x = 1.25;
    handles.push(magic);

    // [1, 1] Shield Impact Preset
    const shield = createShieldImpact(E, { position: [-2, -2, 0], radius: 1.35, color: 0x2ec8ff, hitColor: 0xffffff });
    handles.push(shield);

    // [2, 1] Verlet Cloth
    const cloth = createVerletCloth({
      cols: 10,
      rows: 8,
      width: 2.5,
      height: 2.2,
      origin: [2, -0.9, 0],
      groundY: -3.5,
      pinMode: 'corners',
      color: 0xd94436,
    });
    const clothAttach = cloth.attachToEngine(E, { wind: [2.5, 0.5, 6.0] });
    handles.push(clothAttach, cloth);

    // [3, 1] Verlet Rope
    const rope = createVerletRope({
      segments: 14,
      length: 2.8,
      start: [4.8, -0.9, 0],
      end: [7.2, -0.9, 0],
      radius: 0.14,
      groundY: -3.5,
      pinStart: true,
      pinEnd: true,
      color: 0xe6b85c,
    });
    const ropeAttach = rope.attachToEngine(E, { wind: [0, 0, 3.0] });
    handles.push(ropeAttach, rope);

    await E.start();
    E.dev.halt();

    // Trigger dynamic effects
    explosion.trigger([2, 2.0, 0]);
    lightning.setEndpoints([4.6, 1.0, 0], [7.4, 3.1, 0]);
    lightning.pulse(1.8);
    shield.triggerHit([0.25, 0.2, 0.95], 1.4);

    for (let i = 0; i < 12; i++) {
      E.dev.step(1 / 60, { describe: false });
    }

    const activeParticles = E.gfx.particles.count();
    const activeTrails = E.gfx.particles.trails.size;
    const frame = await E.dev.pixels();
    const backend = E.describe('renderer').renderer.backend;
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];

    const stats = {
      csg: cellStats(frame.data, frame.width, frame.height, 4, 2, 0, 0, bgRgb),
      fire: cellStats(frame.data, frame.width, frame.height, 4, 2, 1, 0, bgRgb),
      explosion: cellStats(frame.data, frame.width, frame.height, 4, 2, 2, 0, bgRgb),
      lightning: cellStats(frame.data, frame.width, frame.height, 4, 2, 3, 0, bgRgb),
      magic: cellStats(frame.data, frame.width, frame.height, 4, 2, 0, 1, bgRgb),
      shield: cellStats(frame.data, frame.width, frame.height, 4, 2, 1, 1, bgRgb),
      cloth: cellStats(frame.data, frame.width, frame.height, 4, 2, 2, 1, bgRgb),
      rope: cellStats(frame.data, frame.width, frame.height, 4, 2, 3, 1, bgRgb),
    };

    // Idempotent double remove/dispose cleanup verification
    for (const h of handles) {
      if (typeof h.remove === 'function') { h.remove(); h.remove(); }
      if (typeof h.dispose === 'function') { h.dispose(); h.dispose(); }
    }
    handles.length = 0;

    const afterCleanup = {
      effects: E.gfx.particles.effects.size,
      emitters: E.gfx.particles.emitters.size,
      trails: E.gfx.particles.trails.size,
      leakedSceneChildren: E.scene.children.length - baseChildren,
    };

    return { ok: true, mode, backend, activeParticles, activeTrails, stats, afterCleanup };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    for (const h of handles) {
      if (typeof h.remove === 'function') h.remove();
      if (typeof h.dispose === 'function') h.dispose();
    }
    E.dispose();
    canvas.remove();
  }
}

/**
 * Verify fractureMesh + spawnFractureRigids integrated with real Rapier physics (engine.rigid):
 * shards spawn as dynamic rigid bodies, scatter under outward impulse & gravity over 30 fixed steps,
 * render distinct pixels, and leave 0 leaked bodies / scene objects after idempotent remove().
 */
async function runFractureRigidSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e4-fracture-${mode}`, 320, 240);
  let frac = null;
  let spawned = null;
  try {
    E.use(colliders());
    E.use(rigid({ fallbackFloor: true }));
    E.scene.background = new THREE.Color(0x0f1829);

    const sun = new THREE.DirectionalLight(0xfff4df, 2.6);
    sun.position.set(10, 14, 12);
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x3b3a36, 1.0);
    E.scene.add(sun, hemi);

    E.camera = new THREE.PerspectiveCamera(48, 320 / 240, 0.1, 100);
    E.camera.position.set(0, 3.2, 8.5);
    E.camera.lookAt(0, 1.8, 0);

    await E.start();
    E.dev.halt();

    const baseChildren = E.scene.children.length;

    const srcMesh = new THREE.Mesh(
      new THREE.BoxGeometry(2.0, 2.0, 2.0),
      new THREE.MeshStandardMaterial({ color: 0xd69a5c, roughness: 0.65 }),
    );
    srcMesh.position.set(0, 2.4, 0);
    srcMesh.updateMatrixWorld(true);

    frac = fractureMesh(srcMesh, { count: 8, seed: 42, mode: 'voronoi' });
    srcMesh.geometry.dispose();
    srcMesh.material.dispose();

    spawned = spawnFractureRigids(E, frac, {
      impulse: 3.2,
      upwardBias: 0.5,
      shape: 'hull',
      seed: 42,
    });

    const initialPositions = spawned.shards.map(m => m.position.clone());
    const bodiesSpawned = E.rigid.stats.bodies;

    for (let i = 0; i < 24; i++) {
      E.dev.step(1 / 60, { describe: false });
    }

    let maxDisplacement = 0;
    let movedCount = 0;
    for (let i = 0; i < spawned.shards.length; i++) {
      const d = spawned.shards[i].position.distanceTo(initialPositions[i]);
      if (d > maxDisplacement) maxDisplacement = d;
      if (d > 0.1) movedCount++;
    }

    const frame = await E.dev.pixels();
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];
    const sceneStats = cellStats(frame.data, frame.width, frame.height, 1, 1, 0, 0, bgRgb);
    const backend = E.describe('renderer').renderer.backend;

    // Idempotent double remove & dispose
    spawned.remove();
    spawned.remove();
    frac.dispose();
    frac.dispose();

    const bodiesAfter = E.rigid.stats.bodies;
    const leakedChildren = E.scene.children.length - baseChildren;
    const groupDetached = spawned.group.parent === null;

    return {
      ok: true,
      mode,
      backend,
      shardCount: frac.count,
      bodiesSpawned,
      movedCount,
      maxDisplacement: +maxDisplacement.toFixed(3),
      sceneStats,
      bodiesAfter,
      leakedChildren,
      groupDetached,
    };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    if (spawned) spawned.remove();
    if (frac) frac.dispose();
    E.dispose();
    canvas.remove();
  }
}

async function runBrowserManifoldCheck() {
  const lazyBefore = isManifoldReady();
  const box = new THREE.BoxGeometry(2, 2, 2);
  const sph = new THREE.SphereGeometry(1.0, 20, 14);
  sph.translate(0.9, 0.7, 0.6);
  let res = null;
  try {
    res = await manifoldBoolean(box, sph, 'subtract');
    const out = {
      ok: true,
      lazyBefore,
      readyAfter: isManifoldReady(),
      isWatertight: res.isWatertight,
      genus: res.genus,
      volume: +res.volume.toFixed(3),
      verts: res.geometry.attributes.position.count,
    };
    res.dispose();
    res.dispose();
    return out;
  } catch (err) {
    return { ok: false, lazyBefore, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    res?.dispose();
    box.dispose();
    sph.dispose();
  }
}

window.runE4VfxSuite = async () => {
  hostEngine.dev.halt();
  const showcaseWebgpu = await runVfxShowcaseSuite('webgpu');
  const showcaseWebgl2 = await runVfxShowcaseSuite('webgl2');
  const fractureWebgpu = await runFractureRigidSuite('webgpu');
  const fractureWebgl2 = await runFractureRigidSuite('webgl2');
  const browserManifold = await runBrowserManifoldCheck();
  return { showcaseWebgpu, showcaseWebgl2, fractureWebgpu, fractureWebgl2, browserManifold };
};
