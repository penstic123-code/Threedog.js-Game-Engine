// [guard] The low preset draws the same picture at lower precision (hard rule: a tier changes samples and resolution, never what is drawn). Read as numbers from the pixels of a roofed
// room with a window and a doorway: the sun's shadow is there, AO darkens a corner against the wall's middle, edges are smoother than at 0.75 x resolution with no antialiasing (the old
// low), and the indoor / outdoor light ratio is the same order as at high (compared with high, never with a reference image).
const J = JSON.stringify;

// Shared page code, a string-free function body run by ev(): builds the room, returns { E, lum(point) }.
async function roomRun(name, mode) {
  const T = threedogThreads, THREE = T.THREE, E = T.mk(T.createEngine, name, { adaptiveResolution: false });
  E.use(T.all.settings());
  const std = (c, extra = {}) => new THREE.MeshStandardMaterial({ color: c, roughness: 1, ...extra });
  const box = (min, max, m) => { const b = new THREE.Mesh(new THREE.BoxGeometry(max[0] - min[0], max[1] - min[1], max[2] - min[2]), m); b.position.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2); b.castShadow = b.receiveShadow = true; E.scene.add(b); return b; };
  const wall = std(0xdddddd), floor = std(0xcccccc), ground = std(0xbbbbbb);
  const g = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), ground); g.rotation.x = -Math.PI / 2; g.position.y = -0.02; g.receiveShadow = true; E.scene.add(g);
  box([-4, -0.01, -3], [4, 0.02, 3], floor);
  const roof = box([-4.2, 3, -3.2], [4.2, 3.2, 3.2], wall);                       // the roof
  box([-4.2, 0, -3.2], [4.2, 3, -3], wall); box([4, 0, -3], [4.2, 3, 3], wall);   // north and east walls
  box([-4.2, 0, 3], [4.2, 3, 3.2], wall);                                          // south wall
  box([-4.2, 0, -3], [-4, 0.8, 3], wall); box([-4.2, 2.4, -3], [-4, 3, 3], wall);  // west wall: below and above the window band
  box([-4.2, 0.8, -3], [-4, 2.4, -1.1], wall); box([-4.2, 0.8, 1.1], [-4, 2.4, 3], wall);
  E.scene.add(new THREE.HemisphereLight(0xdde8ff, 0x998877, 1.2));
  E.gfx.post.get('ao').set({ radius: 0.6 }); E.gfx.post.add(T.bloom());
  const ae = E.gfx.post.get('autoExposure'); ae?.set({ min: 1, max: 1 });          // exposure pinned: the ratio below compares light, not the clock
  await E.start();
  // a preset sets precision, never the antialias method: the device picks it (a weak GPU FXAA, a strong one MSAA). The low case keeps the device's method (FXAA on
  // SwiftShader, MSAA on a real GPU); the high case is what a strong device runs, MSAA
  const deviceAA = E.gfx.post.antialias;
  if (mode === 'oldLow') { E.settings.applyPreset('low'); E.gfx.post.antialias = 'off'; E.settings.set('ao', false); E.settings.set('bloom', false); }
  else { E.settings.applyPreset(mode); if (mode === 'high') E.gfx.post.antialias = 'msaa'; }
  const R = E.renderer, cam = E.camera;
  const sample = (pts) => {
    E.dev.step(0.3, { describe: false }); E.dev.step(0.3, { describe: false });   // two frames: the low preset redraws the sun's map every other frame, so a change shows in it one frame later at worst
    const W = R.domElement.width, H = R.domElement.height, c2 = Object.assign(document.createElement('canvas'), { width: W, height: H }), ctx = c2.getContext('2d');
    ctx.drawImage(R.domElement, 0, 0, W, H);
    const b = ctx.getImageData(0, 0, W, H).data, L = (x, y) => { const k = (y * W + x) * 4; return 0.2126 * b[k] + 0.7152 * b[k + 1] + 0.0722 * b[k + 2]; };
    return { W, H, L, at: p => { const v = new THREE.Vector3(...p).project(cam), x = Math.min(W - 2, Math.max(1, Math.round((v.x + 1) / 2 * W))), y = Math.min(H - 2, Math.max(1, Math.round((1 - v.y) / 2 * H))); let s = 0; for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) s += L(x + i, y + j); return s / 9; }, pts };
  };
  return { E, THREE, cam, roof, sample, deviceAA };
}

export const specs = [
  {
    name: '[guard] low preset: roofed room with a window: the sun shade is there, AO darkens the wall foot against its middle, edges are smoother than the old low, indoor / outdoor light is the same order as high',
    timeout: 240000,
    url: '/tests/threads/',
    async run({ check, ev }) {
      const r = await ev(async src => {
        const out = {}, roomRun = (0, eval)(`(${src})`);
        for (const mode of ['low', 'high', 'oldLow']) {
          const { E, THREE, cam, roof, sample, deviceAA } = await roomRun(`low-picture-${mode}`, mode);
          const o = out[mode] = { preset: E.settings.get('quality'), aa: E.gfx.post.antialias, ratio: +(E.renderer.getPixelRatio() * E.gfx.post.sceneScale).toFixed(2), post: E.dev.describe?.().render?.post ?? null };
          o.deviceAA = deviceAA; o.samples = E.describe().render.antialias.samples;
          o.fxaa = !!E.gfx.post.get('fxaa')?.enabled; o.ao = !!E.gfx.post.get('ao')?.enabled; o.aoParams = { ...E.gfx.post.get('ao').params };
          // inside: a camera in the room looking at the north wall; points: the wall's foot and its middle (nothing direct reaches either, so the ambient and its occlusion decide)
          cam.position.set(2.5, 1.5, 2.4); cam.lookAt(-0.5, 1.0, -3); cam.updateMatrixWorld();
          let s = sample();
          o.foot = s.at([-1.2, 0.1, -2.97]); o.mid = s.at([-1.2, 1.6, -2.97]); o.roomMean = (() => { let t = 0, n = 0; for (let y = 0; y < s.H; y += 4) for (let x = 0; x < s.W; x += 4) { t += s.L(x, y); n++; } return t / n; })();
          // the roof shades the room floor: the same floor point with the roof hidden is brighter (the sun's map is there)
          o.shaded = s.at([1, 0.03, 0]); roof.visible = false; s = sample(); o.unshaded = s.at([1, 0.03, 0]); roof.visible = true;
          // outside: the ground in the sun beside the house
          cam.position.set(9, 2.5, 9); cam.lookAt(6, 0, 6); cam.updateMatrixWorld();
          s = sample(); let t = 0, n = 0; for (let y = 0; y < s.H; y += 4) for (let x = 0; x < s.W; x += 4) { t += s.L(x, y); n++; } o.outMean = t / n;
          // an edge: a dark box against the lit ground at an angle; hard steps are neighbour pairs that differ by over half the range
          for (const m of [...E.scene.children]) if (m.isMesh) m.visible = false;
          const bar = new THREE.Mesh(new THREE.BoxGeometry(8, 0.1, 0.1), new THREE.MeshBasicMaterial({ color: 0x000000 })); bar.rotation.y = 0.33; bar.position.set(6, 0.1, 6); E.scene.add(bar);
          const gr = new THREE.Mesh(new THREE.PlaneGeometry(80, 80), new THREE.MeshBasicMaterial({ color: 0x777777 })); gr.rotation.x = -Math.PI / 2; E.scene.add(gr);
          cam.position.set(6, 6, 6.01); cam.lookAt(6, 0, 6); cam.updateMatrixWorld();
          s = sample(); let mn = 999, mx = 0; const hist = new Array(256).fill(0);
          for (let y = 0; y < s.H; y++) for (let x = 0; x < s.W; x++) { const a = s.L(x, y); mn = Math.min(mn, a); mx = Math.max(mx, a); hist[Math.round(a)]++; }
          // the lit plateau is the median (the ground fills most of the frame), not the maximum: the upscaler's overshoot at an unsmoothed edge lifts the maximum above the plateau, which would
          // move the 15 % / 85 % bands and count the whole flat ground as in-between
          let acc = 0, med = 0; while (acc < s.W * s.H / 2) acc += hist[med++];
          const rg = med - mn; mx = med; let hard = 0, mid = 0;
          for (let y = 1; y < s.H - 1; y++) for (let x = 1; x < s.W - 1; x++) { const a = s.L(x, y); if (Math.abs(a - s.L(x + 1, y)) > rg * 0.5) hard++; if (a > mn + rg * 0.15 && a < mx - rg * 0.15) mid++; }
          o.edge = { hard, mid, mn, mx, w: s.W, h: s.H };
          // frame time: mean wall ms of a drawn step (software rendering: an order of magnitude, not a device number)
          for (const m of [...E.scene.children]) if (m.isMesh) m.visible = true; bar.visible = false; gr.visible = false;
          cam.position.set(2.5, 1.5, 2.4); cam.lookAt(-0.5, 1.0, -3); cam.updateMatrixWorld();
          E.dev.step(0.1, { describe: false }); const t0 = performance.now(); for (let i = 0; i < 8; i++) E.dev.step(1 / 60, { describe: false }); o.stepMs = (performance.now() - t0) / 8;
          E.dispose();
        }
        return out;
      }, roomRun.toString());
      console.log('  low-picture numbers:', J(r));
      const lo = r.low, hi = r.high, old = r.oldLow;
      check('low preset: scene drawn at 0.75 x resolution (buffer ratio x scene scale; the canvas itself stays full size and EASU brings it up), the device\'s antialias kept and on (FXAA on a weak device such as SwiftShader, MSAA samples on a real GPU), AO on', lo.preset === 'low' && lo.aa === lo.deviceAA && (lo.aa === 'fxaa' ? lo.fxaa : lo.aa === 'msaa' && lo.samples > 0 && !lo.fxaa) && lo.ratio < 1 && lo.ao, J(lo));
      check('low: AO runs cheaper (half the resolution), high keeps the game values', lo.aoParams.resolutionScale === 0.5 && hi.aoParams.resolutionScale === 1 && !hi.fxaa, J([lo.aoParams, hi.aoParams]));
      check('low: the wall foot is darker than the wall middle (AO), and the old low (AO off) shows it less', lo.foot < lo.mid * 0.93 && lo.foot / lo.mid < old.foot / old.mid, J([lo.foot, lo.mid, old.foot, old.mid]));
      check('low: edges are smoother than the old low (0.75 x scene, EASU, no antialiasing): fewer hard steps, more in-between pixels', lo.edge.hard < old.edge.hard * 0.7 && lo.edge.mid > old.edge.mid, J([lo.edge, old.edge]));
      check('low: the sun shadow is there (the floor under the roof is darker than the same floor with the roof hidden)', lo.shaded < lo.unshaded * 0.9, J([lo.shaded, lo.unshaded]));
      const rl = lo.roomMean / lo.outMean, rh = hi.roomMean / hi.outMean;
      check('low: indoor / outdoor light is the same order as high (within a factor 1.6)', rl > rh / 1.6 && rl < rh * 1.6, J({ rl, rh, lo: [lo.roomMean, lo.outMean], hi: [hi.roomMean, hi.outMean] }));
    },
  },
];
