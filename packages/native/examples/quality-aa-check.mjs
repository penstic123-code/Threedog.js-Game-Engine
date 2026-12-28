// A diagonal silhouette must have partial coverage even without AO or exposure stages.
import '../src/register.js';
import assert from 'node:assert/strict';
const T = await import('three');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');

const enabled = !process.argv.includes('--off');
const style = process.argv.find(s => s.startsWith('--style='))?.slice(8);
const e = createEngine({
  title: 'quality-aa', width: 160, height: 120, headless: true, warp: !process.argv.includes('--hardware'),
  ...(style && !enabled && { antialias: false }),
  renderProfile: style ?? { antialias: enabled, ao: false, lighting: 'none', exposure: 'fixed', toneMapping: 'none', background: false },
  quality: { rt: false, upscaler: 'off', ddgi: false },
});
const card = new T.Mesh(new T.PlaneGeometry(2, 1), new T.MeshBasicMaterial());
try {
  e.scene.background = new T.Color(0);
  e.camera.position.set(0, 0, 3);
  e.camera.lookAt(0, 0, 0);
  card.rotation.z = 0.39;
  e.scene.add(card);
  await e.start();
  await runFrames(e, 4);
  const pixels = e.renderer.readPixels();
  let edges = 0, white = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i] >= pixels[4*(60*160+80)] - 6) white++;
    else if (pixels[i] > 7) edges++;
  }
  const post = e.gfx.post;
  console.log(JSON.stringify({ gpu: e.describe().renderer.gpu, enabled, method: post.antialias, edges, white }));
  assert.ok(pixels[4*(60*160+80)] > (style ? 90 : 247));
  assert.ok(white > 100 && white < 10000);
  assert.equal(post.antialias, enabled ? 'fxaa' : 'off');
  assert.equal(post.get('fxaa').enabled, enabled);
  assert.ok(enabled ? edges > 40 && edges < 700 : edges === 0);
  if (!style && enabled) {
    for(const method of ['msaa','off','msaa','fxaa']){
      post.antialias=method;
      await runFrames(e,4);
      assert.equal(post.antialias,method);
      assert.equal(e.quality.scenePass.renderTarget.samples,method==='msaa'?4:0);
      assert.equal(post._antialiasNow().samples,method==='msaa'?4:0);
      const data=e.renderer.readPixels();
      let partial=0;
      for(let i=0;i<data.length;i+=4) if(data[i]>7&&data[i]<248) partial++;
      console.log(method,partial);
      assert.ok(method==='off'?partial===0:partial>40);
    }
    post.antialias='msaa';
    const probe=post.add({name:'velocityProbe',slot:'hdr',about:{acts:'antialias'},needsBuffers:['velocity'],node:input=>input});
    await runFrames(e,3);
    assert.equal(post.antialias,'taa');
    assert.equal(e.quality.scenePass.renderTarget.samples,0);
    probe.remove();
    await runFrames(e,3);
    assert.equal(post.antialias,'msaa');
    assert.equal(e.quality.scenePass.renderTarget.samples,4);
    post.antialias='fxaa';
  }
  const fx = post.get('fxaa');
  fx.enabled = true;
  const temporal = post.add({ name: 'temporalProbe', slot: 'hdr', about: { acts: 'antialias' },
    needsBuffers: ['velocity'], node: input => input });
  assert.equal(post.antialias, 'taa');
  assert.equal(fx.enabled, false);
  temporal.remove();
  assert.equal(post.antialias, 'fxaa');
  fx.remove();
  assert.equal(post.antialias, 'off');
} finally {
  card.geometry.dispose();
  card.material.dispose();
  await e.dispose();
}
