// Native public API regression: run with node examples/public-render-check.mjs.
import assert from 'node:assert/strict';
import { createEngine, runFrames, THREE as T, TSL } from 'threedog-native/core';

const size = 128;
const swap = TSL.uniform(0);
const engine = createEngine({
  headless: true, saveDir: './out/public-render-save', width: size, height: size, renderProfile: 'unlit-flat',
  quality: {
    preset: 'low', upscaler: 'off', ddgi: false, rt: false, log: false,
    sceneColor: (c, { tsl }) => tsl.vec4(tsl.mix(c.rgb, c.bgr, swap), c.a),
  },
});
const mat = new T.MeshBasicMaterial({ color: 0x8090aa });
const geo = new T.BoxGeometry();
for (let i = 0; i < 1000; ++i) {
  const mesh = new T.Mesh(geo, mat);
  if (i) mesh.position.x = 50 + i;
  engine.scene.add(mesh);
}
engine.camera.position.set(0, 0, 3);
engine.camera.lookAt(0, 0, 0);
const post = engine.gfx.post;
const pixel = async () => {
  await runFrames(engine, 3);
  const offset = 4 * (size * size / 2 + size / 2);
  return Array.from(engine.renderer.readPixels().subarray(offset, offset + 3));
};
try {
  const added = [];
  engine.events.on('post:add', name => added.push(name));
  assert.throws(() => post.add({ name: 'first', node: c => c },
    { name: 'invalid', slot: 'scene', node: c => c }),
    e => e.code === 'native-post-conflict' && e.message.includes('quality.sceneColor') && e.fix.includes('needsBuffers'));
  assert.ok(!post.get('first') && !post.get('invalid'));
  assert.deepEqual(added, [], 'failed batch must not publish success');
  const pair = post.add({ name: 'one', node: c => c }, { name: 'two', node: c => c });
  assert.deepEqual(added, ['one', 'two']);
  pair.forEach(h => h.remove());
  assert.equal(post.get('one'), undefined);
  const effect = post.add({ name: 'paint', slot: 'hdr', params: { amount: 0 },
    node: (c, { tsl, p }) => tsl.vec4(tsl.mix(c.rgb, tsl.vec3(1, 0, 0), p.amount), c.a) });
  await engine.start();
  const { backend } = engine.renderer;
  assert.equal(backend.parameters.streamline, false, 'off path should not request Streamline');
  assert.deepEqual(backend.upscaleInfo, { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' },
    'off path should leave vendor upscalers unprobed');
  assert.equal(engine.quality.upscaleMode, null);
  assert.equal(engine.describe('capabilities').capabilities.active.upscaler, null);
  assert.equal(engine.renderer.toneMapping, T.NoToneMapping);
  assert.deepEqual(await pixel(), [128, 144, 170]);
  assert.equal(backend.upscaleOwners.size, 0, 'drawing must not allocate an upscaler');
  const pipeline = () => engine.describe('capabilities').capabilities.active.pipeline;
  const initial = pipeline();
  assert.deepEqual(initial, { builds: 1, sceneColor: 'custom', projection: 'perspective', postBuffers: [] });
  const pass = engine.quality.scenePass;
  swap.value = 1;
  assert.deepEqual(await pixel(), [170, 144, 128]);
  effect.set({ amount: 1 });
  assert.deepEqual(await pixel(), [255, 0, 0]);
  effect.remove();
  assert.deepEqual(await pixel(), [170, 144, 128]);
  assert.equal(pass, engine.quality.scenePass);
  assert.deepEqual(pipeline(), initial);
  const version = mat.version;
  let plans = 0;
  const normal = post.add({ name: 'normalProbe', needsBuffers: () => { plans++; return ['normal']; }, node: c => c });
  assert.equal(plans, 1);
  assert.throws(() => post.add({ name: 'ink', node: (c, { buffer }) => c.add(buffer('normal').x) }),
    e => /ink.*needsBuffers.*normal/.test(e.message));
  assert.equal(post.get('ink'), undefined);
  assert.throws(() => post.add({ name: 'mist', needsBuffers: () => 'normal', node: c => c }), /mist.*array/);
  assert.equal(mat.version - version, 1);
  const other = post.add({ name: 'reuse', needsBuffers: ['normal'], node: c => c });
  normal.remove();
  assert.equal(mat.version - version, 1);
  assert.deepEqual(pipeline(), { ...initial, builds: 2, postBuffers: ['normal'] });
  other.remove();
  assert.deepEqual(pipeline(), { ...initial, builds: 3 });
  assert.equal(mat.version - version, 2);
  assert.deepEqual(await pixel(), [170, 144, 128]);
  const sample = post.add({ name: 'coordinateCheck', slot: 'hdr',
    node: (c, { sample, sampleOffset, uv, tsl }) =>
      tsl.vec4(sample(uv).r, sampleOffset(1, 0).g, sampleOffset(0, -1).b, c.a) });
  assert.deepEqual(await pixel(), [170, 144, 128]);
  sample.remove();
  assert.deepEqual(await pixel(), [170, 144, 128]);
  assert.deepEqual(pipeline(), { ...initial, builds: 3 });
  console.log('PASS native profile, rollback, sceneColor, GPU post uniforms, shared attachments and materials');
} finally {
  geo.dispose();
  mat.dispose();
  await engine.dispose();
}
