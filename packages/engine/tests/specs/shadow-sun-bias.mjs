// A box's bias is written from meters each frame, and a direct write to sun.shadow.bias is the game's and stays. A box on a game's sun that says nothing
// about bias (engine.gfx.shadows.add({ kind: 'box', light: sun, extent })) must leave that write alone, both when it comes and when it goes. The engine sun's cascades write
// each map's bias from meters (half a texel of that map).
export const specs = [
  {
    name: 'shadow sun bias: a box on the sun without a bias keeps the game\'s own sun.shadow.bias when it is added and removed',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-sun-bias', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        const step = () => e.dev.step(1 / 30, { describe: false });
        const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(40, 60, 30); sun.castShadow = true; e.scene.add(sun);
        const s = sun.shadow;
        const box = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 40 });
        step();
        s.bias = -0.0123; s.normalBias = 0.0456;   // the game's own values, written after the box wrote its meters
        step();
        const out = { before: [s.bias, s.normalBias] };
        step(); step();
        out.withBox = [s.bias, s.normalBias];
        box.remove(); step();
        out.after = [s.bias, s.normalBias];
        e.dispose?.();
        // the engine sun: each cascade's bias is half a texel of its own map, in meters
        const d = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-sun-bias', pixelRatio: 1 });
        await d.start(); d.dev.halt?.();
        d.gfx.quality.rebase({ preset: 'high' });
        d.dev.step(1 / 30, { describe: false });
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(50, 50).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial()); floor.receiveShadow = true; d.scene.add(floor);   // a lit material builds the cascades
        const rt = new THREE.WebGLRenderTarget(8, 8);   // the cascades' maps and stand-in lights exist from the first draw
        d.renderer.setRenderTarget(rt); d.renderer.render(d.scene, d.camera); await d.renderer.readRenderTargetPixelsAsync(rt, 0, 0, 8, 8); d.renderer.setRenderTarget(null);
        d.dev.step(1 / 30, { describe: false });
        out.cascades = d.gfx.shadows.csm.lights.map(l => { const c = l.shadow.camera, texel = (c.right - c.left) / l.shadow.mapSize.x; return { normal: l.shadow.normalBias / texel, depth: -l.shadow.bias * (c.far - c.near) / texel }; });
        d.dispose?.();
        return out;
      });
      const game = v => v[0] === -0.0123 && v[1] === 0.0456;
      check('the game\'s write after the box stays while nothing else touches it', game(r.before), JSON.stringify(r));
      check('a box on the sun without a bias keeps a later write over several frames', game(r.withBox), JSON.stringify(r));
      check('and removing that box keeps it too', game(r.after), JSON.stringify(r));
      check('the engine sun\'s cascades: every map\'s bias is half a texel of that map (depth and normal), in meters', r.cascades.length === 4 && r.cascades.every(c => Math.abs(c.normal - 0.5) < 0.02 && Math.abs(c.depth - 0.5) < 0.02), JSON.stringify(r.cascades));
    },
  },
  {
    name: 'shadow texel zoom: the sun box snaps to whole texels of a zoomed shadow camera, and its bias left out is one of those texels',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-texel-zoom', pixelRatio: 1, lights: false });
        await e.start(); e.dev.halt?.();
        const step = () => e.dev.step(1 / 30, { describe: false });
        const sun = new THREE.DirectionalLight(0xffffff, 2); sun.position.set(40, 60, 30); sun.castShadow = true; e.scene.add(sun);
        const s = sun.shadow, c = s.camera;
        c.zoom = 0.5; c.updateProjectionMatrix();   // three's zoom divides the box: each texel is twice as wide
        e.gfx.shadows.add({ kind: 'box', light: sun, extent: 30 });
        e.view.focus.set(0, 0, 0); step();
        e.view.focus.set(0.37, 0, 0.61); step();
        const tex = (c.right - c.left) / c.zoom / s.mapSize.x, f = new THREE.Vector3().subVectors(sun.target.position, sun.position).normalize();
        const right = new THREE.Vector3().crossVectors(f, c.up).normalize(), up = new THREE.Vector3().crossVectors(right, f), t = sun.target.position;
        const out = { a: t.dot(right) / tex, b: t.dot(up) / tex, depth: -s.bias * (c.far - c.near) / tex, normal: s.normalBias / tex };
        e.dispose?.();
        return out;
      });
      const whole = x => Math.abs(x - Math.round(x)) < 1e-3;
      check('the box center lands on whole zoomed texels', whole(r.a) && whole(r.b), JSON.stringify(r));
      // 新设计：缺省 bias 为半个（缩放后的）texel，理由同 shadow-box：受影点离 texel 中心最多半个 texel
      check('the bias left out is half a zoomed texel', Math.abs(r.depth - 0.5) < 1e-4 && Math.abs(r.normal - 0.5) < 1e-4, JSON.stringify(r));
    },
  },
];
