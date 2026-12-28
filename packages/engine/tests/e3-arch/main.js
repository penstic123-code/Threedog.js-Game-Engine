// Dual-backend (WebGPU + WebGL2) runtime, pixel, and engine.colliders integration harness for @threedog/arch.
// Verifies createModularBuilding (L-shape hip-roof), 3D WFC assembly, Delaunay+MST dungeon, seeded road network,
// real engine.colliders.lineClear doorway pass-through vs solid wall blocking, and clean disposeArch teardown.
import * as THREE from 'three/webgpu';
import { createEngine, colliders } from 'threedog';
import {
  buildWfcScene,
  createModularBuilding,
  createWfcTileset,
  disposeArch,
  generateDungeon,
  generateRoadNetwork,
  solveWfc3D,
} from '@threedog/arch';

const hostEngine = window.engine = createEngine({
  canvas: document.getElementById('view'),
  headless: true,
  ui: { loading: false },
  urlState: false,
  saveKey: 'e3-arch-host',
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
      if (dist > 28) {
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

/** Build a small 3D architectural WFC structure for visual verification. */
function makeWfcDemoGroup() {
  const ts = createWfcTileset([
    { id: 'air', weight: 1, sockets: ['air', 'air', 'air', 'air', 'air', 'air'] },
    { id: 'core', weight: 2.5, sockets: ['wall', 'wall', 'top', 'bot', 'wall', 'wall'] },
    { id: 'edge', weight: 2, sockets: ['air', 'wall', 'top', 'bot', 'e_f', 'e'] },
    { id: 'corner', weight: 2, sockets: ['air', 'e', 'top', 'bot', 'air', 'e_f'] },
    { id: 'roof', weight: 2, sockets: ['air', 'air', 'air', 'top', 'air', 'air'] },
    { id: 'plinth', weight: 2, sockets: ['air', 'air', 'bot', 'ground', 'air', 'air'] },
  ]);
  const res = solveWfc3D(ts, { nx: 5, ny: 3, nz: 5, seed: 21, pin: [{ x: 2, y: 1, z: 2, id: 'core' }] });
  const palette = {
    core: 0xd9c7ae,
    edge: 0xc29873,
    corner: 0x9b7254,
    roof: 0x8a4236,
    plinth: 0x767c82,
  };
  return buildWfcScene(res, state => {
    if (state.id === 'air') return null;
    const h = state.id === 'roof' ? 0.55 : 0.96;
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.96, h, 0.96),
      new THREE.MeshStandardMaterial({ color: palette[state.id] ?? 0xb8b0a4, roughness: 0.8 }),
    );
    mesh.position.y = h * 0.5;
    return mesh;
  }, { cellSize: 1.0, cellHeight: 1.0, center: true });
}

/** Render all 4 @threedog/arch generators in a 2x2 showcase grid on the requested backend. */
async function runShowcaseSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e3-showcase-${mode}`, 480, 360);
  const owned = [];
  try {
    E.scene.background = new THREE.Color(0x0c1426);
    E.camera = new THREE.OrthographicCamera(-6, 6, 4.5, -4.5, 0.1, 100);
    E.camera.position.set(16, 16, 18);
    E.camera.lookAt(0, 0, 0);

    const sun = new THREE.DirectionalLight(0xfff4e0, 2.8);
    sun.position.set(10, 18, 12);
    const hemi = new THREE.HemisphereLight(0xcbe0ff, 0x3b3630, 1.1);
    E.scene.add(sun, hemi);

    const bld = createModularBuilding({
      seed: 12,
      shape: 'L',
      roof: 'hip',
      width: 11,
      depth: 8,
      wingWidth: 5,
      wingDepth: 4.5,
      floors: 2,
      interior: true,
      wallColor: 0xe2d4be,
      roofColor: 0x9c4534,
      trimColor: 0x5c5147,
      ao: { samples: 8, strength: 0.55 },
    });
    const wfcGroup = makeWfcDemoGroup();
    const dngMesh = generateDungeon({ seed: 42, width: 44, depth: 44, floors: 2, roomCount: 8 }).buildMesh({
      floorColor: 0x726d66,
      wallColor: 0xa4998b,
      stairColor: 0xc29e68,
      accentColor: 0x4db8ac,
    });
    const roadMesh = generateRoadNetwork({ seed: 17, width: 88, depth: 88, blockSize: 22, arterialCount: 2 }).buildMesh();

    owned.push(bld.group, wfcGroup, dngMesh, roadMesh);

    // Project 4 slots onto the 2x2 screen quadrants in camera right/up coordinates.
    E.camera.updateMatrixWorld(true);
    const right = new THREE.Vector3().setFromMatrixColumn(E.camera.matrixWorld, 0).normalize();
    const up = new THREE.Vector3().setFromMatrixColumn(E.camera.matrixWorld, 1).normalize();

    const slots = [
      { obj: bld.group, sx: -3.0, sy: 2.25 },
      { obj: wfcGroup, sx: 3.0, sy: 2.25 },
      { obj: dngMesh, sx: -3.0, sy: -2.25 },
      { obj: roadMesh, sx: 3.0, sy: -2.25 },
    ];

    for (const s of slots) {
      const box = new THREE.Box3().setFromObject(s.obj);
      const center = box.getCenter(new THREE.Vector3());
      const size = box.getSize(new THREE.Vector3());
      const maxDim = Math.max(size.x, size.y, size.z, 0.001);
      const scale = 3.6 / maxDim;
      const pivot = new THREE.Group();
      s.obj.scale.setScalar(scale);
      s.obj.position.set(-center.x * scale, -center.y * scale, -center.z * scale);
      pivot.add(s.obj);
      pivot.position.addScaledVector(right, s.sx).addScaledVector(up, s.sy);
      E.scene.add(pivot);
    }

    await E.start();
    E.dev.halt();
    E.dev.step(1 / 60, { describe: false });
    E.dev.step(1 / 60, { describe: false });

    const frame = await E.dev.pixels();
    const backend = E.describe('renderer').renderer.backend;
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];

    const stats = {
      building: cellStats(frame.data, frame.width, frame.height, 2, 2, 0, 0, bgRgb),
      wfc: cellStats(frame.data, frame.width, frame.height, 2, 2, 1, 0, bgRgb),
      dungeon: cellStats(frame.data, frame.width, frame.height, 2, 2, 0, 1, bgRgb),
      roads: cellStats(frame.data, frame.width, frame.height, 2, 2, 1, 1, bgRgb),
    };

    for (const obj of owned) {
      disposeArch(obj);
      disposeArch(obj); // verify idempotent disposal
    }

    return { ok: true, mode, backend, bgRgb, stats };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    for (const obj of owned) disposeArch(obj);
    E.dispose();
    canvas.remove();
  }
}

/** Verify building wall colliders registered in engine.colliders: open doorway passes lineClear, solid walls block. */
async function runCollidersSuite(mode) {
  const { engine: E, canvas } = await makeEngine(mode, `e3-colliders-${mode}`, 320, 240);
  let bld = null;
  const handles = [];
  try {
    E.use(colliders());
    E.scene.background = new THREE.Color(0x132036);

    const sun = new THREE.DirectionalLight(0xfff4df, 2.5);
    sun.position.set(12, 18, 12);
    const hemi = new THREE.HemisphereLight(0xc2dcff, 0x3b3a36, 1.0);
    E.scene.add(sun, hemi);

    bld = createModularBuilding({
      seed: 42,
      shape: 'L',
      roof: 'hip',
      width: 11,
      depth: 8,
      wingWidth: 5,
      wingDepth: 4.5,
      floors: 2,
      interior: true,
    });
    E.scene.add(bld.group);

    for (const col of bld.colliders) {
      if (col.kind !== 'wall') continue;
      handles.push(E.colliders.add({
        shape: 'box',
        position: [col.center[0], 0, col.center[2]],
        size: col.size,
        y: col.min[1],
      }));
    }

    const extDoor = bld.doorways.find(d => d.exterior);
    const intDoor = bld.doorways.find(d => !d.exterior && d.floor === 0);

    const [ex, ey, ez] = extDoor.position;
    const [enx, , enz] = extDoor.normal;
    const extDoorClear = E.colliders.lineClear(
      [ex - enx * 0.9, ey + 1.0, ez - enz * 0.9],
      [ex + enx * 0.9, ey + 1.0, ez + enz * 0.9],
      { radius: 0.15 },
    );
    const extLintelBlocked = !E.colliders.lineClear(
      [ex - enx * 0.9, ey + extDoor.height + 0.3, ez - enz * 0.9],
      [ex + enx * 0.9, ey + extDoor.height + 0.3, ez + enz * 0.9],
      { radius: 0.05 },
    );

    const [ix, iy, iz] = intDoor.position;
    const [inx, , inz] = intDoor.normal;
    const intDoorClear = E.colliders.lineClear(
      [ix - inx * 0.8, iy + 1.0, iz - inz * 0.8],
      [ix + inx * 0.8, iy + 1.0, iz + inz * 0.8],
      { radius: 0.15 },
    );

    const backZ = bld.bounds.min[2];
    const solidWallBlocked = !E.colliders.lineClear(
      [0, 1.0, backZ - 0.9],
      [0, 1.0, backZ + 0.9],
      { radius: 0.15 },
    );

    E.camera = new THREE.PerspectiveCamera(50, 320 / 240, 0.1, 120);
    E.camera.position.set(14, 10, 16);
    E.camera.lookAt(0, 3, 1);

    await E.start();
    E.dev.halt();
    E.dev.step(1 / 60, { describe: false });
    E.dev.step(1 / 60, { describe: false });

    const frame = await E.dev.pixels();
    const bgRgb = [frame.data[0], frame.data[1], frame.data[2]];
    const sceneStats = cellStats(frame.data, frame.width, frame.height, 1, 1, 0, 0, bgRgb);
    const backend = E.describe('renderer').renderer.backend;

    for (const h of handles) h.remove();
    handles.length = 0;
    E.scene.remove(bld.group);
    bld.dispose();
    bld.dispose();

    return {
      ok: true,
      mode,
      backend,
      colliderCount: bld.colliders.filter(c => c.kind === 'wall').length,
      extDoorClear,
      extLintelBlocked,
      intDoorClear,
      solidWallBlocked,
      sceneStats,
    };
  } catch (err) {
    return { ok: false, mode, error: String(err?.stack ?? err?.message ?? err) };
  } finally {
    for (const h of handles) h.remove();
    if (bld) bld.dispose();
    E.dispose();
    canvas.remove();
  }
}

window.runE3ArchSuite = async () => {
  hostEngine.dev.halt();
  const showcaseWebgpu = await runShowcaseSuite('webgpu');
  const showcaseWebgl2 = await runShowcaseSuite('webgl2');
  const collidersWebgpu = await runCollidersSuite('webgpu');
  const collidersWebgl2 = await runCollidersSuite('webgl2');
  return { showcaseWebgpu, showcaseWebgl2, collidersWebgpu, collidersWebgl2 };
};
