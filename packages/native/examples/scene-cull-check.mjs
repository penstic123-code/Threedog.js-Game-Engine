#!/usr/bin/env node
// The native drawing pipeline (src/scene/NativeDrawingPipeline.js: one scene gather per outermost render, cull / z / sort in C++) builds exactly the render lists
// three's own StandardDrawingPipeline builds. Verify mode re-projects every pass through three's path and compares item by item (object, material, group,
// groupOrder, renderOrder, z bit for bit, clippingContext, the light list); any difference throws native-scene-cull-mismatch.
// 1. A small scene with every case the gather has to get right: multi-material groups (one hidden), Line, Points, Sprites with an off-centre pivot, an InstancedMesh
//    whose own bounding sphere differs from its geometry's (cull by one, z by the other), Groups with renderOrder and layers the camera does not see, an LOD and a
//    ClippingGroup and a class with its own intersectsFrustum (all three's path), frustumCulled = false off screen, a hidden subtree, equal z ties, lights inside
//    and outside fallback subtrees, a shadow-casting light and a post pipeline (nested renders reuse the gather), a second camera with other layers, a mesh with its own
//    layers.test (the occlusion culler's hiding: three's path, one draw fewer for the main camera only), an edit
//    between two top-level renders of one frame (must be gathered again), sortObjects = false and a custom sort (three's path for the whole list).
//    The same renders also run the draw records (src/scene/records.js, on by default): a texture background (three's Background.js queues its mesh with
//    clippingContext null), an enabled ClippingGroup whose plane moves every frame (clippingContext version changes), and finally three's own
//    StandardDrawingPipeline swapped in the way three's meshlet examples swap theirs (the records belong to the renderer, not the pipeline).
// 2. The fixed scene (scene/cppscene.js) through a Quality tier for --frames frames (default low, 300).
// Usage: node examples/scene-cull-check.mjs [--frames 300] [--quality low]
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
const THREE = await import('three');
const { ClippingGroup, RenderPipeline, StandardDrawingPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const frames = +flag('--frames', 300), tier = flag('--quality', 'low');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

// ---- 1. small scene, with forward and reversed depth (reversed flips the z three sorts by: scene_cull.cpp's reversed branch)
for (const reversedDepthBuffer of [false, true]) {
  const depthTag = reversedDepthBuffer ? ' (reversed depth)' : '';
  const renderer = await new NativeRenderer({ width: 160, height: 120, reversedDepthBuffer }).init();
  renderer.shadowMap.enabled = true;
  const pipe = renderer.drawingPipeline;
  pipe.verify = true;
  const scene = new THREE.Scene();
  const bg = new THREE.DataTexture(new Uint8Array([40, 60, 90, 255, 90, 120, 160, 255, 160, 190, 220, 255, 60, 80, 70, 255]), 2, 2);
  bg.mapping = THREE.EquirectangularReflectionMapping; bg.needsUpdate = true;
  scene.background = bg;
  const mat = c => new THREE.MeshStandardMaterial({ color: c });
  const glass = c => new THREE.MeshStandardMaterial({ color: c, transparent: true, opacity: 0.5 });
  const box = new THREE.BoxGeometry(1, 1, 1);
  const sun = new THREE.DirectionalLight(0xffffff, 2);
  sun.position.set(3, 8, 2); sun.castShadow = true;
  scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x443322, 0.5));

  const multi = new THREE.Mesh(box.clone(), [mat(0xff0000), mat(0x00ff00), glass(0x0000ff), mat(0xffff00), mat(0x00ffff), mat(0xff00ff)]);
  multi.material[3].visible = false;
  multi.position.set(-2, 0, 0); multi.castShadow = true;
  scene.add(multi);
  for (let k = 0; k < 6; k++) {   // equal z ties: same position, same geometry; transparent and opaque
    const m = new THREE.Mesh(box, k & 1 ? glass(0x88ff88) : mat(0x8888ff));
    m.position.set(0, 0, -1);
    scene.add(m);
  }
  const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(0, 0, 0), new THREE.Vector3(1, 1, 0)]), new THREE.LineBasicMaterial());
  const points = new THREE.Points(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(1, 0, 0), new THREE.Vector3(1.5, 0.5, 0)]), new THREE.PointsMaterial());
  scene.add(line, points);
  for (let k = 0; k < 4; k++) {
    const s = new THREE.Sprite(new THREE.SpriteMaterial({ color: 0xffffff, transparent: k & 1 }));
    s.center.set(k * 0.3, 1 - k * 0.2);
    s.position.set(2 + k * 0.5, 1, k - 2);
    scene.add(s);
  }
  const inst = new THREE.InstancedMesh(new THREE.SphereGeometry(0.3), mat(0xcccccc), 8);
  for (let k = 0; k < 8; k++) inst.setMatrixAt(k, new THREE.Matrix4().makeTranslation(k * 1.5 - 5, 2, -3));
  inst.position.set(0.5, 0, 0);
  scene.add(inst);

  const g1 = new THREE.Group(); g1.renderOrder = 3;
  const g2 = new THREE.Group(); g2.renderOrder = -2; g2.layers.set(2);   // the main camera does not see g2's layer: its children keep g1's groupOrder
  const g3 = new THREE.Group(); g3.renderOrder = 7;
  g1.add(new THREE.Mesh(box, glass(0xff8800)), g2);
  g2.add(new THREE.Mesh(box, mat(0x0088ff)), g3);
  g3.add(new THREE.Mesh(box, glass(0x88ff00)));
  g1.children[0].position.set(0, 1, 0);
  g1.children[0].renderOrder = 5;
  scene.add(g1);

  const lod = new THREE.LOD();
  const lodNear = new THREE.Mesh(box, mat(0xffffff)), lodFar = new THREE.Mesh(box, mat(0x444444));
  lodNear.add(new THREE.PointLight(0xffaa00, 1, 5));   // a light inside a fallback subtree: the light list keeps three's order
  lod.addLevel(lodNear, 0); lod.addLevel(lodFar, 8);
  lod.position.set(-3, 0, -4);
  scene.add(lod);
  scene.add(new THREE.PointLight(0x00aaff, 1, 5));
  const maskedLight = new THREE.PointLight(0x00ffaa, .5, 5);
  maskedLight.layers.test = () => false;
  maskedLight.add(new THREE.PointLight(0xaaff00, .25, 4));
  scene.add(maskedLight); // the light is masked, its child is still visible
  const clip = new ClippingGroup(); clip.enabled = false;
  clip.add(new THREE.Mesh(box, mat(0x777777)));
  clip.position.set(3, -1, -2);
  scene.add(clip);
  const plane = new THREE.Plane(new THREE.Vector3(1, 0, 0), 0);
  const clipOn = new ClippingGroup(); clipOn.clippingPlanes = [plane];
  clipOn.add(new THREE.Mesh(box, mat(0xaa7744)), new THREE.Mesh(box, mat(0x44aa77)));
  clipOn.children[1].position.set(0.6, 0.3, 0);
  clipOn.position.set(-1, 1, 2);
  scene.add(clipOn);
  class OwnTest extends THREE.Mesh { intersectsFrustum() { return true; } }
  const own = new OwnTest(box, mat(0x123456)); own.position.set(0, 50, 0);
  scene.add(own);
  const unculled = new THREE.Mesh(box, mat(0x654321)); unculled.frustumCulled = false; unculled.position.set(0, -40, 0);
  scene.add(unculled);
  const hidden = new THREE.Group(); hidden.visible = false; hidden.add(new THREE.Mesh(box, mat(0xff0000)));
  scene.add(hidden);
  const layered = new THREE.Mesh(box, mat(0x00ff00)); layered.layers.set(2); layered.position.set(1, 0, 1);
  scene.add(layered);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), mat(0x999999));
  floor.position.y = -1; floor.receiveShadow = true;
  scene.add(floor);

  const camera = new THREE.PerspectiveCamera(60, 160 / 120, 0.1, 100);
  const camera2 = new THREE.PerspectiveCamera(40, 1, 0.5, 30);
  camera2.layers.enableAll();
  const post = new RenderPipeline(renderer);
  post.outputNode = pass(scene, camera);

  for (let f = 0; f < 30; f++) {
    const t = f / 30 * Math.PI * 2;
    camera.position.set(Math.cos(t) * 8, 2 + Math.sin(t), Math.sin(t) * 8); camera.lookAt(0, 0, 0);
    camera2.position.set(-Math.cos(t) * 5, 3, -Math.sin(t) * 5); camera2.lookAt(0, 0, 0);
    multi.rotation.y = t; g2.position.x = Math.sin(t);
    plane.constant = Math.sin(t) * 0.5 - 1;
    renderer.beginFrame();
    post.render();                       // nested: the scene pass and the shadow pass inside one outermost render
    inst.position.z = Math.sin(t) * 2;   // edited between two top-level renders of one frame: the second must see it
    renderer.render(scene, camera2);
  }
  check(pipe.stats.native > 60 && pipe.stats.verified === pipe.stats.native, `small scene${depthTag}: ${pipe.stats.native} native projections, all ${pipe.stats.verified} equal to three's; ${pipe.stats.fallback} whole-list fallbacks (post quads)`);

  // a mesh hidden from the main camera by its own layers.test, the way engine/render/occlusion.js hides an occluded mesh: three's path decides it (the C++ cull only
  // compares masks), so the main camera's list leaves it out (verify mode checks the list against three's) and one draw fewer goes out; the second camera still draws it
  const watched = new THREE.Mesh(box, mat(0xff00ff)); watched.position.set(0, 0.5, 0.5);
  scene.add(watched);
  const draws = cam => { renderer.beginFrame(); const d0 = renderer.info.render.drawCalls; renderer.render(scene, cam); return renderer.info.render.drawCalls - d0; };
  const shown = draws(camera), shown2 = draws(camera2);
  watched.layers.test = function (layers) { return layers !== camera.layers && THREE.Layers.prototype.test.call(this, layers); };
  const hidden1 = draws(camera), drawnAtHidden = renderer.drawnAt.get(watched) === renderer.info.frame, hidden2 = draws(camera2);
  delete watched.layers.test;
  check(hidden1 === shown - 1 && !drawnAtHidden && hidden2 === shown2, `a mesh hidden by its own layers.test${depthTag}: main camera ${shown} -> ${hidden1} draws, second camera ${shown2} -> ${hidden2}`);
  watched.removeFromParent();

  const before = { ...pipe.stats };
  renderer.sortObjects = false;
  renderer.render(scene, camera);
  renderer.sortObjects = true;
  renderer.setOpaqueSort((a, b) => a.id - b.id);
  renderer.render(scene, camera);
  renderer.setOpaqueSort(null);
  check(pipe.stats.native === before.native && pipe.stats.fallback >= before.fallback + 2,   // + the nested shadow pass of each
    `sortObjects = false and a custom sort go through three's path${depthTag}`);

  // three's own pipeline swapped in (as webgpu_meshlets* do): the native cull is out of the loop, the draw records still run
  renderer.drawingPipeline = new StandardDrawingPipeline();
  // The earlier ties use distinct material instances. A shared shadow override
  // no longer combines their source uniforms. Exercise genuine reuse instead.
  const shared = mat(0x8899bb);
  for (const x of [-0.7, 0.7]) {
    const m = new THREE.Mesh(box, shared);
    m.position.x = x;
    scene.add(m);
  }
  for (let f = 0; f < 3; f++) { renderer.beginFrame(); post.render(); renderer.render(scene, camera2); }
  const records = renderer.records.summary();
  // Debug command stepping flushes each draw and deliberately disables replay.
  if (renderer.backend._stream.step) {
    check(records.fast === 0 && records.reasons.some(x => x.reason === 'stream step mode' && x.count > 0),
      `swapped drawing pipeline${depthTag}: single-step draws use the debug stream`);
  } else {
    check(records.fast > 0, `swapped drawing pipeline${depthTag}: frames render, ${records.fast} draws took the record path`);
  }
  await renderer.dispose();
}

// ---- 2. fixed scene through a Quality tier
{
  const { build, SIZE } = await import('../scene/cppscene.js');
  const { Quality, presetSettings } = await import('../src/quality.js');
  const { scene, camera, step } = build();
  const renderer = await new NativeRenderer({ ...SIZE }).init();
  renderer.shadowMap.enabled = true;
  const pipe = renderer.drawingPipeline;
  pipe.verify = true;
  const quality = new Quality(renderer, { settings: () => presetSettings(tier === 'auto' || !tier ? 'high' : tier), log: false, exposure: { ev100: exposureToEv100(1) } });
  await quality.prepare(scene, camera);
  for (let f = 0; f < frames; f++) { renderer.beginFrame(); step(f); quality.render(scene, camera); }
  renderer.readPixels();
  check(pipe.stats.native >= frames && pipe.stats.verified === pipe.stats.native, `fixed scene, quality ${tier}, ${frames} frames: ${pipe.stats.native} native projections (${(pipe.stats.native / frames).toFixed(1)} per frame), all equal to three's`);
  await renderer.dispose();
}

if (failed) process.exit(1);
console.log('ok');
process.exit(0);
