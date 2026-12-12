// Two renderers on one page (tests/specs/quad-camera.mjs): the engine's own renderer (reversed depth buffer) and a plain WebGPURenderer (forward depth) each
// draw a RenderPipeline (a scene pass into the output quad). three's full-screen quads share one module-level camera, so the reversed marker one renderer leaves on it
// must not clip the other's output quad away.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { pass, vec4 } from 'three/tsl';
import { createEngine } from '../../index.js';

const engine = window.engine = createEngine({ canvas: document.getElementById('view'), lights: false, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false },
  saveKey: 'test-quad-camera', urlState: false });
await engine.start();
engine.dev.halt();
engine.gfx.post.add({ name: 'chain', node: input => input });   // an effect makes the engine's own frame a RenderPipeline, whose output quad marks the shared camera

const plain = new TG.WebGPURenderer({ canvas: Object.assign(document.createElement('canvas'), { width: 64, height: 48 }), antialias: false, forceWebGL: true });
await plain.init();
plain.setSize(64, 48, false);
const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, 64 / 48, 0.1, 50);
scene.background = new THREE.Color(0, 0, 0);
scene.add(new THREE.Mesh(new THREE.BoxGeometry(6, 6, 6), new THREE.MeshBasicMaterial({ color: 0x00ff00 })));
camera.position.set(0, 0, 4); camera.lookAt(0, 0, 0);
// a scene pass into the output quad, the way the engine's own chain is built
const pipeline = new TG.RenderPipeline(plain, pass(scene, camera));

/** The centre pixel of a canvas drawn in this task */
const centre = c => { const k = document.createElement('canvas'); k.width = c.width; k.height = c.height; const g = k.getContext('2d', { willReadFrequently: true }); g.drawImage(c, 0, 0);
  return [...g.getImageData(c.width >> 1, c.height >> 1, 1, 1).data]; };

window.twoRenderers = async () => {
  const out = { reversed: [engine.renderer.reversedDepthBuffer, plain.reversedDepthBuffer], plain: [], engine: [] };
  for (let i = 0; i < 3; i++) {
    engine.gfx.renderOnce();                 // the engine's frame first: it marks the shared quad camera reversed
    out.markAfterEngine = (out.markAfterEngine ?? []).concat(new TG.QuadMesh().camera._reversedDepth);
    pipeline.render(); out.plain.push(centre(plain.domElement));   // the plain renderer's output quad right after
    out.engine.push(centre(engine.renderer.domElement));
  }
  return out;
};
window.ready = true;
