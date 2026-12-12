// Tone mapping on background / clear color across direct vs post chain and MSAA on / off.
export const specs = [
  {
    name: '[guard] with a tone curve the game picked, a THREE.Color background or the clear color is the same pixel with effects on / off and MSAA on / off (tone-mapped on both paths)',
    url: '/tests/perf/index.html?mode=city&autoExposure=0',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { THREE } = threedogTest, p = engine.gfx.post, R = engine.renderer, S = engine.scene;
        const sz = R.getSize(new THREE.Vector2()), aa = p.antialias, bg = S.background, W = 32, H = 24;
        const shown = S.children.filter(o => o.visible); for (const o of shown) o.visible = false;
        R.setSize(W, H, false);
        const col = new THREE.Color(0x88ccff); S.background = col;
        // the default ao effect puts the chain on: this guard compares the direct path with the chain, so every default effect is paused for it
        const paused = p._list.filter(e => e.enabled); for (const e of paused) e.enabled = false;
        const tone0 = R.toneMapping; R.toneMapping = THREE.AgXToneMapping;   // only a curve the game picked makes the background take part
        const px = () => {
          p.render(0.016);
          const c = document.createElement('canvas'); c.width = W; c.height = H;
          const ctx = c.getContext('2d', { willReadFrequently: true }); ctx.drawImage(R.domElement, 0, 0, W, H);
          return [...ctx.getImageData(W >> 1, H >> 1, 1, 1).data.slice(0, 3)];
        };
        const out = { tone: R.toneMapping };
        p.antialias = 'off'; out.direct = px(); out.directActive = p.active;
        p.antialias = 'msaa'; out.msaa = px();
        const h = p.add({ name: 'bgcopy', slot: 'ldr', enabled: true, node: c => c });
        p.antialias = 'off'; out.effect = px();
        p.antialias = 'msaa'; out.both = px();
        h.remove();
        const tm = R.toneMapping; R.toneMapping = THREE.NoToneMapping; p.antialias = 'off'; out.noTone = px(); R.toneMapping = tm;
        // no background: the renderer's clear color, same four combinations
        const cc = R.getClearColor(new THREE.Color()), ca = R.getClearAlpha(); S.background = null; R.setClearColor(col, 1);
        out.clear = [];
        for (const [fx, msaa] of [[false, false], [false, true], [true, false], [true, true]]) {
          const hh = fx ? p.add({ name: 'bgcopy', slot: 'ldr', enabled: true, node: c => c }) : null;
          p.antialias = msaa ? 'msaa' : 'off'; out.clear.push(px()); hh?.remove();
        }
        R.setClearColor(cc, ca); S.background = col;
        { const c = col.clone().convertLinearToSRGB(); out.raw = [c.r, c.g, c.b].map(v => Math.round(v * 255)); }
        out.restored = S.background === col;
        S.background = bg; for (const o of shown) o.visible = true;
        for (const e of paused) e.enabled = true;
        R.toneMapping = tone0; p.antialias = aa; R.setSize(sz.x, sz.y, false);
        return out;
      });
      const d = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));
      check('Color background: direct (no effects, MSAA off) = MSAA on = an effect on = both (within 2 levels)', !r.directActive && d(r.direct, r.msaa) <= 2 && d(r.direct, r.effect) <= 2 && d(r.direct, r.both) <= 2, JSON.stringify(r));
      check('no background (clear color): direct = MSAA on = an effect on = both = the Color background pixel (within 2 levels)', r.clear.every(c => d(c, r.direct) <= 2), JSON.stringify(r.clear));
      check('it is tone-mapped on the direct path too (differs from the raw sRGB color; tone mapping off gives the raw color); scene.background is restored', r.tone !== 0 && d(r.direct, r.raw) > 4 && d(r.noTone, r.raw) <= 1 && r.restored, JSON.stringify(r));
    },
  },
];
