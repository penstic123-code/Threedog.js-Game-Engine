// No sound device or file IO. Exercise real voice placement and cleanup on both service selections.
import '../src/register.js';
import assert from 'node:assert/strict';
const { selectedFeatures } = await import('../src/services.js');
const { Audio } = await import('../../engine/core/audio/Audio.js');
const { Cameras } = await import('../../engine/core/scene/cameras.js');
const { Object3D, PerspectiveCamera } = await import('three/webgpu');

for (const cameras of [undefined, true, false]) {
  const config = { sounds: { door: 'sfx/door.wav' } };
  const options = { audio: config, cameras, gameplay: cameras === false };
  const selected = selectedFeatures((key, fallback) => options[key] ?? fallback);
  const camera = new PerspectiveCamera(), parent = new Object3D(), door = new Object3D();
  parent.add(camera);
  parent.position.x = 1;
  door.position.x = 4;
  const engine = { camera, assets: { entries: new Map() }, _runtime: { release() {} }, gfx: { quality: { shareOf: () => 1 } } };
  if (selected.includes('cameras')) engine.cameras = new Cameras(engine);
  assert.equal(!!engine.cameras, cameras === true);
  const node = () => ({
    gain: { cancelScheduledValues() {}, setValueAtTime() {}, linearRampToValueAtTime() {} },
    connect(n) { return n; }, disconnect() {}, setPosition(...p) { this.position = p; },
  });
  const audio = Object.assign(Object.create(Audio.prototype), {
    engine, config, ctx: { currentTime: 0, state: 'running', createGain: node, createPanner: node },
    _voices: new Map(), _spatial: new Set(), _bus: node, _last: new Map(), _live: new Set(), load: () => new Promise(() => {}),
  });
  const voice = audio.playSfx('door', { at: door });
  assert.deepEqual(voice.panner.position, [3, 0, 0]);
  door.position.x = 7;
  parent.position.x = 2;
  audio._tick(0.016);
  assert.deepEqual(voice.panner.position, [5, 0, 0]);
  voice.stop();
  audio.ctx.currentTime++;
  audio._tick(0.016);
  assert.equal(audio._spatial.size + audio._live.size + audio._voices.size, 0);
}
console.log('PASS positional audio with default, explicit and disabled camera rigs');
