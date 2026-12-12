// Second review before 1.0: rendering. Each item was a proven bug and stays as a [guard].

/** In the page: one engine frame, then a browser frame so GPU answers can come back */
const TICK = `async n => { for (let i = 0; i < n; i++) { engine.dev.step(1 / 60, { describe: false }); await new Promise(requestAnimationFrame); } }`;

const secondCamera = (renderer, url) => ({
    name: `[guard] occlusion on ${renderer}: a game's second camera (minimap, security view) still draws what the main camera cannot see`,
    url,
    async run({ check, ev, page }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(async TICK_SRC => {
        const tick = (0, eval)('(' + TICK_SRC + ')'), cam = engine.camera, R = engine.renderer, crowd = [];
        engine.scene.traverse(o => { if (o.isMesh && o.geometry.type === 'SphereGeometry') crowd.push(o); });
        // plain three.js, the way a game draws a minimap: this camera stands behind the wall, the crowd in plain view
        const other = new cam.constructor(50, 4 / 3, 0.1, 100);
        other.position.set(0, 3, -12); other.lookAt(0, 1, 0); other.updateMatrixWorld();
        const reds = () => {
          R.render(engine.scene, other);
          const c = document.createElement('canvas'); c.width = 100; c.height = 75;
          const g = c.getContext('2d'); g.drawImage(R.domElement, 0, 0, 100, 75);
          const d = g.getImageData(0, 0, 100, 75).data; let n = 0;
          for (let i = 0; i < d.length; i += 4) if (d[i] > d[i + 1] * 1.6 && d[i] > d[i + 2] * 1.6 && d[i] > 40) n++;
          return n;
        };
        cam.position.set(0, 2, 10); cam.lookAt(0, 2, 0); cam.updateMatrixWorld();
        const plain = reds();
        engine.gfx.occlusion.enabled = true;
        const w = engine.gfx.occlusion.watch(crowd);
        await tick(30);
        const out = { hidden: engine.gfx.occlusion.stats.hidden, plain, culled: reds() };
        w.remove(); engine.gfx.occlusion.enabled = false;
        return out;
      }, TICK);
      check('the main camera has it hidden, the other one sees it without culling', r.hidden === 1 && r.plain > 20, JSON.stringify(r));
      check('culling for one camera takes nothing from the other', r.culled >= r.plain * 0.9, JSON.stringify(r));
    },
});

export const specs = [
  secondCamera('WebGPURenderer', '/tests/occlusion/index.html?r=gpu'),
];
