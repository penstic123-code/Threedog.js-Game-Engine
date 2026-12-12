// A host with no browser behind it (core/engine/browserHost.js lists the members): every member answers "nothing". Run directly it builds an Engine in plain Node
// with this host and prints which of the browser globals the constructor needed. Used by packages/tools/tests/host-node-engine.mjs.
import * as THREE from 'three/webgpu';
import { Engine } from '../../core/engine/Engine.js';

const noop = () => {};
// the screen UI is the host's: a stub that accepts every call (a real host gives the DOM root, a native one its own)
const stub = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 1 : k === 'then' ? undefined : stub()), apply: () => stub(), construct: () => stub() });

export const fakeHost = {
  params: () => new URLSearchParams(''), setParams: noop, href: () => 'http://localhost/', language: () => 'en', cores: () => 2, memoryGB: () => 4,
  renderer: canvas => new THREE.WebGPURenderer({ canvas }),
  frames: { request: () => 0, cancel: noop },
  poll: noop, present: noop, drawReady: () => null, reportSoft: noop, canAdaptResolution: () => true,
  gpu: () => undefined, gpuIdle: () => null,
  boot: async e => { e._backend = { requested: 'webgpu', backend: 'webgpu', reason: null }; },
  prepare: async () => {},
  render: (e, dt, target = null) => e.gfx.post.render(dt, target),
  surface: { size: () => ({ w: 800, h: 600 }), ratio: () => 1, matches: () => false, media: () => null, isPageBody: () => false, position: () => 'static', onResize: noop, observe: noop, elementAt: () => null },
  page: { visible: () => true, listen: noop, listenDoc: noop, lockElement: () => null, exitLock: noop, watchExitLock: noop, fullscreenElement: () => null,
    fullscreenTarget: () => null, enterFullscreen: async () => 'no fullscreen here', exitFullscreen: async () => {} },
  devices: { bind: noop, pads: () => undefined },
  audioContext: () => null, saveStore: () => ({ mode: 'none' }), storage: () => null, download: noop, pickFile: async () => null,
  fonts: { make: async () => ({}), add: noop }, expose: noop,
  cacheStore: null,
  fetch: async () => { throw new Error('no network here'); },
  decodeImage: async () => { throw new Error('no image decoder here'); },
  ui: { create: () => stub(), dress: () => null, fadeScreen: async () => {} },
};

if (import.meta.url === new URL(process.argv[1], 'file://').href || process.argv[1]?.endsWith('fakeHost.mjs')) {
  const canvas = { width: 800, height: 600, style: {}, isConnected: false, clientWidth: 0, clientHeight: 0, addEventListener: noop, getContext: () => null, parentElement: null };
  const globals = ['location', 'document', 'devicePixelRatio', 'innerWidth', 'innerHeight', 'matchMedia', 'addEventListener', 'getComputedStyle'];
  const present = globals.filter(g => g in globalThis);
  const engine = new Engine({ host: fakeHost, canvas });
  console.log(JSON.stringify({ present, phase: engine.phase, hostIsFake: engine.host === fakeHost }));
  process.exit(0);
}
