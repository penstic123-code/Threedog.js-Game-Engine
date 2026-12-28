// One sequence, with controlled faults only at real compute and device preparation boundaries.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createEngine, runFrames, THREE as T, TSL } from 'threedog-native';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();
const { Quality } = await import('../src/quality.js');
const root = mkdtempSync(join(tmpdir(), 'td-mixed-'));
const size = 256;
const original = Quality.prototype.prepare;
const pixel = e => Array.from(e.renderer.readPixels().slice(2 * size * (size + 1), 2 * size * (size + 1) + 3));
const ready = async e => { while (e.host.drawReady()) await e.host.drawReady(); };
const progress = [];
async function check(branch) {
  const saveDir = join(root, branch);
  const blend = TSL.uniform(0);
  const opts = { headless:true, width:size, height:size, state:true, data:true, saveDir,
    renderProfile:{lighting:'none',toneMapping:'none',exposure:'fixed',ao:false},
    quality:{preset:'low',rt:false,upscaler:'off',ddgi:false,log:false,
      sceneColor:(c,{tsl})=>tsl.vec4(tsl.mix(c.rgb,c.bgr,blend), c.a)} };
  const e = createEngine(opts);
  const state = {points:0};
  const mat = e.gfx.applyEffects(new T.MeshLambertNodeMaterial({color:0xff3020}),{clouds:false});
  const geo = new T.PlaneGeometry(6,6);
  const surface = new T.Mesh(geo,mat);
  const light = new T.DirectionalLight(0xffffff,2);
  light.position.set(0,0,3);
  const other = new T.Scene();
  other.background = new T.Color(0x00ff00);
  const w = e.data;
  w.define.component('X',{n:'f32'});
  w.spawn({X:{n:0}});
  w.system('count',{rows:true,writes:['X']}, (x,i)=>{ x.n[i]++; });
  e.saves.define('round',{state});
  e.onFixed(()=>{state.points++;});
  e.camera.position.set(0,0,3);
  e.scene.add(surface,light);
  let saved, copies = 0, exit;
  const gate = Promise.withResolvers(), begun = Promise.withResolvers();
  try {
    await e.start();
    await runFrames(e,2);
    const baseline = pixel(e);
    assert.ok(baseline[0] > 100 && baseline[2] < 60, JSON.stringify(baseline));
    const scene = new T.Scene();
    scene.add(surface,light);
    e.scene = scene;
    const scope = e.gfx.terms.overrideDiffuseResponse(n=>n.mul(0),{mesh:surface});
    surface.material.addEventListener('dispose',()=>copies++);
    await runFrames(e,1);
    assert.ok(pixel(e)[0]<4);
    const rt = e._runtime, compute = rt.compute;
    const enter = Promise.withResolvers(), hold = Promise.withResolvers();
    rt.compute = async dt => { await compute.call(rt,dt); enter.resolve(); await hold.promise; };
    const count = e.renderCount, tick = rt.committed;
    const step = runFrames(e,1);
    await enter.promise;
    assert.equal(rt.busy,true);
    let completed = false;
    const save = e.saves.save('mid').finally(()=>{completed=true;});
    await Promise.resolve();
    assert.ok(!completed && tick === rt.committed && count === e.renderCount);
    assert.equal(w.columns.X.n[0],tick+1);
    rt.compute = compute;
    if (branch === 'compute') {
      hold.reject(new Error('required compute refused'));
      const outcome = await Promise.allSettled([step,save]);
      assert.match(String(outcome[0].reason),/required compute refused/);
      assert.notEqual(outcome[1].value,true);
      assert.equal(e.renderCount,count);
      assert.equal(rt.committed,tick);
      assert.throws(()=>e.saves.collect(), /required compute refused/);
    } else {
      hold.resolve();
      await step;
      saved = state.points;
      assert.equal(saved,tick+1);
      scope.remove(); scope.remove();
      assert.equal(copies,1);
      assert.equal(surface.material,mat);
      blend.value = 1;
      await runFrames(e,1);
      assert.deepEqual(pixel(e),[...baseline].reverse());
      const q = e.quality;
      const loan = e.takeDraw((_scene,camera)=>e.renderer.render(other,camera));
      assert.equal(e.quality,null);
      assert.equal(e.gfx.post.status().owner,'game-draw');
      assert.throws(()=>e.takeDraw(()=>{}),{code:'native-post-conflict'});
      const point = e.mod.get('render.upscaler');
      const ask = set => point.take({owner:'fixture',layer:'settings',set});
      ask('fsr3');
      await runFrames(e,1);
      assert.deepEqual(pixel(e),[0,255,0]);
      assert.equal(e._backend.method.running,null);
      ask('off');
      loan.remove(); loan.remove();
      assert.equal(e.quality,q);
      assert.equal(e.gfx.post.status().owner,'quality');
      blend.value = 0;
      await runFrames(e,1);
      assert.deepEqual(pixel(e),baseline);
      assert.equal(await save,true);
      const before = e.renderCount;
      let candidate;
      Quality.prototype.prepare = async function(...args) {
        if (!candidate && this !== q) {
          candidate = this;
          begun.resolve();
          await gate.promise;
          if (branch === 'candidate') throw new Error('injected allocation refusal');
        }
        return original.apply(this,args);
      };
      ask('fsr3');
      assert.ok(e.host.drawReady(), 'requires a Native adapter supporting FSR3');
      await begun.promise;
      assert.equal(e.quality.pending,true);
      assert.equal(e._backend.method.running,null);
      assert.ok(q._disposed);
      assert.equal(e.renderCount,before);
      assert.throws(()=>{e.scene=new T.Scene();},{code:'native-view-swap'});
      if (branch === 'exit') exit = e.dispose();
      if (branch === 'reverse') ask('off');
      gate.resolve();
      if (exit) await exit;
      else {
        await ready(e);
        assert.ok(e.quality.prepared);
        if (branch === 'candidate') assert.match(e._backend.method.refused.why,/injected allocation refusal/);
        if (branch === 'success') {
          assert.equal(e.quality,candidate);
          assert.equal(e._backend.method.running.upscaler,'fsr3');
          await runFrames(e,2);
          assert.ok(pixel(e)[0] > 100);
          ask('off');
          await ready(e);
        }
        assert.equal(e._backend.method.running.upscaler,'off');
        await runFrames(e,1);
        assert.deepEqual(pixel(e),baseline);
        progress.push({branch, first:baseline, restored:pixel(e), memory:e.renderer.frame.describe().memory});
      }
      assert.ok(candidate._disposed);
    }
  } finally {
    gate.resolve();
    Quality.prototype.prepare = original;
    await e.dispose();
    geo.dispose(); mat.dispose(); light.dispose();
  }
  assert.equal(copies,1);
  assert.equal(surface.material,mat);
  const next = createEngine(opts);
  try {
    next.data.define.component('X',{n:'f32'});
    const round = {points:0};
    next.saves.define('round',{state:round});
    next.scene.background = new T.Color(0x00ff00);
    await next.start();
    await runFrames(next,1);
    assert.deepEqual(pixel(next),[0,255,0]);
    if (saved) {
      assert.equal(await next.saves.load('mid'),true);
      assert.equal(round.points,saved);
      assert.equal(next.data.columns.X.n[0],saved);
    } else assert.ok(!next.saves.list().length);
  } finally { await next.dispose(); }
  console.log('PASS mixed',branch,{saved,copies});
}
try {
  for (const branch of ['success','compute','candidate','reverse','exit']) await check(branch);
  console.log(JSON.stringify(progress));
} finally { rmSync(root,{recursive:true,force:true}); }
