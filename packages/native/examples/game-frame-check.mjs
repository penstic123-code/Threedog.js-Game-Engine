// Exercise the actual launcher, including borrowed scenes. No custom driver.
import '../src/register.js';
import assert from 'node:assert/strict';
const { runGame, THREE: T } = await import('../src/index.js');
const { native } = await import('../src/addon.js');
const { inspectOptimizations } = await import('../src/scene/optimizationReport.js');
const { Quality } = await import('../src/quality.js');
const frame = native.sceneFrames, present = native.present;
const borrowed = process.argv.includes('--borrowed');
const windowed = !process.argv.includes('--headless');
const pictures = [], stats = [];
const swap = process.argv.includes('--swap');
let report, oldEdit, restored, errors=0;
let game, calls = 0, presentations = 0, publications = 0, forbidden = 0;
const trap = () => { ++forbidden; throw Error('unexpected JS rendering'); };
Quality.prototype.render = trap;
native.sceneFrames = (...args) => {
  const result = frame(...args);
  if (args[1] instanceof Float64Array) publications++;
  else if (args[2] !== null) {
    ++calls;
    const b = game.renderer.backend;
    const output = args[3];
    assert.equal(output[0], b._frame.color, 'must draw to the actual screen');
    if (windowed && calls>10) return result; // present unobserved frames too
    const pixels = native.readTexture(output[0], b._frame.width, b._frame.height);
    const k = (Math.floor(b._frame.height/2)*b._frame.width + Math.floor(b._frame.width/2))*4;
    pictures.push([...pixels.slice(k,k+3)]);
    stats.push(Array.from(result));
  }
  return result;
};
native.present = (...args) => { const result = present(...args); ++presentations; return result; };
await runGame({ ...(borrowed ? {scene:new T.Scene()} : {}), width:256, height:160, threads:0, urlState:false,
  quality:borrowed?{preset:'high',ddgi:false}:'high', validate:false }, async e => {
  game = e;
  assert.ok(e.renderWorld, 'runGame must install the native world by default');
  const { scene, camera, renderer } = e;
  renderer.render = trap;
  renderer.compute = trap;
  renderer.compileAsync = trap;
  scene.background = new T.Color(0x10101a);
  camera.position.set(0,0,0);
  camera.lookAt(0,0,-5);
  const parent = new T.Group();
  const material = new T.MeshBasicMaterial({color:0xff1000});
  const obj = new T.Mesh(new T.BoxGeometry(1.6,1.6,1.6), material);
  parent.add(obj);
  scene.add(parent);
  parent.position.z = -5;
  const wall = new T.Mesh(new T.PlaneGeometry(18,12),new T.MeshBasicMaterial({color:0x1030fe}));
  wall.position.z = -7;
  scene.add(wall);
  const unit = new T.InstancedMesh(obj.geometry,new T.MeshStandardMaterial(),2);
  unit.castShadow = unit.receiveShadow = true;
  unit.setMatrixAt(0,new T.Matrix4().makeTranslation(3,0,-6));
  unit.setMatrixAt(1,new T.Matrix4().makeTranslation(-3,0,-6));
  scene.add(unit);
  const lod = new T.LOD();
  lod.addLevel(new T.Group(),0);
  lod.addLevel(new T.Group(),12,.1);
  lod.position.z=-4;
  scene.add(lod);
  e.onFrame(()=>{
    if (swap && calls===10) {
      oldEdit=e.renderWorld.edit(parent);
      const second=new T.Scene();
      second.background=new T.Color(0xff0000);
      e.scene=second;
    }
    if (swap && calls===11) {
      e.scene=scene;
      restored=e.renderWorld.scene===scene;
    }
  });
  e.onRender(()=>{
    if (calls===2) report=inspectOptimizations(e);
    if (renderer.frame.describe().memory.aliasViolations) ++errors;
  },{when:'after'});
  e.onBeforeDraw(() => {
    if (calls === 1) {
      camera.position.x = .05;
      lod.position.z=-20;
    }
    if (calls===2) {
      if (lod.getCurrentLevel()!==1) errors++;
      if (e.inspectLighting().path.owner!=='native') errors++;
    }
    if (calls === 2) parent.position.x = 2;
    if (calls === 3) e.renderWorld.edit(parent).setTransform({position:new T.Vector3(0,0,-5)});
    if (calls === 4) obj.visible = false;
    if (calls === 5) {
      obj.visible = true;
      material.color.setHex(0x00ff00);
      material.needsUpdate = true;
    }
    if (calls === 6) scene.remove(parent);
    if (calls === 7) scene.add(parent);
    if (calls === 8) {
      unit.setMatrixAt(1,new T.Matrix4().makeTranslation(-30,0,-6));
      unit.instanceMatrix.needsUpdate = true;
    }
    if (calls === 9 && !windowed) renderer.setSize(288,180);
    if (calls === 6 && publications!==1) errors++;
  });
});
assert.equal(errors,0);
assert.equal(report?.owner,'native');
assert.equal(report?.paths.resident.status,'active');
assert.equal(report.frame.materials,0);
assert.equal(report.frame.slots,0);
assert.ok(report.frame.mainDraws>0);
const probes=!borrowed && report.quality.rayHardware;
assert.equal(report.quality.rayUse,probes?'ddgi-probes':'none');
assert.equal(report.quality.giState.enabled,probes);
assert.equal(report.quality.antialias,'fxaa');
assert.equal(publications,swap ? 5:3,'only initial scene, removal, insertion or replacement may publish a full descriptor');
if (swap) {
  assert.ok(restored);
  assert.throws(()=>oldEdit.touch());
  assert.deepEqual(pictures.slice(10,12).map(p=>p.indexOf(Math.max(...p))),[0,1]);
}
assert.equal(forbidden,0);
assert.ok(calls >= 10);
assert.equal(calls,game.renderCount);
const dominant = pictures.map(p => p.indexOf(Math.max(...p)));
assert.deepEqual(dominant.slice(0,10),[0,0,2,0,2,1,2,1,1,1]);
assert.ok(stats[8][0] < stats[7][0], 'instance update and individual culling');
assert.equal(windowed,presentations>0);
if (windowed) assert.equal(presentations,calls-1);
assert.equal(game._disposeErrors.length,0);
const receipt = native.gpuValidationReceipt(false);
assert.equal(receipt.counts.error+receipt.counts.corruption,0);
assert.equal(receipt.liveHandles+receipt.outstanding.total+receipt.unreleasedAtShutdown.total,0);
console.log('runGame native frames OK', {borrowed, calls, presentations, publications, forbidden, dominant},receipt.observed,receipt.counts);
