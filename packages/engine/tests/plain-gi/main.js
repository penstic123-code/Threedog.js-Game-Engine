// A plain three.js page beside the engine's default picture: the showcase inn built by its own code (examples/showcase-inn), lit with nothing but what three's
// documentation shows for global-looking light: a PMREM of a sky, one directional sun with a shadow map, and GTAO (the GTAONode doc-comment's builtinAOContext
// recipe). It is a yardstick for shots (?cam=lobby_sunpatch&preset=low|high), not a test: the engine's default should look like this or better, never worse.
// The sun is the engine's own golden-hour sun for that view (direction, colour and intensity read from it), the sky is three's SkyMesh with that sun; exposure is a fixed number.
import * as THREE from 'three/webgpu';
import { pass, mrt, normalView, screenUV, builtinAOContext, uniform } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import { createMaterials } from '../../examples/showcase-inn/materials.js';
import { Builder } from '../../examples/showcase-inn/build.js';
import { buildInn } from '../../examples/showcase-inn/inn.js';
import { buildFurniture } from '../../examples/showcase-inn/furniture.js';
import { buildOutside } from '../../examples/showcase-inn/outside.js';
import { VIEWS } from '../../examples/showcase-inn/views.js';

const q = new URLSearchParams(location.search), cam = q.get('cam') ?? 'lobby_sunpatch', low = q.get('preset') === 'low', view = VIEWS[cam];
const renderer = new THREE.WebGPURenderer({ canvas: document.getElementById('view'), antialias: !low });
renderer.setPixelRatio(1); renderer.setSize(1280, 720, false);
renderer.toneMapping = THREE.NeutralToneMapping; renderer.toneMappingExposure = 0.1;
renderer.shadowMap.enabled = true; renderer.shadowMap.type = THREE.PCFSoftShadowMap;
await renderer.init();

const scene = new THREE.Scene();
const root = new THREE.Group(); scene.add(root);
const b = new Builder(createMaterials(), root); buildInn(b); buildFurniture(b); buildOutside(b); b.finish();
root.traverse(o => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });

// the sun: the engine's golden-hour sun at this view (offset from its target, intensity, colour)
const sun = new THREE.DirectionalLight(0xfff4a2, 54.46);
sun.position.set(4.5 - 133.37, 0.6 + 22.52, -4.5 + 73.68); sun.target.position.set(4.5, 0.6, -4.5);
sun.castShadow = true; sun.shadow.mapSize.set(low ? 1024 : 2048, low ? 1024 : 2048);
Object.assign(sun.shadow.camera, { left: -30, right: 30, top: 30, bottom: -30, near: 1, far: 250 }); sun.shadow.bias = -0.0001; sun.shadow.normalBias = 0.025;
scene.add(sun, sun.target);

// the sky: three's SkyMesh with the sun's direction, filtered once into the environment (PMREM)
const sky = new SkyMesh(); sky.scale.setScalar(10000);
const dir = sun.position.clone().sub(sun.target.position).normalize();
sky.sunPosition.value.copy(dir);
const skyScene = new THREE.Scene(); skyScene.add(sky);
const pmrem = new THREE.PMREMGenerator(renderer);
scene.environment = pmrem.fromScene(skyScene, 0, 0.1, 100000, { size: low ? 256 : 512 }).texture;
scene.environmentIntensity = 12;
scene.background = new THREE.Color(0x9fb4d0);

const camera = new THREE.PerspectiveCamera(view.fov, 16 / 9, 0.1, 3000);
camera.position.set(...view.position); camera.lookAt(...view.lookAt);

const prePass = pass(scene, camera); prePass.setMRT(mrt({ output: normalView }));
const aoPass = ao(prePass.getTextureNode('depth'), prePass.getTextureNode(), camera);
aoPass.resolutionScale = low ? 0.5 : 1;
const scenePass = pass(scene, camera);
scenePass.contextNode = builtinAOContext(aoPass.getTextureNode().sample(screenUV).r);
const pipeline = new THREE.RenderPipeline(renderer); pipeline.outputNode = scenePass;
for (let i = 0; i < 6; i++) { pipeline.render(); await new Promise(requestAnimationFrame); }
window.engine = { ready: true, dev: { state: { applied: true } }, onFrame: f => { requestAnimationFrame(() => f()); return { remove() {} }; }, view: {} };   // only so the shot tool sees a finished page
window.ready = true;
