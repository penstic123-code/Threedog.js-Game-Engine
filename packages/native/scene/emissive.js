// Emissive meshes as lights: a closed dark room with no sun and no sky, lit only by emissive surfaces and 3 point lights. It is the test scene for the
// rtGI emissive NEE (docs/plans/done/2026-12-05-r4b-emissive-design.md): every way an emissive mesh can differ from a plain lit surface has one piece here.
//   zone A (x < 0): four small bright panels (~0.1 m² each) hanging under the ceiling, a box lit through an emissiveMap (checker, the materials-rt way),
//                   an alphaTest board whose cut-out holes must not emit, and a strip that slides slowly along x (step(f));
//   zone B (x > 0): one large dim ceiling panel (2 m²), the case where sampling the light can be worse than the cosine ray at grazing angles.
// Two cameras (VIEWS.A, VIEWS.B; build({ view: 'B' }) starts on B) and two floor rectangles (REGIONS) that the CPU prediction (examples/emissive-nee-predict.mjs)
// and the GPU measurements both use as "the receivers of view A / B", so the two talk about the same pixels.
// Plain three content (managed: the engine's Quality tier draws it); procedural DataTextures only, no external assets.
import * as THREE from 'three/webgpu';

export const SIZE = { width: 1280, height: 720 };

/** Interior of the room in metres: walls, floor and ceiling sit just outside, so every ray from inside ends on a surface (no sky term). */
export const ROOM = { x: [-6, 6], y: [0, 2.6], z: [-3, 3] };
/** Floor rectangles (y = 0, normal +y) whose points are the receivers of each view; they keep clear of the emissive box's footprint. */
export const REGIONS = { A: { x: [-5.0, -0.6], z: [-2.4, 2.4] }, B: { x: [1.0, 5.0], z: [-2.4, 2.4] } };
/** Camera placements: A looks into zone A (panels, box, board, strip), B looks at the floor under the big ceiling panel. */
export const VIEWS = {
  A: { position: [0.3, 1.7, 2.7], target: [-3.6, 0.6, -0.6] },
  B: { position: [5.7, 1.7, 2.7], target: [2.6, 0.5, -0.4] },
};

// Emissive levels: the small panels are bright (12) and the ceiling dim (2.5), so the panels carry about as much power as the ceiling from a twentieth of its area.
const LEVEL = { panel: 12, ceiling: 2.5, box: 3, board: 4, strip: 6 };

function dataTex(size, fill, srgb) {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) data.set(fill(x / size, y / size), (y * size + x) * 4);
  const t = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.generateMipmaps = true;
  t.minFilter = THREE.LinearMipmapLinearFilter;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

// Orange / black 4x4 checker: half of the box's surface does not glow (same pattern as materials-rt's emissiveMap)
const checker = () => dataTex(64, (u, v) => ((Math.floor(u * 4) + Math.floor(v * 4)) % 2 ? [255, 120, 20, 255] : [0, 0, 0, 255]), true);
// White with a 3x3 grid of round holes (alpha 0, about 40 % of the board): the rays' alphaTest reads the base map's alpha, so the holes go on `map`, not alphaMap
const holes = () => dataTex(64, (u, v) => {
  const fu = (u * 3) % 1 - 0.5, fv = (v * 3) % 1 - 0.5;
  return [255, 255, 255, Math.hypot(fu, fv) < 0.36 ? 0 : 255];
}, true);

export function build(opts = {}) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(60, SIZE.width / SIZE.height, 0.05, 50);
  const setView = (name) => {
    const v = VIEWS[name];
    if (!v) throw new Error(`emissive scene: view must be 'A' or 'B', got ${name}`);
    camera.position.fromArray(v.position);
    camera.lookAt(...v.target);
    camera.updateMatrixWorld();
  };
  setView(opts.view || 'A');

  const add = (geo, mat, [x, y, z], shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(x, y, z);
    m.castShadow = shadow; m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  const glow = (emissive, k, extra) => new THREE.MeshStandardMaterial({ color: 0x101010, roughness: 0.6, emissive, emissiveIntensity: k, ...extra });

  // ---- the room: six slabs just outside ROOM, mid grey ----
  const wall = new THREE.MeshStandardMaterial({ color: 0x8a8a8a, roughness: 0.9 });
  const T = 0.1, [x0, x1] = ROOM.x, [y0, y1] = ROOM.y, [z0, z1] = ROOM.z;
  const W = x1 - x0, H = y1 - y0, D = z1 - z0, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
  add(new THREE.BoxGeometry(W + 2 * T, T, D + 2 * T), new THREE.MeshStandardMaterial({ color: 0xa0a0a0, roughness: 0.85 }), [cx, y0 - T / 2, cz]);
  add(new THREE.BoxGeometry(W + 2 * T, T, D + 2 * T), wall, [cx, y1 + T / 2, cz]);
  add(new THREE.BoxGeometry(T, H, D), wall, [x0 - T / 2, cy, cz]);
  add(new THREE.BoxGeometry(T, H, D), wall, [x1 + T / 2, cy, cz]);
  add(new THREE.BoxGeometry(W, H, T), wall, [cx, cy, z0 - T / 2]);
  add(new THREE.BoxGeometry(W, H, T), wall, [cx, cy, z1 + T / 2]);

  // ---- zone A ----
  // Four 0.32 m squares (0.1 m²) facing down at 2 m; single-sided, so rays and raster both see them glow only from below (rtNodes.js _rtEmitsFrom)
  const panelGeo = new THREE.PlaneGeometry(0.32, 0.32).rotateX(Math.PI / 2);
  const panels = [[-4.6, -1.3, 0xfff0d8], [-4.6, 1.3, 0xd8e8ff], [-2.2, -1.3, 0xffd8b0], [-2.2, 1.3, 0xffffff]];
  for (const [x, z, c] of panels) add(panelGeo, glow(c, LEVEL.panel), [x, 2.0, z], false).name = 'panel';
  add(new THREE.BoxGeometry(0.5, 0.5, 0.5), glow(0xffffff, LEVEL.box, { emissiveMap: checker() }), [-5.3, 0.25, 2.3]).name = 'checker box';
  // On the back wall, facing +z into the room
  add(new THREE.PlaneGeometry(0.9, 0.9), glow(0x90ff70, LEVEL.board, { color: 0xffffff, map: holes(), alphaTest: 0.5 }), [-3.4, 1.2, z0 + 0.02], false).name = 'cut-out board';
  const strip = add(new THREE.BoxGeometry(1.2, 0.04, 0.04), glow(0x40e0ff, LEVEL.strip), [-3, 2.35, 0], false);
  strip.name = 'moving strip';

  // ---- zone B: the big dim ceiling panel, 1 x 2 m, just under the ceiling ----
  add(new THREE.PlaneGeometry(1.0, 2.0).rotateX(Math.PI / 2), glow(0xffffff, LEVEL.ceiling), [3, y1 - 0.02, 0], false).name = 'ceiling panel';

  // ---- 3 point lights (the measurements that isolate emissive light set their intensity to 0) ----
  for (const [x, y, z, c, k] of [[-3.5, 2.2, 0.8, 0xffd0a0, 3], [3.5, 1.6, -1.8, 0xc0d8ff, 3], [0.5, 1.8, 2.2, 0xffffff, 2]]) {
    const p = new THREE.PointLight(c, k, 0, 2);
    p.position.set(x, y, z);
    scene.add(p);
  }

  // The strip slides 1.5 m either side of x = -3, one round trip every ~630 frames: slow enough to read as a moving lamp, fast enough to dirty its transform every frame
  const step = (f) => { strip.position.x = -3 + 1.5 * Math.sin(f * 0.01); };
  return { scene, camera, step, setView, managed: true };
}
