// Dual-backend (WebGPU + WebGL2) runtime and pixel harness for @threedog/flora.
// Verifies all 5 flora generators (textured + procedural createTree, createBush, createGrassClump, createFlower, createRock)
// plus assets.manifest + vegetation() integration and clean disposeFlora teardown on both WebGPU and WebGL2.
import * as THREE from 'three/webgpu';
import { createEngine } from 'threedog';
import { vegetation } from '@threedog/kits/open-world';
import {
  createBush,
  createFlower,
  createGrassClump,
  createRock,
  createTree,
  disposeFlora,
} from '@threedog/flora';

const hostEngine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e2-flora-host',
});
hostEngine.start();

async function makeEngine(mode, saveKey, w, h, extra = {}) {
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
    ...extra,
  };

  return { engine: createEngine(opts), canvas };
}

/** Measure non-background pixel coverage and color stats within a grid cell (col, row). */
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
      if (dist > 32) {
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

/** Wait briefly so ez-tree embedded data-URI leaf/bark images finish decoding on textured preset trees. */
async function waitForTextures(root, timeoutMs = 2000) {
  const imgs = [];
  root.traverse(n => {
    if (!n.isMesh || !n.material) return;
    const mats = Array.isArray(n.material) ? n.material : [n.material];
    for (const m of mats) {
      for (const k of ['map', 'normalMap', 'roughnessMap']) {
        const img = m[k]?.image;
        if (img && typeof img.complete === 'boolean' && !img.complete) imgs.push({ img, tex: m[k] });
      }
    }
  });
  if (imgs.length === 0) return;
  await Promise.race([
    Promise.all(imgs.map(({ img, tex }) => new Promise(resolve => {
      if (img.complete) {
        tex.needsUpdate = true;
        resolve();
        return;
      }
      const done = () => { tex.needsUpdate = true; resolve(); };
      img.addEventListener('load', done, { once: true });
      img.addEventListener('error', done, { once: true });
    }))),
    new Promise(resolve => setTimeout(resolve, timeoutMs)),
  ]);
}

/** Render all 6 flora assets in a 3x2 showcase grid to verify distinct geometry/materials on each backend. */
async function runShowcaseSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e2-showcase-${mode}`, 480, 320);
  const ownedFlora = [];
  try {
    const bgColor = new THREE.Color(0x0b1024);
    E.scene.background = bgColor;
    E.camera = new THREE.OrthographicCamera(-6, 6, 4, -4, 0.1, 60);
    E.camera.position.set(0, 0, 18);
    E.camera.lookAt(0, 0, 0);

    const sun = new THREE.DirectionalLight(0xfff5e0, 2.8);
    sun.position.set(6, 10, 12);
    const hemi = new THREE.HemisphereLight(0xcfe4ff, 0x3b352a, 1.1);
    E.scene.add(sun, hemi);

    // 6 cells in 3x2 grid:
    // Row 0 (top): textured ez-tree Oak Small, procedural ez-tree Pine Small, procedural Bush (with AO)
    // Row 1 (bottom): procedural GrassClump, procedural Flower cluster, procedural Mossy Rock (with AO)
    const treePreset = createTree({ preset: 'Oak Small', seed: 10, scale: 0.075, procedural: false });
    const treeProc = createTree({ preset: 'Pine Small', seed: 22, scale: 0.08, procedural: true, barkColor: 0x6b442d, leafColor: 0x326b36 });
    const bush = createBush({ seed: 31, radius: 1.35, height: 1.5, clusters: 8, color: 0x458034, ao: { samples: 12, strength: 0.7 } });
    const grass = createGrassClump({ seed: 44, blades: 28, width: 0.14, height: 1.7, bend: 0.35, spread: 0.8, baseColor: 0x2a6620, tipColor: 0x86c844 });
    const flower = createFlower({ seed: 55, height: 1.65, petals: 7, count: 4, petalColor: 0xf04878, centerColor: 0xffd028, stemColor: 0x35822a });
    const rock = createRock({ seed: 66, radius: 1.35, detail: 2, flatness: 0.25, angularity: 0.55, color: 0x908c84, mossColor: 0x3f8832, mossAmount: 0.7, ao: { samples: 16, strength: 0.7 } });

    ownedFlora.push(treePreset, treeProc, bush, grass, flower, rock);

    await waitForTextures(treePreset);

    // Center each asset inside its 4x4 world cell
    const slots = [
      { obj: treePreset, cx: -4, cy: 2.0 },
      { obj: treeProc, cx: 0, cy: 2.0 },
      { obj: bush, cx: 4, cy: 2.0 },
      { obj: grass, cx: -4, cy: -2.0 },
      { obj: flower, cx: 0, cy: -2.0 },
      { obj: rock, cx: 4, cy: -2.0 },
    ];

    for (const s of slots) {
      const box = new THREE.Box3().setFromObject(s.obj);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z, 0.001);
      const fitScale = 3.1 / maxDim;
      s.obj.scale.setScalar(fitScale);
      s.obj.position.set(s.cx - center.x * fitScale, s.cy - center.y * fitScale, 0);
      E.scene.add(s.obj);
    }

    await E.start();
    E.dev.halt();
    E.dev.step(1 / 60, { describe: false });
    E.dev.step(1 / 60, { describe: false });

    const frame = await E.dev.pixels();
    const backend = E.describe('renderer').renderer.backend;
    // Sample corner pixel as exact rendered background color (accounts for tone mapping / color space)
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];

    const stats = {
      treePreset: cellStats(frame.data, frame.width, frame.height, 3, 2, 0, 0, bgRgb),
      treeProc: cellStats(frame.data, frame.width, frame.height, 3, 2, 1, 0, bgRgb),
      bush: cellStats(frame.data, frame.width, frame.height, 3, 2, 2, 0, bgRgb),
      grass: cellStats(frame.data, frame.width, frame.height, 3, 2, 0, 1, bgRgb),
      flower: cellStats(frame.data, frame.width, frame.height, 3, 2, 1, 1, bgRgb),
      rock: cellStats(frame.data, frame.width, frame.height, 3, 2, 2, 1, bgRgb),
    };

    for (const f of ownedFlora) {
      E.scene.remove(f);
      disposeFlora(f);
      disposeFlora(f); // verify idempotent teardown
    }

    return { ok: true, mode, backend, bgRgb, stats };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    for (const f of ownedFlora) disposeFlora(f);
    E.dispose();
    canvas.remove();
  }
}

/** Mini forest integration test: assets.manifest + vegetation() + lighting + wind animation. */
async function runForestIntegrationSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e2-forest-${mode}`, 320, 240);
  const ownedFlora = [];
  try {
    const bgColor = new THREE.Color(0x132036);
    E.scene.background = bgColor;

    // Register procedural flora builders in engine.assets.manifest
    E.assets.manifest({
      name: 'e2-flora-pack',
      models: {
        'oak-proc': () => createTree({ preset: 'Oak Small', seed: 3, scale: 0.08, procedural: true }),
        'bush-proc': () => createBush({ seed: 9, radius: 0.7, height: 0.85, clusters: 6 }),
        'grass-proc': () => createGrassClump({ seed: 12, blades: 16, width: 0.08, height: 0.55 }),
        'flower-proc': () => createFlower({ seed: 15, height: 0.5, petals: 6, count: 3, petalColor: 0xf46080 }),
        'rock-proc': () => createRock({ seed: 18, radius: 0.8, detail: 2, mossAmount: 0.5 }),
      },
    });

    // Install vegetation module over flat ground
    E.use(vegetation({
      chunkSize: 32,
      viewDistance: 64,
      area: { min: [-32, -32], max: [32, 32] },
      seed: 1,
    }));

    const sun = new THREE.DirectionalLight(0xfff4df, 2.6);
    sun.position.set(10, 16, 10);
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x3b4a2b, 1.0);
    E.scene.add(sun, hemi);

    // Define vegetation species using both manifest names and direct flora outputs
    const directGrass = createGrassClump({ seed: 21, blades: 18, width: 0.08, height: 0.65 });
    const directRock = createRock({ seed: 25, radius: 0.75, detail: 2, mossAmount: 0.5 });
    ownedFlora.push(directGrass, directRock);

    const hOak = E.vegetation.define('oak', {
      model: 'oak-proc',
      positions: [[-3.5, -2.0, 1.0, 0.4], [3.5, -2.5, 0.9, 1.8]],
      wind: 0.03,
      castShadow: false,
    });
    const hBush = E.vegetation.define('bush', {
      model: 'bush-proc',
      positions: [[-1.6, 1.2, 1.1, 0.2], [1.8, 0.8, 1.0, 1.1]],
      wind: 0.04,
      castShadow: false,
    });
    const hGrass = E.vegetation.define('grass', {
      model: directGrass,
      positions: [[-2.0, 2.5, 1.2, 0.0], [0.0, 2.3, 1.3, 0.7], [2.1, 2.4, 1.1, 1.5]],
      wind: 0.06,
      castShadow: false,
    });
    const hFlower = E.vegetation.define('flower', {
      model: 'flower-proc',
      positions: [[-0.6, 2.8, 1.4, 0.3], [0.9, 2.9, 1.3, 1.2]],
      wind: 0.05,
      castShadow: false,
    });
    const hRock = E.vegetation.define('rock', {
      model: directRock,
      positions: [[0.0, 0.4, 1.1, 0.5]],
      wind: 0,
      castShadow: false,
    });

    // Also pull one model directly via engine.assets.model('oak-proc') to prove manifest compatibility
    const manifestTree = await E.assets.model('oak-proc');
    const manifestTreeValid = Boolean(manifestTree && manifestTree.isGroup && manifestTree.userData.floraKind === 'tree');

    E.camera = new THREE.PerspectiveCamera(50, 320 / 240, 0.1, 120);
    E.camera.position.set(0, 3.8, 9.5);
    E.camera.lookAt(0, 1.4, 0);

    await E.start();
    await Promise.all([hOak.ready, hBush.ready, hGrass.ready, hFlower.ready, hRock.ready]);
    E.dev.halt();

    // Advance stream/chunks and wind frames
    for (let i = 0; i < 6; i++) E.dev.step(1 / 30, { describe: false });
    const frame = await E.dev.pixels();
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];
    const sceneStats = cellStats(frame.data, frame.width, frame.height, 1, 1, 0, 0, bgRgb);
    const backend = E.describe('renderer').renderer.backend;
    const speciesCount = E.vegetation.species.size;

    hOak.remove();
    hBush.remove();
    hGrass.remove();
    hFlower.remove();
    hRock.remove();
    for (const f of ownedFlora) disposeFlora(f);

    return {
      ok: true,
      mode,
      backend,
      manifestTreeValid,
      speciesCount,
      sceneStats,
    };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    for (const f of ownedFlora) disposeFlora(f);
    E.dispose();
    canvas.remove();
  }
}

window.runE2FloraSuite = async () => {
  hostEngine.dev.halt();
  const showcaseWebgpu = await runShowcaseSuite('webgpu');
  const showcaseWebgl2 = await runShowcaseSuite('webgl2');
  const forestWebgpu = await runForestIntegrationSuite('webgpu');
  const forestWebgl2 = await runForestIntegrationSuite('webgl2');
  return { showcaseWebgpu, showcaseWebgl2, forestWebgpu, forestWebgl2 };
};
