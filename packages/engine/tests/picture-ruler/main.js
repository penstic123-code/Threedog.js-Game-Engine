// Page of the picture ruler (tests/specs/picture-ruler.mjs): Khronos glTF sample models under a Poly Haven HDRI, one fixed camera and one fixed
// exposure each, drawn through the engine's own glTF loader, texture loader and renderer. The spec takes one screenshot per model and compares it
// with the committed reference (tests/picture-ruler/refs/<model>.png) by FLIP.
// Why picture: false: the ruler must not move when someone changes the engine's placeholder light, default room map or auto exposure; those have
// their own guards. What it pins is the way a glTF material and an environment map turn into pixels (loader -> material -> renderer -> tone map).
import * as THREE from 'three';
import { createEngine } from '../../index.js';

await import('threedog/tsl');
const SIZE = { width: 640, height: 360 };
/** Every picture of the ruler: the model file, its HDRI (urls written out per file: the bundler copies only assets it sees in a literal `new URL`), and what it covers. view: azimuth / elevation of the camera in degrees (default 30 / 15). */
const SCENES = {
  'metal-rough':  { file: new URL('./public/MetalRoughSpheresNoTextures.glb', import.meta.url).href, env: new URL('./public/studio_small_03_1k.hdr', import.meta.url).href, covers: 'metalness x roughness grid, no textures', view: [0, 0] },
  'transmission': { file: new URL('./public/TransmissionTest.glb', import.meta.url).href, env: new URL('./public/kloofendal_48d_partly_cloudy_puresky_1k.hdr', import.meta.url).href, covers: 'KHR_materials_transmission, volume, ior', view: [0, 0] },
  'clearcoat':    { file: new URL('./public/ClearCoatTest.glb', import.meta.url).href, env: new URL('./public/studio_small_03_1k.hdr', import.meta.url).href, covers: 'KHR_materials_clearcoat, with its own roughness and normal map', view: [0, 0] },
  'sheen':        { file: new URL('./public/SheenChair.glb', import.meta.url).href, env: new URL('./public/kloofendal_48d_partly_cloudy_puresky_1k.hdr', import.meta.url).href, covers: 'KHR_materials_sheen on velvet, occlusion on uv2', view: [35, 12] },
  'normal-map':   { file: new URL('./public/NormalTangentTest.glb', import.meta.url).href, env: new URL('./public/studio_small_03_1k.hdr', import.meta.url).href, covers: 'normal maps with and without tangents, metal blocks', view: [0, 0] },
  'alpha-mask':   { file: new URL('./public/AlphaBlendModeTest.glb', import.meta.url).href, env: new URL('./public/kloofendal_48d_partly_cloudy_puresky_1k.hdr', import.meta.url).href, covers: 'alphaMode OPAQUE / MASK / BLEND', view: [0, 0] },
  'emissive':     { file: new URL('./public/EmissiveStrengthTest.glb', import.meta.url).href, env: new URL('./public/studio_small_03_1k.hdr', import.meta.url).href, covers: 'KHR_materials_emissive_strength', view: [0, 0] },
  'toy-car':      { file: new URL('./public/ToyCar.glb', import.meta.url).href, env: new URL('./public/kloofendal_48d_partly_cloudy_puresky_1k.hdr', import.meta.url).href, covers: 'clearcoat + transmission + sheen on one object', view: [40, 15] },
};

window.SCENES = SCENES;
const FOV = 35, EXPOSURE = 1, FILL = 0.85;   // FILL: how much of the half-frame the model's bounding box may use
const canvas = document.getElementById('view');
const engine = window.engine = createEngine({ canvas, pixelRatio: 1, adaptiveResolution: false, picture: false, ui: { loading: false }, saveKey: 'test-picture-ruler', urlState: false });
await engine.start(); engine.dev.halt();
// fixed tone map and exposure: nothing in the picture follows what is on screen
const r = engine.renderer;
r.toneMapping = THREE.AgXToneMapping; r.toneMappingExposure = EXPOSURE;
engine.renderer.setSize(SIZE.width, SIZE.height, false);
const camera = new THREE.PerspectiveCamera(FOV, SIZE.width / SIZE.height, 0.01, 1000);

let current = null;
/** Put one scene on screen (wrong: the control, a deliberate material mistake the spec must see, see tests/specs/picture-ruler.mjs): its HDRI as light and blurred backdrop, its model fitted into the frame, one frame drawn. Returns when the frame is submitted. */
window.show = async (name, { wrong = false } = {}) => {
  const s = SCENES[name];
  if (!s) throw new Error(`no ruler scene "${name}"; known: ${Object.keys(SCENES).join(', ')}`);
  if (current) { engine.scene.remove(current); current = null; }
  const env = await engine.assets.texture(s.env, { color: false });
  env.mapping = THREE.EquirectangularReflectionMapping;
  engine.scene.environment = engine.scene.background = env;
  engine.scene.backgroundBlurriness = 0.3; engine.scene.environmentIntensity = 1;
  const model = await engine.assets.model(s.file);
  engine.scene.add(model); current = model;
  // the control's mistake: every material's roughness 0.1 toward the middle (rougher below 0.5, smoother above), the kind of slip a changed default
  // or a lost texture channel makes; toward the middle so that a material at 0 or at 1 (clamped) still moves
  let touched = 0;
  if (wrong) model.traverse(o => { for (const m of [].concat(o.material ?? [])) if ('roughness' in m) { m.roughness += m.roughness > 0.5 ? -0.1 : 0.1; touched++; } });
  // The camera looks at the centre of the bounding box from a fixed direction, at the smallest distance where all 8 corners of the box sit inside
  // FILL of the frame (bisection on the real projection, so a flat panel seen head-on fills the frame as well as a cube does). Derived from the
  // model's own size: swap a model and the framing follows, the camera does not need a hand-set pose.
  const box = new THREE.Box3().setFromObject(model), centre = box.getCenter(new THREE.Vector3()), radius = box.getBoundingSphere(new THREE.Sphere()).radius;
  const [az, el] = (s.view ?? [30, 15]).map(d => d * Math.PI / 180);
  const dir = new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map(i => new THREE.Vector3(i & 1 ? box.max.x : box.min.x, i & 2 ? box.max.y : box.min.y, i & 4 ? box.max.z : box.min.z));
  const fits = d => {
    camera.position.copy(dir).multiplyScalar(d).add(centre); camera.lookAt(centre); camera.updateMatrixWorld(); camera.updateProjectionMatrix();
    return corners.every(c => { const p = c.clone().project(camera); return p.z < 1 && Math.abs(p.x) <= FILL && Math.abs(p.y) <= FILL; });
  };
  let lo = radius * 0.2, hi = radius * 20;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (fits(mid)) hi = mid; else lo = mid; }
  fits(hi);
  for (let i = 0; i < 3; i++) await new Promise(res => { r.render(engine.scene, camera); requestAnimationFrame(() => res()); });
  return { touched, radius, centre: centre.toArray(), backend: engine.describe().renderer?.backend ?? null };
};
window.ready = true;
