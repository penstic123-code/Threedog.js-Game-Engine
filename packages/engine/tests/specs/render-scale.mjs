// The render ratio splits into the drawing buffer's ratio B and the scene scale s (core/scene/pixelRatio.js): the buffer stays whole, the scene pass draws B x s,
// and the post chain upscales it in the resolve slot (EASU, render/fx/upscale.tsl.js) or at a temporal antialias effect (TAAU). Read off the built chain:
// render target sizes, the chain order, the pass objects, not "no error". Runs on the pixelSize page in ratio mode with one ldr effect (vignette).
const PAGE = '/tests/pixel-size/index.html?plain=1&post=1';

/** In the page: the facts of the built chain after a few frames */
const FACTS = `window.chainFacts = async () => {
  await frames(3);
  const post = engine.gfx.post, P = post._pipe, R = engine.renderer, up = post.get('upscale');
  const aoN = post.get('ao')?._impl?.nodes ?? [], gtao = aoN.find(n => n._aoRenderTarget), pre = aoN.find(n => n.isPassNode && n.overrideMaterial), map = aoN.find(n => n.isDenoiseNode)?.getTextureNode().value;
  const ao = gtao ? { gtaoW: gtao._aoRenderTarget.width, gtaoScale: gtao.resolutionScale, aoRes: post.get('ao')._u.resolutionScale.value, preW: pre?.renderTarget.width, mapW: map?.image.width } : null;
  const fsr = up?._impl?.nodes.find(n => n._rcasRT), taau = post._list.flatMap(h => h._impl?.nodes ?? []).find(n => n._historyRenderTarget);
  return { B: R.getPixelRatio(), s: post.sceneScale, canvas: R.domElement.width, sceneW: P?.scenePass.renderTarget.width ?? null, sceneH: P?.scenePass.renderTarget.height ?? null, passScale: P?.scenePass.getResolutionScale() ?? null,
    order: P?.order ?? [], key: P?.key ?? null, followers: [...post._followers].filter(f => f.renderTarget).map(f => [f.getResolutionScale(), f.renderTarget.width]), ao,
    fsrW: fsr?._rcasRT.width ?? null, taauW: taau?._historyRenderTarget.width ?? null, how: post._upscaleHow(), upscaled: engine.describe().render.scale.upscaled };
};`;


/**
 * In the page: a picture made at the scene pass's own size (one source pixel = one pixel the scene pass draws, nearest), and its readings off a screenshot.
 * Left half: a 30 degree edge between two grey plateaus (not black and white: ringing past a saturated plateau would be clamped away). Right half: 1 px lines
 * every 24 px on a dark ground. A flat grey frame around both, for the outermost rows and columns.
 */
const LOOK = `window.lookPaint = (rw, rh) => {
  const M = 12, tan = Math.tan(Math.PI / 6), data = new Uint8Array(rw * rh * 4), x1 = rw / 2 - 8, x2 = rw / 2 + 8, cx = (M + x1) / 2, cy = rh / 2;
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    let v = 128;
    if (y >= M && y < rh - M) {
      if (x >= M && x < x1) v = y + 0.5 < cy + (x + 0.5 - cx) * tan ? 192 : 64;
      else if (x >= x2 && x < rw - M) v = (x - x2 - 12) % 24 === 0 || (y - M - 12) % 24 === 0 ? 224 : 32;
    }
    const i = ((rh - 1 - y) * rw + x) * 4;   // a DataTexture's first row is the bottom
    data[i] = data[i + 1] = data[i + 2] = v; data[i + 3] = 255;
  }
  const t = new THREE.DataTexture(data, rw, rh);
  t.magFilter = t.minFilter = THREE.NearestFilter; t.needsUpdate = true;
  engine.scene.background?.dispose?.(); engine.scene.background = t;
};
window.lookRead = async (b64, rw, rh) => {
  const img = await createImageBitmap(await (await fetch('data:image/png;base64,' + b64)).blob()), Wo = img.width, Ho = img.height;
  const c = new OffscreenCanvas(Wo, Ho).getContext('2d', { willReadFrequently: true }); c.drawImage(img, 0, 0);
  const d = c.getImageData(0, 0, Wo, Ho).data;
  return lookMeasure((x, y) => d[(y * Wo + x) * 4], Wo, Ho, rw, rh);
};
/** EASU's own output, before RCAS: read back from FSR1Node's render target (half float, display values, first row at the bottom on the WebGL2 backend, at the top on WebGPU), in the same 0..255 units as a screenshot */
window.lookReadEasu = async (rw, rh) => {
  const f = engine.gfx.post.get('upscale')._impl.nodes.find(n => n._rcasRT), rt = f._easuRT, Wo = rt.width, Ho = rt.height;
  const d = await engine.renderer.readRenderTargetPixelsAsync(rt, 0, 0, Wo, Ho);
  const top = engine.renderer.backend?.isWebGPUBackend === true, h = d instanceof Uint16Array ? THREE.DataUtils.fromHalfFloat : v => v;
  return lookMeasure((x, y) => 255 * h(d[((top ? y : Ho - 1 - y) * Wo + x) * 4]), Wo, Ho, rw, rh);
};
const lookMeasure = (L, Wo, Ho, rw, rh) => {
  const k = Wo / rw, ky = Ho / rh, M = 12, a = Math.PI / 6, tan = Math.tan(a);
  const x1 = rw / 2 - 8, x2 = rw / 2 + 8, cx = (M + x1) / 2, cy = rh / 2;
  const bil = (x, y) => { x -= 0.5; y -= 0.5; const i = Math.max(0, Math.min(Wo - 2, Math.floor(x))), j = Math.max(0, Math.min(Ho - 2, Math.floor(y))), fx = Math.max(0, Math.min(1, x - i)), fy = Math.max(0, Math.min(1, y - j));
    return (L(i, j) * (1 - fx) + L(i + 1, j) * fx) * (1 - fy) + (L(i, j + 1) * (1 - fx) + L(i + 1, j + 1) * fx) * fy; };
  // across the edge: profiles perpendicular to it, t > 0 on the bright side
  const widths = [], peaks = [], over = []; let hiSum = 0, loSum = 0;
  for (let xs = cx - 90; xs <= cx + 90; xs += 3) {
    const ox = xs * k, oy = (cy + (xs - cx) * tan) * ky, ts = [], vs = [];
    for (let t = -10; t <= 10.001; t += 0.25) { ts.push(t); vs.push(bil(ox + t * Math.sin(a), oy - t * Math.cos(a))); }
    const mean = f => { const w = vs.filter((_, i) => f(ts[i])); return w.reduce((p, q) => p + q, 0) / w.length; };
    const lo = mean(t => t <= -8), hi = mean(t => t >= 8);
    const cross = (from, level) => { for (let i = from; i < vs.length - 1; i++) if (vs[i] < level && vs[i + 1] >= level) return [i, ts[i] + (level - vs[i]) / (vs[i + 1] - vs[i]) * (ts[i + 1] - ts[i])]; return [vs.length, NaN]; };
    const [i10, t10] = cross(0, lo + 0.1 * (hi - lo)), [, t90] = cross(i10, lo + 0.9 * (hi - lo));
    widths.push(t90 - t10);
    let pk = 0; for (let i = 0; i < vs.length - 1; i++) pk = Math.max(pk, (vs[i + 1] - vs[i]) / (ts[i + 1] - ts[i]));
    peaks.push(pk / (hi - lo));
    over.push(Math.max(0, Math.max(...vs) - hi, lo - Math.min(...vs))); hiSum += hi; loSum += lo;
  }
  const avg = a => a.reduce((p, q) => p + q, 0) / a.length;
  // the 1 px lines: every row of a vertical line and every column of a horizontal one has a pixel brighter than the ground
  const gnd = []; for (let y = Math.round((M + 2) * ky); y < Math.round((rh - M - 2) * ky); y += 5) for (let x = Math.round((x2 + 2) * k); x < Math.round((rw - M - 2) * k); x += 5) gnd.push(L(x, y));
  gnd.sort((p, q) => p - q); const bg = gnd[gnd.length >> 1];
  let rows = 0, cut = 0, minUp = 255, lines = 0;
  for (let xs = x2 + 12; xs < rw - M - 4; xs += 24) {
    const xo = Math.round((xs + 0.5) * k); lines++;
    for (let y = Math.round((M + 4) * ky); y < Math.round((rh - M - 4) * ky); y++) { let m = 0; for (let x = xo - 2; x <= xo + 1; x++) m = Math.max(m, L(x, y)); rows++; minUp = Math.min(minUp, m - bg); if (m <= bg) cut++; }
  }
  for (let ys = M + 12; ys < rh - M - 4; ys += 24) {
    const yo = Math.round((ys + 0.5) * ky); lines++;
    for (let x = Math.round((x2 + 4) * k); x < Math.round((rw - M - 4) * k); x++) { let m = 0; for (let y = yo - 2; y <= yo + 1; y++) m = Math.max(m, L(x, y)); rows++; minUp = Math.min(minUp, m - bg); if (m <= bg) cut++; }
  }
  // the outermost row and column against the next one in, over the flat frame
  const row = y => { let s = 0, n = 0; for (let x = Math.round(Wo * 0.1); x < Math.round(Wo * 0.9); x++) { s += L(x, y); n++; } return s / n; };
  const col = x => { let s = 0, n = 0; for (let y = Math.round(Ho * 0.1); y < Math.round(Ho * 0.9); y++) { s += L(x, y); n++; } return s / n; };
  const r = v => +v.toFixed(2);
  return { shot: [Wo, Ho], src: [rw, rh], plateau: [r(loSum / widths.length), r(hiSum / widths.length)], width: r(avg(widths)), peak: +avg(peaks).toFixed(4), overshoot: r(Math.max(...over)),
    lines: { count: lines, samples: rows, cut, minAboveGround: r(minUp), ground: bg },
    border: { top: r(row(0) - row(1)), bottom: r(row(Ho - 1) - row(Ho - 2)), left: r(col(0) - col(1)), right: r(col(Wo - 1) - col(Wo - 2)), edgeRows: [r(row(0)), r(row(1)), r(row(Ho - 2)), r(row(Ho - 1))] } };
};`;

export const specs = [
  {
    name: 'render scale: one owner splits the ratio into buffer x scene scale; the chain upscales in the resolve slot',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async src => {
        eval(src);
        const post = engine.gfx.post, R = engine.renderer, base = engine.view.adaptive.base, t = f => { try { f(); return null; } catch (e) { return `${e.code ?? ''} ${e.message}`; } };
        post.antialias = 'fxaa';
        const out = { base, start: await chainFacts() };
        engine.view.setPixelRatio(base * 0.5); out.half = await chainFacts();
        engine.view.setPixelRatio(base); out.whole = await chainFacts();
        // followers are registered at s = 1 too: dropping below 1 moves every one of them
        const pass1 = post._pipe.scenePass;
        const passes = [];
        engine.view.setPixelRatio(base * 0.75); passes.push(post._pipe.scenePass === pass1); out.f75 = await chainFacts(); passes.push(post._pipe.scenePass === pass1);
        engine.view.setPixelRatio(base * 0.6); out.f60 = await chainFacts();
        engine.view.setPixelRatio(base * 0.9); out.f90 = await chainFacts();
        passes.push(post._pipe.scenePass === pass1); out.samePass = passes.every(Boolean); out.passes = passes;
        // an adaptive step only moves s: the canvas keeps its size. The ladder holds the resolution step alone: on a strong device the default
        // ladder lowers effects (ao) first, and what is read here is how the resolution step splits the ratio
        const a = engine.view.adaptive, w0 = console.warn; console.warn = () => {};
        a.steps = ['resolution'];
        Object.assign(a, { target: 60, t: 0, age: 10, cooldown: 0 }); a.on = true;
        for (let k = 0; k < 90; k++) engine._adapt(1 / 60, 40, false, 40);
        console.warn = w0; out.adaptive = await chainFacts(); a.on = false;
        // bloom's mips and an extra scene pass are drawn at a share of the buffer: they follow s (bloom keeps its own half, the pass is the scene's size)
        let bl, ex;
        const bh = post.add({ name: 'followProbe', slot: 'hdr', node: (input, { display, scene, camera }) => { bl = display.bloom(input, 0.3, 0.5, 0.85); ex = display.pass(scene, camera); return input.add(bl); } });
        engine.view.setPixelRatio(base * 0.5); await chainFacts(); out.follow = { bloom: bl.getResolutionScale(), pass: ex.getResolutionScale() };
        engine.view.setPixelRatio(base); await chainFacts(); out.followBack = { bloom: bl.getResolutionScale(), pass: ex.getResolutionScale() }; bh.remove();
        // a ceiling above the whole ratio (the game's setPixelRatio(1.3 x base)): adaptive steps under it keep the buffer at the ceiling and move only s
        engine.view.setPixelRatio(base * 1.3);
        Object.assign(a, { target: 60, t: 0, age: 10, cooldown: 0 }); a.on = true;
        for (let k = 0; k < 90; k++) engine._adapt(1 / 60, 40, false, 40);
        out.adaptiveHigh = await chainFacts(); a.on = false; a.steps = null; engine.view.setPixelRatio(base);
        // the player's upscale row off: no upscaling, the buffer is the ratio (the browser stretches it), no upscale stage
        engine.view.setPixelRatio(base * 0.75); engine.mod.get('render.upscaler').take({ owner: 'game', set: 'off' }); out.rowOff = await chainFacts();
        engine.mod.get('render.upscaler').release('game'); engine.view.setPixelRatio(base);
        out.resolveSlot = t(() => post.add({ name: 'mine', slot: 'resolve', node: c => c }));
        return out;
      }, FACTS);
      const { base, start, half, whole, f75, f60, f90, adaptive } = r, W = start.canvas, J = JSON.stringify;
      console.log(`  base ${base}: start ${J(start)}\n  half ${J(half)}\n  whole ${J(whole)}\n  0.75/0.6/0.9 ${J([f75.key, f60.key, f90.key])} adaptive ${J(adaptive)}`);
      check('below the whole ratio: the buffer stays whole (B = base), s = p / B, the scene pass scale is s', half.B === base && Math.abs(half.s - 0.5) < 1e-6 && half.passScale === half.s && half.canvas === W, J(half));
      check('s = 0.5: the scene pass target is half the buffer, fxaa\'s input target too, the FSR1 output is the buffer', half.sceneW === Math.floor(W * 0.5) && half.followers.length > 0 && half.followers.every(([sc, w]) => sc === 0.5 && w === Math.floor(W * 0.5)) && half.fsrW === W, J(half));
      check('s = 0.5: the AO follows (aoCore setScale): GTAO at s x its own precision, its prepass and denoised map at the scene pass size; its precision value is not touched',
        half.ao && Math.abs(half.ao.gtaoScale - 0.5 * half.ao.aoRes) < 1e-6 && half.ao.gtaoW === Math.round(W * 0.5 * half.ao.aoRes) && half.ao.preW === half.sceneW && half.ao.mapW === half.sceneW
        && whole.ao && whole.ao.aoRes === half.ao.aoRes && whole.ao.preW === W, J([half.ao, whole.ao]));
      check('chain order below 1: tone mapping, fxaa, upscale, then the ldr effect', half.order.slice(-4).join() === 'output (tone mapping),fxaa,upscale,vignette', J(half.order));
      check('describe says the chain upscales with EASU at s and its floor', half.upscaled?.by === 'easu' && half.upscaled.s === 0.5 && typeof half.upscaled.floor === 'number', J(half.upscaled));
      check('at the whole ratio: s = 1, no upscale stage, describe upscaled false', whole.s === 1 && whole.B === base && !whole.order.includes('upscale') && whole.upscaled === false, J(whole));
      check('s inside (0, 1): the chain key stays and the scene pass is the same object across a crossing of 1', f75.key === f60.key && f60.key === f90.key && r.samePass, J([f75.key, f60.key, f90.key, r.passes]));
      check('followers made at s = 1 follow s down', f75.followers.length > 0 && f75.followers.every(([sc]) => sc === 0.75), J(f75.followers));
      check('bloom and an extra scene pass follow s (bloom half of it), and are back at 0.5 / 1 at the whole ratio', r.follow.bloom === 0.25 && r.follow.pass === 0.5 && r.followBack.bloom === 0.5 && r.followBack.pass === 1, J([r.follow, r.followBack]));
      check('a ceiling above the whole ratio: adaptive lowers s under it, the buffer stays at the ceiling', r.adaptiveHigh.s < 1 && Math.abs(r.adaptiveHigh.B - base * 1.3) < 0.01, J(r.adaptiveHigh));
      check('an adaptive step lowers s, never the canvas', adaptive.s < 0.9 && adaptive.canvas === W && adaptive.B === base, J(adaptive));
      check('upscale row off at p = 0.75: s = 1, B = p, no upscale stage, describe says the browser stretches', r.rowOff.s === 1 && Math.abs(r.rowOff.B - base * 0.75) < 1e-6 && !r.rowOff.order.includes('upscale') && r.rowOff.how === null && r.rowOff.upscaled?.by === 'stretch', J(r.rowOff));
      check("a game's add({ slot: 'resolve' }) is an unknown slot", /^post-effect .*unknown slot 'resolve'/.test(r.resolveSlot ?? ''), r.resolveSlot);
    },
  },
  {
    name: 'render scale: pixelSize, a ratio the game wrote, post.take() keep s at 1; a photo keeps s and moves only the buffer',
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async src => {
        eval(src);
        const post = engine.gfx.post, R = engine.renderer, base = engine.view.adaptive.base, out = {};
        engine.view.setPixelRatio(base * 0.75); await frames(2);
        // photo: s stays, B doubles while it draws, the chain is not rebuilt; afterwards the ratio is p again, not B
        const set = R.setPixelRatio.bind(R), seen = [], key = post._pipe.key;
        R.setPixelRatio = v => { seen.push([v, post.sceneScale]); return set(v); };
        engine.photo.take({ scale: 2 });
        R.setPixelRatio = set;
        out.photo = { seen, keySame: post._pipe.key === key, ratio: R.getPixelRatio() * post.sceneScale, s: post.sceneScale };
        // take(): no engine chain to upscale in, the buffer becomes the ratio; given back, the ratio splits again
        const hold = post.take(); out.taken = { s: post.sceneScale, B: R.getPixelRatio(), how: post._upscaleHow() };
        hold.remove(); out.back = { s: post.sceneScale, B: R.getPixelRatio() };
        // pixelSize: art pixels are hard edges
        engine.view.setPixelSize(2); engine._resize(); out.pixel = { s: post.sceneScale, B: R.getPixelRatio(), dpr: devicePixelRatio };
        engine.view.setPixelSize(null); await frames(2); out.unpixel = { s: post.sceneScale };
        // a direct renderer write: the engine yields, the buffer is the game's and the scene pass is not scaled
        R.setPixelRatio(0.8); engine._oPixelRatio.check(); await frames(2);
        out.game = { s: post.sceneScale, B: R.getPixelRatio(), passScale: post._pipe.scenePass.getResolutionScale(), why: engine.describe().render.scale.upscaled };
        // handed back: the ratio is the engine's again and splits again (it stayed one whole buffer, stretched by the browser, before)
        engine.view.manual('pixelRatio', false); await frames(2);
        out.handed = { s: post.sceneScale, B: R.getPixelRatio() };
        return out;
      }, FACTS);
      const J = JSON.stringify, { photo, taken, back, pixel, unpixel, game, handed } = r;
      console.log(`  ${J(r)}`);
      check('photo: during the shot s stays 0.75 and only B moves; the chain key is the same; afterwards the ratio is p (0.75 of base)', photo.seen.length >= 2 && photo.seen[0][1] === 0.75 && photo.keySame && Math.abs(photo.s - 0.75) < 1e-6 && Math.abs(photo.ratio - 0.75) < 0.01, J(photo));
      check('post.take(): s = 1, the buffer is the ratio, the predicate says why not', taken.s === 1 && Math.abs(taken.B - 0.75) < 0.01 && taken.how === null, J(taken));
      check('post.take() given back: the ratio splits again', Math.abs(back.s - 0.75) < 1e-6 && back.B === 1, J(back));
      check('pixelSize 2: s = 1, B = dpr / 2', pixel.s === 1 && Math.abs(pixel.B - pixel.dpr / 2) < 1e-9, J(pixel));
      check('pixelSize off: the ratio splits again', Math.abs(unpixel.s - 0.75) < 1e-6, J(unpixel));
      check('a direct renderer.setPixelRatio: the engine yields, s = 1 and the scene pass scale is 1; describe says the browser stretches', game.s === 1 && game.B === 0.8 && game.passScale === 1 && game.why?.by === 'stretch', J(game));
      check('the ratio handed back to the engine splits again', Math.abs(handed.s - 0.75) < 1e-6 && handed.B === 1, J(handed));
    },
  },
  {
    name: 'render scale: the fog grid is made from the render size (the scene pass reads it there), not the drawing buffer',
    url: '/tests/fog-look/index.html?threedog-preset=high',
    async run({ check, ev }) {
      const r = await ev(async () => {
        const fog = engine.gfx.fog, base = engine.view.adaptive.base, R = engine.renderer;
        engine.view.setPixelRatio(base * 0.5); await __t.frames(4);
        const buf = { x: R.domElement.width, y: R.domElement.height }, s = engine.gfx.post.sceneScale, cell = fog._tierVolume().cell, g = fog._P.grid.value;
        const out = { s, buf: [buf.x, buf.y], cell, grid: [g.x, g.y], want: [Math.ceil(Math.floor(buf.x * s) / cell), Math.ceil(Math.floor(buf.y * s) / cell)] };
        engine.view.setPixelRatio(base);
        return out;
      });
      check('s = 0.5: the fog grid is ceil(render size / cell), not from the buffer', r.s === 0.5 && r.grid[0] === Math.min(160, r.want[0]) && r.grid[1] === Math.min(90, r.want[1]), JSON.stringify(r));
    },
  },
  {
    name: "render scale: a temporal antialias effect upscales itself (TAAU); a velocity-only effect leaves it to EASU",
    url: PAGE,
    async run({ check, ev }) {
      const r = await ev(async src => {
        eval(src);
        const post = engine.gfx.post, base = engine.view.adaptive.base;
        // a velocity reader that is not antialiasing (a motion blur): EASU still upscales
        const blur = post.add({ name: 'blur', slot: 'hdr', needsBuffers: ['velocity'], node: c => c });
        engine.view.setPixelRatio(base * 0.75);
        const easu = await chainFacts();
        blur.remove();
        // the temporal antialias contract: about.acts 'antialias' and velocity; it reads ctx.upscaled and builds TAAU at s < 1
        const taa = post.add({ name: 'taa', slot: 'hdr', order: 900, needsBuffers: ['velocity'], about: { acts: 'antialias' },
          node: (c, { upscaled, display, scenePass, camera }) => (upscaled === 'taau' ? display.taau(display.texture(c), scenePass.getTextureNode('depth'), scenePass.getTextureNode('velocity'), camera) : c) });
        const t = await chainFacts();
        engine.view.setPixelRatio(base); const t1 = await chainFacts();
        taa.remove();
        return { easu, t, t1 };
      }, FACTS);
      const J = JSON.stringify, { easu, t, t1 } = r;
      console.log(`  ${J(r)}`);
      check('a velocity-only effect: the predicate is easu and FSR1 upscales', easu.how === 'easu' && easu.fsrW === easu.canvas, J(easu));
      check('temporal antialias at s = 0.75: taau, a TAAUNode with its history at the buffer size, no FSR1Node', t.how === 'taau' && t.taauW === t.canvas && t.fsrW === null && t.upscaled?.by === 'taau', J(t));
      check('the same effect at s = 1: rebuilt without TAAU (it read ctx.upscaled)', t1.s === 1 && t1.taauW === null, J(t1));
    },
  },
  {
    // One spec for two backends: the suite runs it on WebGPURenderer's WebGL2 fallback, `node packages/tools/real-webgpu.mjs "the picture"` on real WebGPU (same page, same readings)
    name: 'render scale: the picture at s = 0.5, EASU against the browser stretch (edge, ringing, 1 px lines, outer rows and columns), and TAAU drawn',
    url: PAGE,
    async run({ check, ev, page }) {
      const J = JSON.stringify;
      const look = async (setup) => {
        const f = await ev(async ([src, look, setup]) => { eval(src); eval(look); return await window.lookSetup(setup); }, [FACTS, LOOK, setup]);
        const shot = (await page.screenshot({ type: 'png', clip: f.rect })).toString('base64');
        const easuRT = setup.easu ? await ev(([w, h]) => window.lookReadEasu(w, h), [f.rw, f.rh]) : null;
        await ev(() => window.lookRestore());
        return { ...(await ev(([b, w, h]) => window.lookRead(b, w, h), [shot, f.rw, f.rh])), facts: f.facts, backend: f.backend, easuRT };
      };
      // sets the scene up in the page: ratio, upscale row, effects, then the picture at the scene pass's size
      await ev(() => {
        window.lookSetup = async how => {
          const post = engine.gfx.post, base = engine.view.adaptive.base; let hold;
          engine.view.setPixelRatio(base * how.p); if (how.upscale) engine.mod.get('render.upscaler').release('game'); else engine.mod.get('render.upscaler').take({ owner: 'game', set: 'off' });
          if (how.taa) hold = post.add({ name: 'taa', slot: 'hdr', order: 900, needsBuffers: ['velocity'], about: { acts: 'antialias' },
            node: (c, { upscaled, display, scenePass, camera }) => (upscaled === 'taau' ? display.taau(display.texture(c), scenePass.getTextureNode('depth'), scenePass.getTextureNode('velocity'), camera) : c) });
          let facts = await chainFacts(); const c = engine.renderer.domElement;   // the chain is rebuilt for the new ratio and effect: its pass size is read after that
          const rw = facts.sceneW, rh = facts.sceneH;
          lookPaint(rw, rh); await frames(how.taa ? 32 : 6); facts = await chainFacts();
          const b = c.getBoundingClientRect();
          window.lookRestore = () => { hold?.remove(); engine.mod.get('render.upscaler').release('game'); engine.view.setPixelRatio(base); };
          return { rect: { x: b.x, y: b.y, width: b.width, height: b.height }, rw, rh, facts, backend: engine.describe().renderer?.backend ?? null };
        };
      });
      const easu = await look({ p: 0.5, upscale: true, easu: true }), stretch = await look({ p: 0.5, upscale: false }), taau = await look({ p: 0.75, upscale: true, taa: true });
      console.log(`  backend ${easu.backend}\n  EASU ${J(easu)}\n  stretch ${J(stretch)}\n  TAAU ${J(taau)}`);
      check('sources: s = 0.5 draws the picture at half the buffer, the control (upscale row off) at the same size, the control is not upscaled',
        easu.facts.s === 0.5 && easu.facts.how === 'easu' && easu.facts.sceneW === easu.src[0] && stretch.facts.s === 1 && stretch.src[0] === easu.src[0] && stretch.src[1] === easu.src[1] && stretch.shot[0] === easu.shot[0], J([easu.facts, stretch.facts]));
      check('9(a) the 30 degree edge is sharper with EASU than with the browser stretch: narrower 10-90% width and higher gradient peak',
        easu.width < stretch.width && easu.peak > stretch.peak, `EASU width ${easu.width} peak ${easu.peak}; stretch width ${stretch.width} peak ${stretch.peak}`);
      // RCAS (three's FSR1Node, AMD's port): out = e + L (S - 4e) / (1 + 4L), L < 0 with L = lobe * 2^-sharpness and lobe >= -(1/4 - 1/16). The cross sum S = b+d+f+h, so 4e - S is at most n * step for
      // n neighbours across the edge, n <= 2 on a straight edge between two plateaus. With |L| = (3/16) 2^-0.2 the overshoot is at most n |L| / (1 - 4 |L|) of the step. The limiter keeps the result
      // inside 0..1, not inside the local range, so this is the bound the algorithm gives, not zero.
      const Lmax = (3 / 16) * 2 ** -0.2, bound = 2 * Lmax / (1 - 4 * Lmax), step = easu.plateau[1] - easu.plateau[0];
      check('9(b) EASU alone (its own clamp to the 4 nearest texels): the overshoot past either plateau is at most 2 levels (of 255)', easu.easuRT.overshoot <= 2, `EASU alone ${easu.easuRT.overshoot}`);
      check(`9(b) EASU + RCAS 0.2: the overshoot is within RCAS's own bound, ${bound.toFixed(3)} of the step (${(bound * step).toFixed(1)} levels here)`, easu.overshoot <= bound * step, `with RCAS ${easu.overshoot} (${(easu.overshoot / step).toFixed(3)} of the step ${step}), stretch ${stretch.overshoot}`);
      console.log(`  9(b) overshoot (levels): EASU alone ${easu.easuRT.overshoot}, EASU + RCAS 0.2 ${easu.overshoot}, stretch ${stretch.overshoot}; edge width ${easu.easuRT.width} / ${easu.width} / ${stretch.width}`);
      check('9(c) 1 px lines stay connected: every row of a vertical line and every column of a horizontal one has a pixel brighter than the ground', easu.lines.cut === 0 && easu.lines.samples > 0, J(easu.lines));
      console.log(`  9(d) outermost minus next row/column (levels, reported only, no threshold): EASU ${J(easu.border)}  stretch ${J(stretch.border)}`);
      check('TAAU at s = 0.75 draws: a TAAUNode ran, both plateaus are there and apart', taau.facts.how === 'taau' && taau.facts.taauW === taau.facts.canvas && taau.plateau[1] - taau.plateau[0] > 32 && Number.isFinite(taau.width), J(taau));
    },
  },
];
