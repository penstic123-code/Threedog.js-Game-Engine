// 级联阴影验收（styletest path 机位）：近处更锐、移动不抖、级联交界连续；投影绘制次数与帧耗时。
const READY = { timeout: 60000 };

export const specs = [
  {
    serial: true,   // timing assertion: runs alone, not beside other pages
    name: '级联阴影验收（styletest path 机位）：近处更锐、移动不抖、级联交界连续；投影绘制次数与帧耗时',
    url: '/styletest.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.engine?.dev.state.applied && engine.world.ready, null, READY);
      const r = await ev(() => {
        const T = __threedogThree, sky = engine.gfx.sky, sun = styletest.picture.sun, cam = engine.camera, R = engine.renderer;
        engine.dev.halt();
        engine.ops.run('styletest.view', { name: 'path' });
        engine.calendar.timeOfDay = 0.4;
        // only the test rig is drawn: hidden again before every render, because parts that stream in or pick their own level each frame (grass chunks
        // set their meshes' visible in their frame hook) would come back between a one-time hide and the draw and stand in the profiles
        const rig = new T.Group(), kept = new Set(), hide = o => { if (o === rig) return; if ((o.isMesh || o.isPoints || o.isLine) && o.visible) { kept.add(o); o.visible = false; } for (const c of o.children) hide(c); };
        const before = engine.scene.onBeforeRender; engine.scene.onBeforeRender = () => hide(engine.scene);
        engine.dev.step(1 / 30, { describe: false });
        const p0 = cam.position.clone(), dir = cam.getWorldDirection(new T.Vector3()).setY(0).normalize(), side = new T.Vector3(-dir.z, 0, dir.x);
        const c0 = p0.clone().addScaledVector(dir, 10), y = engine.ground.height(c0.x, c0.z) + 0.03, white = new T.MeshLambertMaterial({ color: 0xffffff });
        engine.scene.add(rig);
        const floor = new T.Mesh(new T.PlaneGeometry(50, 50).rotateX(-Math.PI / 2), white); floor.position.set(c0.x, y, c0.z); floor.receiveShadow = true; rig.add(floor);
        const sd = sky.sunDir, run = new T.Vector3(-sd.x, 0, -sd.z).normalize(), across = new T.Vector3(-run.z, 0, run.x), half = 1.5 * Math.hypot(sd.x, sd.z) / sd.y;
        const poles = [7, 10, 13, 17, 22].map((dist, i) => {
          const b = p0.clone().addScaledVector(dir, dist).addScaledVector(side, dist * (0.35 - 0.1 * i) + half).setY(y);
          const m = new T.Mesh(new T.BoxGeometry(0.4, 3, 0.4), white); m.position.set(b.x, y + 1.5, b.z); m.castShadow = true; rig.add(m);
          return { dist, b };
        });
        const W = R.domElement.width, H = R.domElement.height, c2 = Object.assign(document.createElement('canvas'), { width: W, height: H }), ctx = c2.getContext('2d'), v = new T.Vector3();
        let buf = null;
        const frame = () => { engine.dev.step(1 / 30, { describe: false }); ctx.clearRect(0, 0, W, H); ctx.drawImage(R.domElement, 0, 0, W, H); buf = ctx.getImageData(0, 0, W, H).data; };
        const lumAt = p => {
          v.copy(p).project(cam);
          const x = Math.round((v.x + 1) / 2 * W), yy = Math.round((1 - v.y) / 2 * H), k = (yy * W + x) * 4;
          return 0.2126 * buf[k] + 0.7152 * buf[k + 1] + 0.0722 * buf[k + 2];
        };
        const profile = pole => {
          const c = pole.b.clone().addScaledVector(run, half), s = [], val = [];
          for (let i = -80; i <= 80; i++) { s.push(i / 100); val.push(lumAt(c.clone().addScaledVector(across, i / 100))); }
          const lit = (val.slice(0, 10).reduce((a, b) => a + b) + val.slice(-10).reduce((a, b) => a + b)) / 20, dark = Math.min(...val);
          const cross = (lv, from, down) => { for (let i = from; i < val.length - 1; i++) if (down ? val[i] >= lv && val[i + 1] < lv : val[i] < lv && val[i + 1] >= lv) return s[i] + (val[i] - lv) / (val[i] - val[i + 1]) * 0.01; return NaN; };
          const mid = (lit + dark) / 2, e1 = cross(mid, 0, true), lo = cross(lit - 0.1 * (lit - dark), 0, true), hi = cross(dark + 0.1 * (lit - dark), 0, true);
          return { e1, e2: cross(mid, Math.round((e1 + 0.8) * 100) + 1, false), width: hi - lo, lit, dark };
        };
        const out = { texel: {}, near: {}, shimmer: {}, seam: {}, perf: {} };
        const info = R.info, auto = info.autoReset;
        const measure = mode => {
          engine.ops.run('styletest.view', { name: 'path' });
          frame(); frame(); frame();
          const csm = engine.gfx.shadows.csm;
          const sh = (csm?.lights?.[0] ?? sun).shadow.camera;
          out.texel[mode] = +((sh.right - sh.left) / sun.shadow.mapSize.x * 100).toFixed(2);
          const p = profile(poles[0]);
          out.near[mode] = { width: +(p.width * 100).toFixed(1), lit: Math.round(p.lit), dark: Math.round(p.dark) };
          const e = [];
          for (let i = 0; i < 24; i++) { frame(); e.push(profile(poles[1]).e1); }
          out.shimmer[mode] = { range: +((Math.max(...e) - Math.min(...e)) * 100).toFixed(2), moved: +p0.distanceTo(cam.position).toFixed(2), nan: e.filter(Number.isNaN).length };
          info.autoReset = false; info.reset(); const t0 = performance.now();
          for (let i = 0; i < 6; i++) frame();
          out.perf[mode] = { ms: +((performance.now() - t0) / 6).toFixed(1), calls: Math.round(info.render.drawCalls / 6), passes: csm?.lights?.length ?? 1 };
          info.autoReset = auto;
        };
        styletest.picture.csm.remove(); engine.dev.step(1 / 30, { describe: false });
        measure('single');
        engine.gfx.quality.rebase({ preset: 'high' });   // the page's software GPU reads as the low preset: at most 2 cascades
        const shadows = engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 3 }); measure('csm3');
        // 阴影中心 = 暗度（受光亮度 − 实测亮度）沿横向的重心，在沿阴影 ±0.6 m 的 13 条横线上合起来算。为什么不用两条边的半亮交点：引擎的阴影滤波是
        // 按像素用 IGN 旋转的 Vogel 圆盘（render/shadowBlur.tsl.js），每个像素自己有一点偏移、对旋转平均为零；"从左往右找第一个交点"在两条边上
        // 都偏向噪声先越线的那一侧，噪声越大偏得越多（远处级联的圆盘按米算、tap 更多、噪声不同），中心就带上了这个偏差。重心对亮度是线性的：
        // 零均值的噪声平均掉，对称的模糊不移动它
        const centroid = pole => {
          let sw = 0, sx = 0, lit = 0, dark = Infinity;
          for (let k = -6; k <= 6; k++) {
            const c = pole.b.clone().addScaledVector(run, half + k / 10), val = [];
            for (let i = -80; i <= 80; i++) val.push(lumAt(c.clone().addScaledVector(across, i / 100)));
            const l = (val.slice(0, 10).reduce((a, b) => a + b) + val.slice(-10).reduce((a, b) => a + b)) / 20;
            val.forEach((x, i) => { sw += l - x; sx += (l - x) * (i - 80) / 100; });
            lit += l / 13; dark = Math.min(dark, ...val);
          }
          return { center: sx / sw, lit, dark };
        };
        const seam = mode => {
          engine.ops.run('styletest.view', { name: 'path' }); frame(); frame(); frame();
          return poles.map(pl => ({ dist: pl.dist, ...centroid(pl) }));
        };
        shadows.set({ count: 1, maxFar: 50 }); const a = seam('single');
        shadows.set({ count: 3, maxFar: 50 }); const b = seam('csm3');
        const far = Math.min(cam.far, 50);
        out.seam.breaks = shadows.csm.breaks.map(x => +(x * far).toFixed(1));
        out.seam.shift = +Math.max(...a.map((x, i) => Math.abs(x.center - b[i].center) * 100)).toFixed(2);
        out.seam.spread = +((Math.max(...b.map(x => x.center)) - Math.min(...b.map(x => x.center))) * 100).toFixed(2);
        out.seam.litRatio = +Math.max(...a.map((x, i) => Math.abs(b[i].lit / x.lit - 1))).toFixed(3);
        out.seam.nan = b.filter(x => Number.isNaN(x.center)).length;
        out.seam.centers = [a, b].map(l => l.map(x => +(x.center * 100).toFixed(1)));
        shadows.remove();
        engine.scene.onBeforeRender = before; engine.scene.remove(rig); for (const o of kept) o.visible = true;
        engine.ops.run('styletest.view', { name: 'overview' }); engine.dev._unhalt();
        return out;
      });
      const txt = JSON.stringify(r);
      console.log('[cascades] ' + txt);
      check(`近处阴影更精细：每个阴影 texel 单阴影 ${r.texel.single} cm、级联第 0 级 ${r.texel.csm3} cm；7 米处边缘过渡宽度 ${r.near.single.width} → ${r.near.csm3.width} cm`,
        r.texel.csm3 * 2 < r.texel.single && r.near.csm3.width < r.near.single.width, txt);
      check(`镜头沿 path 移动 ${r.shimmer.csm3.moved} m（24 帧）时固定杆子的阴影边缘位置变化 ${r.shimmer.csm3.range} cm，小于 2 个第 0 级 texel（单阴影 ${r.shimmer.single.range} cm）`,
        r.shimmer.csm3.nan === 0 && r.shimmer.csm3.moved > 1 && r.shimmer.csm3.range < 2 * r.texel.csm3, JSON.stringify(r.shimmer));
      check(`级联交界（${r.seam.breaks} m）：各杆阴影与单阴影位置差最大 ${r.seam.shift} cm（< 单阴影 1 个 texel），受光地面亮度差最大 ${(r.seam.litRatio * 100).toFixed(1)}%（光没有叠加、无亮度缝）`,
        r.seam.nan === 0 && r.seam.shift < r.texel.single && r.seam.litRatio < 0.03, JSON.stringify(r.seam));
      check(`成本（软件渲染只看相对值）：每帧绘制 ${r.perf.single.calls} → ${r.perf.csm3.calls} 次，投影灯 ${r.perf.single.passes} → ${r.perf.csm3.passes}，帧耗时 ${r.perf.single.ms} → ${r.perf.csm3.ms} ms`,
        r.perf.csm3.passes === 3 * r.perf.single.passes && r.perf.csm3.calls > r.perf.single.calls, JSON.stringify(r.perf));
    },
  },
];
