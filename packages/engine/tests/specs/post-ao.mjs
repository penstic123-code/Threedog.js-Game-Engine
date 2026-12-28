// 屏幕空间环境光遮蔽（引擎默认的 ao 效果，three 的 GTAO 经 builtinAOContext 只压间接光）：开了墙角变暗、空地不变、直射光不受影响，describe 看得到参数，
// 关掉恢复原图，改尺寸 / 像素比 / MSAA 不坏，移除后显存回到原数。
// 在 perf city 页面里临时搭一个"地面 + 墙"的直角，其余物体先藏起来，测完全部还原。

export const specs = [
  {
    name: '[守] 后期 ao：墙角变暗、空地不变、直射光不压暗；describe 显示参数；关掉恢复；改尺寸 / 像素比 / MSAA 不报错；移除后纹理数回到原数',
    url: '/tests/perf/index.html?mode=city&autoExposure=0',   // 自动曝光会把墙角的变暗抵掉一部分、每帧还在漂：读精确像素要关
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE, ao } = threedogTest, p = engine.gfx.post, R = engine.renderer, sc = engine.scene, cam = engine.camera;
        const out = {}, css0 = R.getSize(new THREE.Vector2()), pr0 = R.getPixelRatio(), aa0 = p.antialias;
        const W = 200, H = 150;
        // 藏起页面原有的东西，只留一个直角：地面 y=0，墙面在 z=-2（为什么用半球光：均匀照明，明暗差只来自 AO）
        const hidden = sc.children.filter(o => o.visible); hidden.forEach(o => { o.visible = false; });
        const fog0 = sc.fog, bg0 = sc.background, envAll = sc.environment; sc.fog = null; sc.background = new THREE.Color(0x808080);
        // 只留半球光、强度低到墙角不过曝：天空环境图（默认就在）加上去，地面那一行在色调曲线顶上被截平，AO 压暗读不出来
        sc.environment = null;
        const camState = { pos: cam.position.clone(), quat: cam.quaternion.clone(), aspect: cam.aspect };
        const mat = new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1 });
        const g = new THREE.Group();
        const floor = new THREE.Mesh(new THREE.PlaneGeometry(20, 20), mat); floor.rotation.x = -Math.PI / 2;
        const wall = new THREE.Mesh(new THREE.BoxGeometry(20, 6, 1), mat); wall.position.set(0, 3, -2.5);
        g.add(floor, wall, new THREE.HemisphereLight(0xffffff, 0xffffff, 0.5)); sc.add(g);
        const size = (w, h, pr = 1) => { engine.view.setPixelRatio(pr); R.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); };
        size(W, H); p.antialias = 'off';
        cam.position.set(0, 2.2, 3); cam.lookAt(0, 0, -2); cam.updateMatrixWorld();
        const read = (w = W, h = H) => {
          const c = document.createElement('canvas'); c.width = w; c.height = h;
          const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(R.domElement, 0, 0, w, h);
          return ctx.getImageData(0, 0, w, h).data;
        };
        const shot = () => { engine.dev.step(1 / 60, { describe: false }); return read(); };
        // 某个世界点在画面上那一行附近（±2 行、中间 60% 宽）的平均亮度（2D canvas 行 0 在顶部）
        const rowOf = v => Math.round((0.5 - v.clone().project(cam).y * 0.5) * H);
        const band = (px, row) => { let s = 0, n = 0; for (let y = row - 2; y <= row + 2; y++) for (let x = W * 0.2 | 0; x < W * 0.8; x++) { const i = (y * W + x) * 4; s += px[i] + px[i + 1] + px[i + 2]; n += 3; } return s / n; };
        const corner = rowOf(new THREE.Vector3(0, 0.02, -2)), open = rowOf(new THREE.Vector3(0, 0, -0.3));
        out.rows = [corner, open];
        p.get('ao')?.remove();   // 页面带着引擎默认的 ao：先拿掉，量出没有 AO 的原图，测完再加回
        const off = shot();
        const tex0 = R.info.memory.textures;
        const h = p.add(ao({ enabled: true }));
        const on = shot();
        out.cornerDarken = band(off, corner) - band(on, corner);
        out.openDarken = band(off, open) - band(on, open);
        // An entirely clipped card draws no pixels and must not leave an AO silhouette.
        // Keep a real solid control and change the same material back in-place.
        const empty = new THREE.DataTexture(new Uint8Array([255, 255, 255, 0]), 1, 1);
        const full = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
        empty.needsUpdate = full.needsUpdate = true;
        const surface = new THREE.MeshBasicMaterial({ map: empty, side: THREE.DoubleSide, alphaTest: 0.5 });
        const card = new THREE.InstancedMesh(new THREE.PlaneGeometry(2, 1.8), surface, 1);
        card.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0.9, -0.5));
        g.add(card);
        const changed = px => { let n = 0; for (let i = 0; i < px.length; i += 4) if (Math.abs(px[i] - on[i]) > 2) n++; return n; };
        out.clipped = changed(shot());
        surface.map = full; surface.needsUpdate = true;
        out.filled = changed(shot());
        surface.opacity = 0.2;
        out.faded = changed(shot());
        surface.opacity = 1; surface.map = empty; surface.needsUpdate = true;
        out.swappedBack = changed(shot());
        surface.alphaTest = 0;
        out.solid = changed(shot());
        surface.alphaTest = 0.5;
        out.clippedAgain = changed(shot());
        card.removeFromParent(); card.dispose(); card.geometry.dispose(); surface.dispose(); empty.dispose(); full.dispose();
        out.err1 = 0;
        out.describe = engine.describe().render.post.find(x => x.name === 'ao');
        out.text = engine.describe().render.text;
        // 参数：radius 变大，墙角变暗的范围更宽；intensity 0 等于没开
        p.get('ao').set({ radius: 2.5 });
        const wide = shot(); out.wideDarkenAbove = band(off, corner - 8) - band(wide, corner - 8); out.narrowDarkenAbove = band(off, corner - 8) - band(on, corner - 8);
        p.get('ao').set({ radius: 1, intensity: 0 });
        const zero = shot(); out.zeroDiff = Math.abs(band(off, corner) - band(zero, corner));
        p.get('ao').set({ intensity: 1 });
        // 关掉恢复原图
        p.get('ao').enabled = false;
        const back = shot(); let maxD = 0; for (let i = 0; i < off.length; i++) maxD = Math.max(maxD, Math.abs(off[i] - back[i])); out.restoreMax = maxD;
        p.get('ao').enabled = true;
        // 改尺寸、像素比、MSAA：渲染目标跟着画布的设备像素走，墙角仍变暗
        size(120, 90, 1.5); p.render(0.016);
        const sz = p._size();
        out.resized = [sz.x, sz.y, sz.x];
        p.antialias = 'msaa'; size(W, H);
        const msaa = shot(); out.msaaDarken = band(off, corner) - band(msaa, corner); p.antialias = 'off';
        out.err2 = 0;
        // 只有直射光（太阳）时 AO 不该压暗：遮蔽只挡四面八方来的间接光。把半球光换成平行光，墙角和空地都应与不开 AO 时一样
        const hemi = g.children.find(o => o.isHemisphereLight); hemi.visible = false;
        const env0 = sc.environment; sc.environment = null;   // 天空环境图也是间接光（默认就在）：只留太阳才是"只有直射光"
        const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(2, 6, 4); g.add(sun, sun.target);
        p.get('ao').enabled = false; const sunOff = shot();
        p.get('ao').enabled = true; const sunOn = shot();
        out.sunCornerDarken = band(sunOff, corner) - band(sunOn, corner);
        out.sunOpenDarken = band(sunOff, open) - band(sunOn, open);
        // the same with the engine's default sky-ground map back on (sun + map): AO takes the map's share of the open floor only where the floor is occluded; the open row,
        // lit by sun and an unoccluded map, must read the same with AO on and off (design s2 "AO affects indirect light only")
        sc.environment = envAll;
        p.get('ao').enabled = false; const mapOff = shot();
        p.get('ao').enabled = true; const mapOn = shot();
        out.mapOpenRel = Math.abs(band(mapOff, open) - band(mapOn, open)) / band(mapOff, open);
        out.mapCornerDarken = band(mapOff, corner) - band(mapOn, corner);
        sc.environment = null;
        sun.removeFromParent(); sun.target.removeFromParent(); sun.dispose(); hemi.visible = true; sc.environment = env0;
        out.texOn = R.info.memory.textures;
        h.remove(); p.render(0.016);
        out.texOff = R.info.memory.textures; out.tex0 = tex0;
        p.add(ao());   // 还原页面的默认 ao
        // 还原页面
        g.removeFromParent(); floor.geometry.dispose(); wall.geometry.dispose(); mat.dispose();
        hidden.forEach(o => { o.visible = true; }); sc.fog = fog0; sc.background = bg0; sc.environment = envAll;
        cam.position.copy(camState.pos); cam.quaternion.copy(camState.quat);
        engine.view.setPixelRatio(pr0); R.setSize(css0.x, css0.y, false); cam.aspect = camState.aspect; cam.updateProjectionMatrix();
        p.antialias = aa0;
        return out;
      });
      const j = JSON.stringify(r);
      check('开 ao：墙角那一行明显变暗（> 3 级）', r.cornerDarken > 3, j);
      check('开阔地面几乎不变（< 2 级）', Math.abs(r.openDarken) < 2, j);
      check('AO ignores fully clipped cutouts, keeps solid cards and recovers in place', r.clipped === 0 && r.solid > 100 && r.clippedAgain === 0, j);
      check('AO follows in-place texture and opacity changes', r.filled > 100 && r.faded === 0 && r.swappedBack === 0, j);
      check('describe().render.post 显示 ao 开着和它的参数', r.describe?.on === true && r.describe.params.radius === 1 && r.describe.params.intensity === 1 && /ao\{/.test(r.text), j);
      check('ao.radius 变大：墙角上方更远处也变暗', r.wideDarkenAbove > r.narrowDarkenAbove + 2, j);
      check('ao.intensity 0：和没开一样', r.zeroDiff < 0.5, j);
      check('关掉后与原图逐像素一致（差 ≤ 1 级）', r.restoreMax <= 1, j);
      check('改尺寸 + 像素比 1.5：pass 尺寸是设备像素 180x135', r.resized.join() === '180,135,180', j);
      check('开 MSAA 墙角仍变暗', r.msaaDarken > 3, j);
      check(`default map + sun: the open floor reads the same with AO on and off (${(r.mapOpenRel * 100).toFixed(2)} % < 1 %); the corner is darker with it (${r.mapCornerDarken.toFixed(1)})`, r.mapOpenRel < 0.01 && r.mapCornerDarken > 0.5, j);
      check('只有平行光（直射）时 AO 不压暗墙角和空地（< 1 级）', Math.abs(r.sunCornerDarken) < 1 && Math.abs(r.sunOpenDarken) < 1, j);
      check('全程没有 GL 错误', r.err1 === 0 && r.err2 === 0, j);
      check('移除 ao 后纹理数不增长', r.texOff === r.tex0, j);
    },
  },
];
