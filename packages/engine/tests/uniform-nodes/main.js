// Uniform nodes page (tests/specs/uniform-nodes.mjs): engine.gfx.uniforms are three's own uniform() nodes. Two engines on one page, each drawing
// a plane whose colour reads one engine uniform, in two ways:
//  direct: the game puts the node itself into a node material (colorNode = engine.gfx.uniforms.uWeatherCloud)
//  patch:  one built-in-style patch object shared by both engines ('color' slot, c.fx.uniform('uWeatherCloud')): resolved to the compiling
//          engine's node, and in the 'color' slot the material has no node property of its own (the case that froze object-group uniforms)
// Changing one engine's .value after a few frames must move that engine's picture and leave the other's alone.
import * as TG from 'three/webgpu';
import { vec4, vec3 } from 'three/tsl';
import { createEngine } from '../../index.js';
import { patchMaterial } from '../../render/patches.js';

const W = 32, H = 24;
const make = async id => {
  const e = createEngine({ canvas: document.getElementById(id), lights: false, pixelRatio: 1, adaptiveResolution: false,
    ui: { loading: false }, saveKey: 'test-uniform-nodes-' + id, urlState: false });
  await e.start();
  e.dev.halt();
  return e;
};
const A = await make('a'), B = await make('b');
window.engines = { A, B };
window.engine = A;   // the test runner waits for window.engine

const cam = new TG.PerspectiveCamera(50, W / H, 0.1, 100); cam.position.set(0, 0, 3); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
const quad = m => { const s = new TG.Scene(); s.add(new TG.Mesh(new TG.PlaneGeometry(4, 4), m)); return s; };
const RT = new WeakMap();
/** n frames of `scene` on engine e's renderer, mean grey of the last one */
const frames = async (e, scene, n) => {
  const r = e.renderer; let rt = RT.get(r); if (!rt) RT.set(r, rt = new TG.RenderTarget(W, H));
  let b;
  for (let i = 0; i < n; i++) {
    r.setRenderTarget(rt); r.setClearColor(0, 1); r.render(scene, cam);
    b = new Uint8Array(await r.readRenderTargetPixelsAsync(rt, 0, 0, W, H)); r.setRenderTarget(null);
  }
  let s = 0; for (let i = 0; i < b.length; i += 4) s += (b[i] + b[i + 1] + b[i + 2]) / 3;
  return +(s / (W * H)).toFixed(2);
};

// the built-in-patch form: one object for both engines, the engine uniform named, not held
const shared = { name: 'cloudGrey', slot: 'color', uniforms: { uWeatherCloud: A.gfx.uniforms.uWeatherCloud },
  tsl: c => c.tsl.vec4(c.color.rgb.mul(c.fx.uniform('uWeatherCloud')), c.color.a) };
const SCENES = {
  direct: e => { const m = new TG.MeshBasicNodeMaterial(); m.colorNode = vec4(vec3(e.gfx.uniforms.uWeatherCloud), 1); return quad(m); },
  patch: e => { const m = new TG.MeshBasicNodeMaterial({ color: 0xffffff }); patchMaterial(m, [shared]); return quad(m); },
};

window.uniformNodes = async () => {
  const out = {
    isNode: !!A.gfx.uniforms.uWeatherCloud.isNode,
    ownSet: A.gfx.uniforms.uWeatherCloud !== B.gfx.uniforms.uWeatherCloud && A.gfx.uniforms.uTime !== B.gfx.uniforms.uTime,
  };
  for (const [name, make] of Object.entries(SCENES)) {
    for (const [who, E, other] of [['A', A, B], ['B', B, A]]) {
      A.gfx.uniforms.uWeatherCloud.value = 1; B.gfx.uniforms.uWeatherCloud.value = 1;
      const sE = make(E), sO = make(other);
      const before = [await frames(E, sE, 3), await frames(other, sO, 3)];
      E.gfx.uniforms.uWeatherCloud.value = 0.25;   // only this engine's node
      const after = [await frames(E, sE, 4), await frames(other, sO, 4)];
      out[`${name}${who}`] = { before, after, moved: +(before[0] - after[0]).toFixed(2), otherMoved: +(before[1] - after[1]).toFixed(2) };
    }
  }
  A.gfx.uniforms.uWeatherCloud.value = 0.25; B.gfx.uniforms.uWeatherCloud.value = 0.25;
  return out;
};
