// Check Native output warmup without opening a window or using a sound card.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { isolateTestSession, tempProject } from './fixtures/tempProject.mjs';
isolateTestSession();
await import('../src/register.js');
const { createNativeHost } = await import('../src/nativeHost.js');
const require = createRequire(import.meta.url);
const key = require.resolve('node-web-audio-api');
const prior = require.cache[key];
const opened = [], closed = [];
let fail = false;
class AudioContext {
  constructor(options) {
    opened.push(options);
    if (fail && !options.sinkId) throw Error('missing output');
    this.state = 'running';
    this.currentTime = 0;
  }
  async close() { closed.push(this); this.state = 'closed'; }
}
require.cache[key] = { loaded: true, exports: { AudioContext } };
const saveDir = tempProject('audio-output-');
const host = (opts = {}) => createNativeHost({
  gameName: 'audio-output', saveDir, services: { audio() {} }, onBoot: async () => ({ device: 2 }), ...opts,
});
try {
  for (const opts of [{ headless: true }, { services: {} }, { audioContext: () => assert.fail('custom factory called early') }]) {
    const h = host(opts);
    await h.boot({});
    await h.closeAudio();
  }
  assert.equal(opened.length, 0);
  const h = host();
  const parts = await h.boot({});
  assert.deepEqual(opened, [{ latencyHint: 'interactive' }], 'output ready before first input');
  assert.equal(parts.device, 2);
  assert.ok(parts.audioOutput >= 0);
  const ctx = h.audioContext();
  assert.equal(opened.length, 1, 'first input reuses the output');
  await h.closeAudio();
  assert.deepEqual(closed, [ctx]);
  fail = true;
  let faults = 0;
  const fallback = host({ onAudioUnavailable: () => faults++ });
  await fallback.boot({});
  assert.equal(opened[2].sinkId.type, 'none');
  fallback.audioContext();
  assert.equal(faults, 1);
  await fallback.closeAudio();
  const unused = host();
  fail = false;
  await unused.boot({});
  await unused.closeAudio();
  assert.equal(closed.length, 3, 'closing before first input releases the output too');
  console.log('Native audio output warmup OK');
} finally {
  if (prior) require.cache[key] = prior;
  else delete require.cache[key];
}
