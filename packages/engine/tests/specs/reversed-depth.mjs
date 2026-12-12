// The engine's depth buffer at island scale: its own renderer runs a reversed float depth buffer (core/engine/browserHost.js), so two faces 1 m apart at 10 km
// still sort on WebGPU and on the WebGL2 backend; and a click reaches the ground as far as the camera draws (screenToGround's default reach is camera.far).

// A red wall at 10 km in front of a green one 1 m behind it, seen from the origin; returns the colours of the middle third of the picture (all inside the red wall).
// A 0-1 fixed-point depth over a 20 km far has steps of tens of metres out there (z^2 / (near 2^24)): both walls land on the same depth values and green shows through.
// Runs in the page (ev(fn, arg))
async function fight({ takeGpu }) {
  if (takeGpu) Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });   // no WebGPU: the engine's own renderer (same parameters) falls back
  const { THREE, createEngine } = threedogTest;
  const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'reversed-depth', pixelRatio: 1 });
  await e.start(); e.dev.halt?.();
  e.mod('view.far.base', { owner: 'reversed-depth', set: 20000 });
  const cam = e.camera; cam.position.set(0, 0, 0); cam.lookAt(0, 0, -1); cam.updateMatrixWorld();
  const scene = new THREE.Scene(), wall = (s, z, color) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(s, s), new THREE.MeshBasicMaterial({ color })); m.position.z = z; scene.add(m); };
  wall(20000, -10000, 0xff0000); wall(40000, -10001, 0x00ff00);
  const N = 48, rt = new THREE.RenderTarget(N, N), R = e.renderer;
  R.setRenderTarget(rt); R.render(scene, cam);
  const px = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
  R.setRenderTarget(null);
  let red = 0, green = 0, n = 0;
  for (let j = N / 3; j < 2 * N / 3; j++) for (let i = N / 3; i < 2 * N / 3; i++) { const k = (j * N + i) * 4; n++; if (px[k] > 128 && px[k + 1] < 64) red++; else if (px[k + 1] > 128) green++; }
  return { backend: e.describe().renderer.backend, reversed: !!R.reversedDepthBuffer, far: cam.far, red, green, n };
}
const sorted = o => o.reversed && o.green === 0 && o.red === o.n;

export const specs = [
  {
    name: 'reversed depth: faces 1 m apart at 10 km sort on WebGPU',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(fight, { takeGpu: false });
      check(`the engine's renderer runs reversed depth on WebGPU and the near face wins everywhere (${JSON.stringify(r)})`, r.backend === 'webgpu' && sorted(r));
    },
  },
  {
    name: 'reversed depth: faces 1 m apart at 10 km sort on the WebGL2 backend',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(fight, { takeGpu: true });
      check(`the engine's renderer runs reversed depth on WebGL2 and the near face wins everywhere (${JSON.stringify(r)})`, r.backend === 'webgl2' && sorted(r));
    },
  },
  {
    name: 'screenToGround: a click 3 km out reaches the ground when camera.far does',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const e = threedogTest.createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'reversed-depth-click', pixelRatio: 1 });
        await e.start(); e.dev.halt?.();
        // flat ground, the camera 60 m up looking at a point 3 km out; the far plane at 5 km (where terrain's view range would put it)
        e.mod('view.far.base', { owner: 'click', set: 5000 });
        e.camera.position.set(0, 60, 0); e.camera.lookAt(0, 0, -3000); e.camera.updateMatrixWorld();
        const hit = e.cameras.screenToGround(0, 0);
        return { far: e.camera.far, hit: hit && { x: +hit.x.toFixed(1), z: +hit.z.toFixed(1) } };
      });
      check(`the click lands 3 km out (${JSON.stringify(r)})`, !!r.hit && Math.abs(r.hit.z + 3000) < 5 && Math.abs(r.hit.x) < 1);
    },
  },
];
