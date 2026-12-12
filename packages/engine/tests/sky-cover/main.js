// Sky cover page (tests/specs/sky-cover.mjs): modules/fog/skyCover.js on a known scene, a flat ground with a roof slab over it. A probe plane one metre above the ground
// shows the cover's share of sky at its own world position, seen from straight above, so the picture is the share map: dark under the roof, white in the open.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';
import { skyCover } from '../../modules/fog/skyCover.js';
import { readLayer } from '../../render/backend.js';
import { vec4, positionWorld } from 'three/tsl';

const W = 128, H = 128, HALF = 20;
const renderer = new TG.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false, forceWebGL: true });
renderer.toneMapping = THREE.NoToneMapping;
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, lights: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-sky-cover', urlState: false });
await engine.start();
engine.dev.halt();

const caster = (geo, x, y, z) => { const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial()); m.position.set(x, y, z); m.castShadow = true; engine.scene.add(m); return m; };
// the ground and a roof slab 4 m up, 8 m square, off-centre in x so a flipped axis shows
const casters = [caster(new THREE.PlaneGeometry(100, 100).rotateX(-Math.PI / 2), 0, 0, 0), caster(new THREE.BoxGeometry(8, 0.3, 8), 6, 4, -3)];
const probeMat = new TG.NodeMaterial();
probeMat.depthTest = false; probeMat.toneMapped = false; probeMat.fog = false;
const cover = skyCover(engine);
// the share at the probe plane's own world point, the same call the fog's inject pass makes
probeMat.colorNode = (() => { const s = cover.node(positionWorld, 0); return vec4(s, s, s, 1); })();
const probe = new THREE.Mesh(new THREE.PlaneGeometry(2 * HALF, 2 * HALF).rotateX(-Math.PI / 2), probeMat);
probe.position.y = 1; probe.renderOrder = 999; engine.scene.add(probe);

const rt = new TG.RenderTarget(W, H);
const linear = b => { const c = b / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };

/** The share of sky at world (x, z), 0-1 (the probe's pixel under it); the roof covers x 2..10, z -7..1 */
window.skyCoverRun = async () => {
  cover.draw(new THREE.Vector3(0, 1, 0), HALF + 12);
  for (const c of casters) c.visible = false;
  const cam = engine.camera;
  cam.position.set(0, 1 + 30, 0); cam.up.set(0, 0, -1); cam.lookAt(0, 1, 0);
  cam.fov = 2 * Math.atan(HALF / 30) * 180 / Math.PI; cam.aspect = W / H; cam.near = 1; cam.far = 100; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
  for (let i = 0; i < 3; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  // readLayer, not readRenderTargetPixelsAsync: on WebGL2 a raw readback is bottom row first, which mirrored this page's z and hid a z-mirrored height map
  const px = new Uint8Array(await readLayer(renderer, rt, W, H, 0));
  // top-down with up = -Z: image right = +x, image down = +z (readLayer hands rows back top-first on every backend)
  const at = (x, z) => { const u = Math.round((x / HALF * 0.5 + 0.5) * (W - 1)), v = Math.round((z / HALF * 0.5 + 0.5) * (H - 1)); return +linear(px[(v * W + u) * 4]).toFixed(3); };
  return { on: cover.info(), underRoof: at(6, -3), roofEdgeIn: at(3, -3), outsideLeft: at(-8, -3), outsideFar: at(-15, 12), beyondRoofZ: at(6, 6), mirrorX: at(-6, -3), mirrorZ: at(6, 3) };
};
window.ready = true;
