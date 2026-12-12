// One shadow map that follows something (the engine sun's baseline follow, engine.gfx.shadows.add({ kind: 'box' })) and the cascades' reach:
// the box moves in whole shadow texels on the light's own axes, the bias is meters whatever the box size, the map fades out at its edge instead of a hard
// line, and the cascades' light margin reaches the highest caster without a number from the game.
export const specs = [
  {
    name: 'shadow box: texel snap on the light axes, bias in meters, edge fade, light margin from the casters',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const { THREE, createEngine } = threedogTest;
        const out = {};
        const make = (o = {}) => createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'shadow-box', pixelRatio: 1, ...o });
        const e = make();
        await e.start(); e.dev.halt?.();
        const step = () => e.dev.step(1 / 30, { describe: false });
        // the game's own sun carries the box (the engine sun has the engine's cascades, and a box on it is refused by name); the engine's is out of the picture
        const eng = e.gfx.lights.sun; eng.castShadow = false; eng.visible = false;
        const sun = new THREE.DirectionalLight(0xffffff, 1.85); sun.position.set(45, 75, 35); sun.castShadow = true; sun.shadow.mapSize.setScalar(2048);
        e.scene.add(sun);
        const s = sun.shadow;
        out.refused = (() => { try { e.gfx.shadows.add({ kind: 'box', light: eng }); return ''; } catch (x) { return x.message; } })();
        // 1. a box that follows the focus: focus walks 0.5 m, the box center lands on whole texels along the light's right / up axes
        const follow = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 30 });
        e.view.focus.set(0, 0, 0); step();
        e.view.focus.set(0.5, 0, 0.5); step();
        const c = s.camera, tex = (c.right - c.left) / s.mapSize.x, f = new THREE.Vector3().subVectors(sun.target.position, sun.position).normalize();
        const right = new THREE.Vector3().crossVectors(f, c.up).normalize(), up = new THREE.Vector3().crossVectors(right, f);
        const t = sun.target.position;
        out.snap = { a: t.dot(right) / tex, b: t.dot(up) / tex };
        follow.remove(); step();

        // 2. bias in meters: the same 5 cm / 4 cm whether the box is 60 m or 200 m across; left out it is one texel
        const box = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 30, bias: { depth: 0.05, normal: 0.04 } });
        step();
        const meters = () => ({ depth: -s.bias * (s.camera.far - s.camera.near), normal: s.normalBias });
        const m60 = meters();
        box.set({ extent: 100 }); step();
        const m200 = meters();
        box.set({ bias: undefined }); step();
        out.bias = { m60, m200, auto: meters(), texel: (s.camera.right - s.camera.left) / s.mapSize.x };
        box.set({ extent: 30 }); box.remove(); step();

        // 3. the edge fade: everything under a roof, seen from below it; shadow inside the box, a fade over its outer tenth, lit past it
        e.gfx.quality.rebase({ preset: 'high' });
        e.scene.environmentIntensity = 0.2 / 0.95;   // the ambient map's upward fill to 0.2
        const fadeBox = e.gfx.shadows.add({ kind: 'box', light: sun, extent: 30 });
        const white = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 });
        const ground = new THREE.Mesh(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2), white); ground.receiveShadow = true;
        const roof = new THREE.Mesh(new THREE.BoxGeometry(400, 0.5, 400), white); roof.position.y = 6; roof.castShadow = true;
        e.scene.add(ground, roof);
        e.view.focus.set(0, 0, 0); step(); step();
        const N = 96, W = 60, cam = new THREE.OrthographicCamera(-W, W, W, -W, 0.1, 10);
        cam.position.set(0, 3, 0); cam.up.set(0, 0, -1); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
        const R = e.renderer, rt = new THREE.WebGLRenderTarget(N, N);
        R.setRenderTarget(rt); R.render(e.scene, cam);
        const px = await R.readRenderTargetPixelsAsync(rt, 0, 0, N, N);
        R.setRenderTarget(null);
        s.updateMatrices(sun);
        const bins = { inner: [], fade: [], outer: [] }, v = new THREE.Vector3();
        for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
          // render target rows run bottom-up: row j is z = +W at j = 0 with up = -z
          const x = -W + (i + 0.5) / N * 2 * W, z = W - (j + 0.5) / N * 2 * W;
          v.set(x, 0, z).applyMatrix4(s.matrix);   // 0-1 across the shadow map
          const d = Math.max(Math.abs(v.x * 2 - 1), Math.abs(v.y * 2 - 1)), k = (j * N + i) * 4, l = px[k] + px[k + 1] + px[k + 2];
          if (d < 0.8) bins.inner.push(l); else if (d > 0.93 && d < 0.98) bins.fade.push(l); else if (d > 1.03) bins.outer.push(l);
        }
        const mean = a => a.reduce((p, q) => p + q, 0) / Math.max(1, a.length);
        out.fade = { inner: mean(bins.inner), fade: mean(bins.fade), outer: mean(bins.outer), n: [bins.inner.length, bins.fade.length, bins.outer.length], node: !!s.shadowNode?.isFadeShadowNode, on: e.gfx.shadows.enabled, ext: s.camera.right, rType: R.shadowMap.type, cast: sun.castShadow };
        e.scene.remove(ground, roof);
        fadeBox.remove();

        // 4. the cascades' light margin without a number: a 600 m peak stays inside it
        const peak = new THREE.Mesh(new THREE.BoxGeometry(20, 600, 20), white); peak.position.set(50, 300, 0); peak.castShadow = true;
        e.scene.add(peak);
        const cas = e.gfx.shadows.add({ kind: 'cascades', light: sun, count: 3, maxFar: 100 });
        step();
        const dir = new THREE.Vector3().subVectors(sun.position, sun.target.position).normalize();
        out.margin = { margin: e.gfx.shadows.csm?.lightMargin, up: e.gfx.shadows.csm?.lightMargin * dir.y, far: s.camera.far };
        cas.remove();
        e.dispose?.();
        return out;
      });
      check('[guard] a box on the engine sun is refused by name, with the cascades way to put', /engine's cascades/.test(r.refused) && /kind: 'cascades', light: engine\.gfx\.lights\.sun/.test(r.refused), r.refused);
      const whole = x => Math.abs(x - Math.round(x)) < 1e-3;
      check('a box on a game sun snaps to whole texels on the light\'s axes after a 0.5 m step', whole(r.snap.a) && whole(r.snap.b), JSON.stringify(r.snap));
      const near = (a, b) => Math.abs(a - b) < 1e-4;
      check('bias given in meters stays those meters when the box grows from 60 m to 200 m', near(r.bias.m60.depth, 0.05) && near(r.bias.m200.depth, 0.05) && near(r.bias.m60.normal, 0.04) && near(r.bias.m200.normal, 0.04), JSON.stringify(r.bias));
      // 新设计：阴影图按 texel 中心存深度，受影点离被比较点最多半个 texel，所以缺省 bias 是深度、法向各半个 texel（原先整个 texel 偏大）
      check('bias left out is half a shadow texel (depth and normal each)', near(r.bias.auto.depth, r.bias.texel / 2) && near(r.bias.auto.normal, r.bias.texel / 2), JSON.stringify(r.bias));
      const fd = r.fade;
      check('one map fades at its box edge: shadow inside, between in the outer tenth, lit past it', fd.node && fd.n.every(n => n > 20) && fd.outer > fd.inner * 1.5 && fd.fade > fd.inner + 0.25 * (fd.outer - fd.inner) && fd.fade < fd.outer - 0.1 * (fd.outer - fd.inner), JSON.stringify(fd));
      check('cascades\' light margin left out reaches a 600 m caster along the light', r.margin.up >= 600, JSON.stringify(r.margin));
    },
  },
];
