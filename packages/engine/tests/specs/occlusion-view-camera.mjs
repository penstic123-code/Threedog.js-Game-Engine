// render/occlusion.js decides "is this the picture's camera" by the camera the frame pass draws with (render/passCompile.js framePassOf), else engine.camera.
// In the browser those are the same object, so nothing changes; 3dog.native's Quality draws from a camera of its own, and there the frame pass's camera is the one
// whose draws count. Node test with a stand-in engine: the box proxy's onBeforeRender and the hidden-mesh layers test.
import * as THREE from 'three/webgpu';
import { Occlusion } from '../../render/occlusion.js';
import { setFramePass } from '../../render/passCompile.js';

const url = '/tests/threads/';

function rig() {
  const camera = new THREE.PerspectiveCamera(), renderer = { getContext: () => ({ isContextLost: () => true }), isOccluded: () => true };
  const engine = { camera, scene: new THREE.Scene(), renderer, events: { on: () => ({ remove() {} }) }, onBeforeDraw: () => ({ remove() {} }) };
  const occ = new Occlusion(engine);
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
  const item = occ.watch([mesh], new THREE.Box3(new THREE.Vector3(-1, -1, -1), new THREE.Vector3(1, 1, 1)));
  occ.enabled = true;
  const proxy = [...occ._items][0].proxy, it = [...occ._items][0];
  return { engine, occ, proxy, it, renderer, item };
}

export const specs = [{
  name: 'occlusion view camera: the engine camera counts without a frame pass, the frame pass camera counts with one, a third camera never does',
  url,
  async run({ check }) {
    const { engine, occ, proxy, it, renderer } = rig();
    const other = new THREE.PerspectiveCamera();
    it.runs = 0; proxy.onBeforeRender(renderer, null, engine.camera);
    check('browser: a draw by engine.camera is counted (the box is occluded: runs 1)', it.runs === 1 && it.drawn === occ._frameNo);
    it.runs = 0; proxy.onBeforeRender(renderer, null, other);
    check('another camera (a shadow camera, a probe) is not counted', it.runs === 0);
    const own = new THREE.PerspectiveCamera();   // native: the camera Quality's pass draws from
    setFramePass(renderer, { camera: own });
    it.runs = 0; proxy.onBeforeRender(renderer, null, own);
    check('native: with a frame pass, a draw by its camera is counted', it.runs === 1);
    it.runs = 0; proxy.onBeforeRender(renderer, null, engine.camera);
    check('native: the game camera is no longer the one drawn with, so its draw is not counted', it.runs === 0);
    const hidden = new THREE.Layers();
    check('hidden meshes: the frame pass camera sees them as hidden (its layers object), another camera uses three\'s test', occ._unseen.call(new THREE.Layers(), own.layers) === false && occ._unseen.call(hidden, other.layers) === true);
    setFramePass(renderer, null);
    check('without a frame pass the engine camera\'s layers are the hidden-mesh ones again', occ._unseen.call(new THREE.Layers(), engine.camera.layers) === false);
    occ.dispose();
  },
}];
