// The fog's two numbers that used to be constants: its end follows camera.far (the view range's one owner, view.far.base) unless the game pins it, and the
// volume's history fades by time, so the fog settles in the same seconds at 30 fps updating every second frame as at 144 fps updating every frame.
export const specs = [
  {
    name: 'fog: end follows camera.far until the game sets it',
    url: '/tests/fog-look/index.html?threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(async () => {
        // the page pins end 400 (its accuracy scene) and owns camera.far (1000): set({ end: undefined }) hands end back to the far plane
        const e = window.engine, end = () => e.describe().fog.end, frame = () => new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
        const cam = e.camera, far0 = cam.far;
        e.gfx.fog.set({ end: undefined }); await frame();
        const out = { start: { end: end(), far: cam.far } };
        cam.far = 3000; cam.updateProjectionMatrix(); await frame();
        out.moved = { end: end(), far: cam.far };
        e.gfx.fog.set({ end: 300 }); await frame();
        out.pinned = { end: end(), far: cam.far };
        cam.far = far0; cam.updateProjectionMatrix(); e.gfx.fog.set({ end: 400 });
        return out;
      });
      check(`left out, end is camera.far, and follows it (${JSON.stringify(r)})`, r.start.end === r.start.far && r.moved.far === 3000 && r.moved.end === 3000);
      check(`set({ end }) pins it (${JSON.stringify(r.pinned)})`, r.pinned.end === 300 && r.pinned.far === 3000);
    },
  },
  {
    name: 'fog volume: the history fades at the same rate per second at 30 fps every second frame and at 144 fps every frame',
    url: '/tests/fog-look/index.html?threedog-preset=high',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(async () => {
        const e = window.engine;
        if (!e.gfx.fog.volumetric || e.describe().renderer.backend !== 'webgpu') return { volume: false };
        e.dev.halt();
        const lvl = v => e.mod('gfx.fog', { owner: 'test', layer: 'settings', set: v });
        // the weight of the last update, after enough frames that the volume runs and the light is steady; rate = -ln(weight) / seconds between two updates
        // e._render(dt): one drawn frame of dt seconds (engine.dev.step draws every fixed step at 1/60, whatever frame rate is asked)
        const weight = async (level, dt) => { lvl(level); for (let i = 0; i < 12; i++) { e._render(dt); await new Promise(requestAnimationFrame); } return e.describe().fog.volume.history; };
        const low = await weight('low', 1 / 30), high = await weight('high', 1 / 144);
        e.mod.get('gfx.fog').release('test');
        return { volume: true, low, high, lowRate: -Math.log(low) / (2 / 30), highRate: -Math.log(high) / (1 / 144) };
      });
      if (!r.volume) { check('no volume on this device: nothing to fade', true); return; }
      check(`per-second fade at 30 fps / 2 frames and at 144 fps / 1 frame within 10% (${JSON.stringify(r)})`,
        r.low > 0 && r.high > 0 && Math.abs(r.lowRate / r.highRate - 1) < 0.1);
      // the rate itself, not only the ratio: UE's 0.9 kept per frame at 60 fps is 60 ln(1/0.9) = 6.32 per second (tau 0.158 s). A change of tau is a change of how
      // fast the fog settles and how much it smears, so it shows here first, before a picture test's tolerance has to move
      const RATE = 60 * Math.log(1 / 0.9);
      check(`the fade rate is ${RATE.toFixed(2)}/s within 10% at both frame rates (${r.lowRate.toFixed(2)}, ${r.highRate.toFixed(2)})`,
        Math.abs(r.lowRate / RATE - 1) < 0.1 && Math.abs(r.highRate / RATE - 1) < 0.1);
    },
  },
];
