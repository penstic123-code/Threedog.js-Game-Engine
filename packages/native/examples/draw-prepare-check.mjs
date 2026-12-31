#!/usr/bin/env node
// A game that draws itself (createEngine({ draw })): engine.gfx.prepare must compile what the frame then draws. Nothing runs engine.gfx.post's chain on
// native when the game draws, so no chain may be built: a built one names its scene pass as the frame pass (engine/render/passCompile.js), prepare then
// compiles for that pass's target and merged context, and the first frame builds every prepared material again for the game's own target.
// Counts, after prepare, the first frames' shader programs, pipelines, node-graph builds and new render objects (three's RenderObjects): all must be 0.
import '../src/register.js';
const THREE = await import('three/webgpu');
const { color, positionWorld, sin, float } = await import('three/tsl');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

let failed = false;
const check = (ok, msg) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
let engine;
engine = createEngine({ title: 'draw-prepare', name: 'draw-prepare', width: 320, height: 180, headless: true, lights: false, draw: (s, c) => engine.renderer.render(s, c) });
const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(4, 8, 3); sun.castShadow = true;
const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x668866 })); ground.receiveShadow = true;
engine.scene.add(sun, ground);
engine.camera.position.set(3, 3, 6); engine.camera.lookAt(0, 0.5, 0);
const step = () => runFrames(engine, 1);
try {
  await engine.start();
  for (let i = 0; i < 5; i++) await step();
  check(!engine.gfx.post._pipe, 'no post chain is built while the game draws');
  check(engine.describe().render.post.every(p => !p.on), `every post effect reads held (${JSON.stringify(engine.describe().render.post.map(p => [p.name, p.held]))})`);

  const be = engine.renderer.backend, objs = engine.renderer._objects;
  const cost = { programs: 0, pipelines: 0, builders: 0, renderObjects: 0 };
  for (const [fn, n] of [['createProgram', 'programs'], ['createRenderPipeline', 'pipelines'], ['createNodeBuilder', 'builders']]) { const o = be[fn].bind(be); be[fn] = (...a) => { cost[n]++; return o(...a); }; }
  const co = objs.createRenderObject.bind(objs);
  objs.createRenderObject = (...a) => { cost.renderObjects++; return co(...a); };
  const take = () => { const c = { ...cost }; for (const k of Object.keys(cost)) cost[k] = 0; return c; };

  // materials with node colours no earlier run in this process compiled (each one a new shader source)
  const g = new THREE.Group();
  for (let i = 0; i < 4; i++) {
    const m = new THREE.MeshStandardNodeMaterial({ roughness: 0.6 });
    m.colorNode = color(0.3, 0.5, 0.7).mul(sin(positionWorld.x.mul(float(0.37 * (i + 7)))).mul(0.4).add(0.6));
    const o = new THREE.Mesh(new THREE.SphereGeometry(0.3, 16, 12), m); o.position.set(i - 2, 0.3, 0); o.castShadow = true;
    g.add(o);
  }
  await engine.gfx.prepare(g);
  const prep = take();
  engine.scene.add(g);
  for (let i = 0; i < 3; i++) await step();
  const frame = take();
  check(prep.pipelines > 0 && prep.renderObjects > 0, `prepare built the new materials (${JSON.stringify(prep)})`);
  check(frame.programs === 0 && frame.pipelines === 0 && frame.builders === 0 && frame.renderObjects === 0, `the frames after prepare build nothing again (${JSON.stringify(frame)})`);
  // New geometry may share an already compiled material. Check the first visible
  // frames incur neither a new pipeline nor a deferred vertex/index allocation.
  const chunks = [0, 1, 2].map(i => {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.2, 0.2), g.children[0].material);
    mesh.name = 'chunk-' + i;
    mesh.position.set(i - 1, 0.3, 0.5);
    return mesh;
  });
  const uploads = new Set();
  for (const method of ['createAttribute', 'createIndexAttribute']) {
    const original = be[method].bind(be);
    be[method] = (...args) => { uploads.add(args[0]); return original(...args); };
  }
  await engine.gfx.prepare(chunks, { perFrame: 1 });
  const buffers = chunks.flatMap(o => [o.geometry.index, o.geometry.attributes.position]);
  check(buffers.every(a => uploads.has(a)), 'all shared-material chunk positions and indices uploaded before insertion');
  uploads.clear();
  take();
  engine.scene.add(...chunks);
  await step(); await step();
  const drawn = take();
  check(!buffers.some(a => uploads.has(a)) && drawn.pipelines === 0 && drawn.programs === 0,
    `prepared chunk geometry reused on the first frames (${JSON.stringify(drawn)})`);
} finally { await engine.dispose(); }
// Quality compiles the whole starting scene, including surfaces behind the camera.
// First seeing those surfaces must reuse the same clustered light storage.
engine = createEngine({ title: 'turn', name: 'turn', width: 480, height: 270, headless: true, lights: false,
  quality: { preset: 'high', rt: false, ddgi: false, upscaler: 'off', log: false } });
try {
  const wall = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ roughness: 0.71 }));
  const sign = new THREE.Mesh(wall.geometry, new THREE.MeshStandardNodeMaterial({ colorNode: color(0.2, 0.4, 0.9) }));
  // A cutout needs a different node graph on the shared AO override.
  sign.material.alphaTest = 0.4;
  sign.material.opacityNode = sin(positionWorld.y.mul(8)).mul(0.5).add(0.5);
  wall.position.set(-0.7, 0, 4); sign.position.set(0.7, 0, 4);
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial());
  floor.position.y = -1;
  const daylight = new THREE.DirectionalLight();
  daylight.castShadow = wall.receiveShadow = sign.receiveShadow = floor.receiveShadow = true;
  engine.scene.add(wall, sign, floor, new THREE.PointLight(0xffffff, 10), daylight);
  engine.camera.position.set(0, 0, 0); engine.camera.lookAt(0, 0, -1);
  const compiled = new Set(), late = [];
  const sizes = new Set();
  let turning = false, drawn = 0;
  wall.onBeforeRender = sign.onBeforeRender = (renderer, scene, camera, geometry, material) => {
    const target = renderer.getRenderTarget();
    if (material === wall.material || material === sign.material) sizes.add(target.width + 'x' + target.height);
    drawn++;
  };
  engine.renderer.debug.onNodeBuilderCreated = (_, ro) => {
    if (ro.object !== wall && ro.object !== sign) return;
    if (ro.material !== ro.object.material && ro.material !== engine.quality._aoPrePass.overrideMaterial) return;
    if (turning) late.push(ro.material.type);
    else if (ro.material === ro.object.material) compiled.add(ro.object);
  };
  await engine.start();
  drawn = 0;
  await step();
  check(compiled.size === 2, 'startup compiled offscreen standard and node materials');
  check(drawn === 0, 'the starting view excludes both surfaces');
  turning = true;
  engine.camera.lookAt(0, 0, 4);
  await step();
  check(drawn >= 2, 'the new view drew both surfaces');
  check(sizes.size === 1 && sizes.has('480x270'), 'startup and drawing use the same light grid size: ' + [...sizes]);
  check(late.length === 0, 'no material rebuild when turning the camera: ' + JSON.stringify(late));
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
