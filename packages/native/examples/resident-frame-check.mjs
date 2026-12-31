// No reference frame is rendered before the first reveal. Probe GPU depth against
// an independent Three camera and CPU ray intersections only after the native run.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { attachRenderWorld } = await import('../src/scene/residentViews.js');

assert.equal(typeof native.sceneFrames, 'function', 'P0 needs an independent native frame executor');
const width = 192, height = 160, size = 256;
const r = await new NativeRenderer({ width, height }).init();
const scene = new T.Scene(), camera = new T.PerspectiveCamera(56, width/height, .1, 40);
const world = attachRenderWorld(r, scene);
const light = new T.DirectionalLight(0xffffff, 3);
light.position.set(-2, 1, 1);
light.castShadow = true;
light.shadow.mapSize.set(size, size);
light.shadow.camera = new T.OrthographicCamera(-3, 3, 3, -3, .1, 20);
scene.add(light, light.target);
const add = (geometry, color, parent = scene) => {
  const m = new T.Mesh(geometry, new T.MeshStandardMaterial({ color, side: T.DoubleSide, roughness: .52, metalness: .13 }));
  parent.add(m);
  m.castShadow = m.receiveShadow = true;
  return m;
};
const wall = add(new T.PlaneGeometry(6, 5), 0xbababa);
wall.rotation.y = -Math.PI/2;
wall.position.x = 7;
wall.castShadow = false;
const leaf = add(new T.PlaneGeometry(2, 2), 0x29d141);
leaf.rotation.y = -Math.PI/2;
leaf.position.x = 6;
const pixels = new Uint8Array(4*4*4).fill(255);
for (const j of [1, 6, 8, 9, 10, 15]) pixels[j*4+3] = 0;
const map = new T.DataTexture(pixels, 4, 4);
map.needsUpdate = true;
leaf.material.map = map;
leaf.material.alphaTest = .4;
const start = add(new T.BoxGeometry(2, 2, 1), 0xc64a2a);
start.position.z = -6;
const row = new T.Group();
scene.add(row);
const unit = new T.BoxGeometry(.36, .36, .36);
const first = add(unit, 0x203bdb, row);
first.position.set(4.5, -1.42, -1.4);
for (const z of [-.8, -.2]) {
  const next = first.clone();
  next.position.z = z;
  row.add(next);
}
const aim = [6, 0, 0], home = [0, 0, -6];
const pose = (target, steps = 1, move = 0, eye = [0, 0, 0]) => ({ eye, target, steps, offsets: [[0, 0, move]] });
const path = [pose(home), pose(aim, 5), pose(aim, 3, 1.4), pose(home, 5)];
// Use ordinary front faces alongside a double-sided cutout.
wall.material.side = T.FrontSide;
const checks = [];
const v = new T.Vector3();
function probe(frame, cam, p, expected, label) {
  const position = v.copy(p).project(cam);
  const x = Math.floor((position.x*.5+.5)*frame.width);
  const y = Math.floor((.5-position.y*.5)*frame.height);
  assert.ok(x >= 0 && x < frame.width && y >= 0 && y < frame.height, label);
  const index = y*frame.width+x;
  const z = frame.depth[index];
  assert.ok(Math.abs(z-expected) < 0.0001, label + ' depth ' + z + ' expected ' + expected);
  return frame.color?.subarray(index*4,index*4+3);
}
function verify(frame, eye) {
  const cam = camera.clone();
  const sun = light.shadow.camera.clone();
  const dir = light.position.clone().normalize();
  for (const c of [cam,sun]) {
    c.coordinateSystem = T.WebGPUCoordinateSystem;
    c.updateProjectionMatrix();
    c.position.copy(c === cam ? new T.Vector3(...eye) : dir.clone().multiplyScalar(10.05).add(new T.Vector3(...aim)));
    c.lookAt(...aim);
    c.updateMatrixWorld();
  }
  // Orthographic depth varies across a tilted plane. Intersect the actual texel ray.
  const ray = new T.Raycaster();
  const depthAt = (cam, p, w, h, planeX) => {
    const ndc = p.clone().project(cam);
    const x = (Math.floor((ndc.x+1)*w/2)+.5)*2/w-1;
    const y = 1-(Math.floor((1-ndc.y)*h/2)+.5)*2/h;
    ray.setFromCamera(new T.Vector2(x,y), cam);
    const pt = ray.ray.intersectPlane(new T.Plane(new T.Vector3(1,0,0), -planeX), new T.Vector3());
    return pt.project(cam).z;
  };
  for (let j = 0; j < 16; ++j) {
    const p = new T.Vector3(6, Math.floor(j/4)*.5-.75, (j%4)*.5-.75);
    const solid = !!pixels[j*4+3];
    const rgb = probe(frame, cam, p, depthAt(cam,p,width,height,solid?6:7), 'leaf '+j);
    assert.equal(rgb[1] > 2*rgb[0], solid, 'cutout color '+j);
    probe({depth:frame.shadow,width:size,height:size}, sun, p, solid?depthAt(sun,p,size,size,6):1, 'shadow '+j);
  }
  // Compare light received just outside the leaf silhouette, behind a solid and a hole.
  const lit = new T.Vector3(7, .25-.5, -1.25);
  const dark = new T.Vector3(7, .75-.5, -1.25);
  const receiver = p => probe(frame,cam,p,depthAt(cam,p,width,height,7),'receiver')[0];
  assert.ok(receiver(lit) > receiver(dark)*2, 'shadow must affect the receiver');
  checks.push('16 color/depth/shadow samples and receiver');
}
try {
  const original = new Map();
  const forbid = (o,k) => {
    if (typeof o[k] !== 'function') return;
    const fn = o[k];
    original.set(() => { o[k] = fn; }, k);
    o[k] = () => assert.fail('JS renderer re-entry: '+k);
  };
  const base = native.resourceStats();
  let plan;
  try {
    for (const k of ['render','_renderScene','_renderObjects','_submitObjects','_renderObjectDirect','compute']) forbid(r,k);
    for (const k of ['beginPass','endPass','executeStream','sceneViewInstall','sceneViewDraw','sceneViewSelect']) forbid(native,k);
    plan = r._worldViews.prepareFrames(camera, { width, height, moving: [row] });
    let calls = 0;
    const run = native.sceneFrames;
    native.sceneFrames = (...args) => { calls++; return run(...args); };
    original.set(() => { native.sceneFrames = run; }, 'sceneFrames');
    // A hidden JS projector, world traversal or material scan is a failure
    // even if it bypasses the normal renderer entry points.
    const restoreReads = [];
    for (const [object,key] of [[scene,'children'],[row,'children'],[leaf,'material'],[leaf,'geometry'],
      [leaf,'matrixWorld'],[light,'shadow'],[camera,'projectionMatrix']]) {
      const descriptor = Object.getOwnPropertyDescriptor(object,key);
      Object.defineProperty(object,key,{configurable:true,get:()=>assert.fail('JS scene read: '+key)});
      restoreReads.push(()=>Object.defineProperty(object,key,descriptor));
    }
    const frames = (() => {
      try { return plan.render(path,{capture:true}); }
      finally { for (const restore of restoreReads) restore(); }
    })();
    assert.equal(calls,1);
    assert.equal(frames.length,14);
    assert.equal(frames[0].visible,1);
    assert.equal(frames[0].casters,1);
    assert.deepEqual(frames[0].color,frames.at(-1).color);
    assert.deepEqual(frames[0].depth,frames.at(-1).depth);
    assert.deepEqual(frames[0].shadow,frames.at(-1).shadow);
    assert.ok(new Set(frames.map(f=>f.color.toString('base64'))).size >= 8);
    for (const f of [frames[5],frames[8]]) {
      assert.equal(f.visible,5);
      assert.equal(f.casters,4);
      assert.equal(f.mainDraws,3);
      assert.equal(f.shadowDraws,2);
      verify(f,[0,0,0]);
    }
    const view = camera.clone();
    view.coordinateSystem = T.WebGPUCoordinateSystem;
    view.updateProjectionMatrix();
    view.lookAt(...aim);
    view.updateMatrixWorld();
    // Check the front face of each batched child at both parent poses and
    // during motion. A static batch or one moving only its first member fails.
    for (let j=0;j<=3;j++) {
      for (const child of row.children) {
        const z = child.position.z + 1.4*j/3;
        const point = new T.Vector3(4.32,-1.42,z);
        const color = probe(frames[5+j],view,point,point.clone().project(view).z,'moving row');
        assert.ok(color[2] > color[0]*2,'moving row color');
      }
    }
    // The same pixel must reveal the previously covered wall, not just
    // become empty when the first member of the moving batch leaves.
    const occluded = new T.Vector3(4.32,-1.42,-1.4);
    const behind = occluded.clone().multiplyScalar(7/4.32);
    const exposed = probe(frames[8],view,occluded,behind.project(view).z,'uncovered wall');
    assert.ok(exposed[0] > 0 && Math.abs(exposed[2]-exposed[0]) < 2,'uncovered receiver');
    assert.notDeepEqual(frames[5].depth,frames[8].depth);
    assert.notDeepEqual(frames[5].shadow,frames[8].shadow);
    const eye = [.17,.18,.1];
    const other = plan.render([pose(home,1,0,eye),pose(aim,4,0,eye)],{capture:true});
    assert.equal(calls,2);
    assert.notDeepEqual(frames[5].color,other.at(-1).color);
    verify(other.at(-1),eye);
    const read = native.readTexture;
    const noRead = () => assert.fail('readback during ordinary submission');
    native.readTexture = noRead;
    let replay, single;
    try {
      replay = plan.render(path);
      assert.equal(calls,3);
      assert.equal(replay.stats.length,14*4);
      // Rendering the home pose must not rely on a per-frame output array.
      assert.deepEqual(read(replay.color,width,height,{raw:true}),frames[0].color);
      single = plan.render([pose(aim)]);
      assert.equal(calls,4);
      assert.equal(single.color,replay.color);
      assert.equal(single.shadow,replay.shadow);
    } finally { native.readTexture = read; }
    assert.deepEqual(read(single.color,width,height,{raw:true}),frames[5].color);
    const singleDepth = read(single.depth,width,height,{raw:true});
    assert.deepEqual(new Float32Array(singleDepth.buffer,singleDepth.byteOffset,width*height),frames[5].depth);
    // An invalid camera must fail before a pass opens and allow recovery.
    assert.throws(()=>plan.render([pose([0,0,0])]),/resident view direction/);
    plan.render([pose(home)]);
    world.edit(row).setTransform({position:new T.Vector3(0,0,1.4)});
    assert.throws(()=>plan.render([pose(aim)]),/stale frame program/);
    const old = plan;
    plan = r._worldViews.prepareFrames(camera,{width,height,moving:[row]});
    assert.throws(()=>old.render([pose(aim)]),/stale frame program/);
    const changed = plan.render([pose(aim)],{capture:true})[0];
    assert.deepEqual(changed.color,frames[8].color);
    assert.deepEqual(changed.depth,frames[8].depth);
    assert.deepEqual(changed.shadow,frames[8].shadow);
    // Unsupported materials must be reported without losing already
    // allocated resources, emitting a substitute draw or entering Three.
    leaf.material.transparent = true;
    plan = r._worldViews.prepareFrames(camera,{width,height});
    assert.ok(plan.render([{eye:[0,0,0],target:aim}]).stats[0]);
    leaf.material.transparent = false;
    leaf.material.alphaHash = true;
    assert.throws(()=>r._worldViews.prepareFrames(camera,{width,height}),/unsupported geometry, callback or standard material/);
    leaf.material.alphaHash = false;
    plan = r._worldViews.prepareFrames(camera,{width,height});
    assert.deepEqual(plan.render([{eye:[0,0,0],target:aim}],{capture:true})[0].color,changed.color);
    assert.equal(r.frame.describe().memory.aliasViolations,0);
    assert.equal(r.info.render.drawCalls,0);
  } finally {
    for (const restore of original.keys()) restore();
    plan?.dispose();
    plan?.dispose();
  }
  const final = native.resourceStats();
  for (const k of ['handles','uniforms','framebuffers','readbacks']) assert.equal(final[k],base[k],k);
} finally {
  scene.traverse(o=>{o.geometry?.dispose();o.material?.dispose();});
  map.dispose();
  await r.dispose();
}
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error + receipt.counts.corruption,0);
assert.equal(receipt.liveHandles + receipt.outstanding.total,0);
assert.equal(receipt.unreleasedAtShutdown.uniforms + receipt.unreleasedAtShutdown.resHandles,0);
assert.equal(receipt.observed.deviceLost,false);
console.log('resident frames OK',checks,receipt.adapter,receipt.observed,receipt.counts);
