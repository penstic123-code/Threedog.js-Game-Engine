// The post effect handle (render/PostFX.js) and the moved sky options. Water: water-material.mjs. Weather: living-picture.mjs.
// Same format as the other files here.

const MAKE = `
  const { createEngine, water, weather, terrain, sky } = threedogTest;
  const make = mods => { const e = createEngine({ canvas: document.createElement('canvas'), headless: true, ui: { loading: false }, saveKey: 'picture-wp' }); e.use(...mods); return e; };
  const err = f => { try { f(); return ''; } catch (x) { return x.message; } };
`;
const page = fn => new Function(`${MAKE}\nreturn (${fn})();`);

export const specs = [
  {
    name: '[guard] one entry per picture value: sky keeps its start values as options; start values are live',
    url: '/tests/perf/index.html?mode=world',
    async run({ check, ev }) {
      const r = await ev(page(() => {
        const out = {};
        out.kept = [err(() => sky({ time: '12:00', dim: { stars: false } }))];
        // sky: start values land on the dome; engine.gfx.sky.uniforms, plain fields and override({ keyframes }) are live
        const s = make([sky({ dim: { stars: false } })]), U = s.gfx.sky.uniforms;
        s.gfx.sky.update(s.focus);
        out.s0 = [U.uMoonSize.value, U.uStarCloudDim.value];
        U.uMoonSize.value = 500; U.uSkyCurve.value = 0.3; s.gfx.sky.orbit.tilt = 0.1; s.gfx.sky.dim.stars = true; s.gfx.sky.update(s.focus);
        out.s1 = [U.uMoonSize.value, U.uSkyCurve.value, U.uStarCloudDim.value];
        out.sBad = err(() => s.gfx.sky.override({ keyframes: [[0.5, 0, 0, 0, 1, 1]] }));
        // the rows are an override: they draw the sky while on (uSkyMode 0, the name in the list) and remove() gives the model back
        const rows = [[0, 0x101828, 0x202838, 0x8090b0, 0.3], [0.5, 0x4080c0, 0xc0d8e8, 0xffffff, 1.2], [1, 0x101828, 0x202838, 0x8090b0, 0.3]];
        const L = s.gfx.sky.light, before = L.kf === null && U.uSkyMode.value === 1, h = s.gfx.sky.override({ name: 'rows', keyframes: rows });
        out.kfRead = [before, L.kf?.rows.length === 3 && U.uSkyMode.value === 0 && L.overrides.join() === 'rows'];
        h.remove(); out.kfRead.push(L.kf === null && U.uSkyMode.value === 1 && L.overrides.length === 0);
        s.dispose();
        return out;
      }));
      check('structural options stay (sky time and start values)', r.kept.join('') === '', JSON.stringify(r.kept));
      check('sky: start values are on the dome through engine.gfx.sky.uniforms; .value and plain fields move it; bad keyframes throw', r.s0.join() === '1400,0'
        && r.s1.join() === '500,0.3,1' && /keyframes/.test(r.sBad), JSON.stringify([r.s0, r.s1, r.sBad]));
      check('override({ keyframes }) draws the sky while it is on and names itself; remove() restores the model', r.kfRead.every(Boolean), JSON.stringify(r.kfRead));
    },
  },
  {
    name: 'post handle: add / get / set / enabled / remove; describe().render.post reads the chain',
    url: '/tests/perf/index.html?mode=city',
    async run({ check, ev }) {
      const r = await ev(() => {
        const { vignette } = threedogTest.postEffects, p = engine.gfx.post, out = {};
        const err = f => { try { f(); return ''; } catch (x) { return x.message; } };
        const rp = n => engine.describe().render.post.find(x => x.name === n);
        p.antialias = 'off';
        const names = p.list().map(x => x.name);
        const h = p.add(vignette({ enabled: true, strength: 0.5 }));
        out.add = [rp('vignette').writer, rp('vignette').params.strength, rp('vignette').point];
        h.set({ strength: 0.9 });
        out.set = [h.params.strength, rp('vignette').params.strength, h.enabled];
        out.badParam = err(() => h.set({ nothing: 1 }));
        out.enabledKey = err(() => h.set({ enabled: false }));
        out.badEnabled = err(() => { h.enabled = 'off'; });
        // a pixel snippet is an effect with a fuse, added like every other one
        const tint = p.add({ name: 'tint', node: (c, { tsl: T }) => T.vec4(c.rgb.mul(T.vec3(1, 0.9, 0.8)), c.a), slot: 'ldr', order: 5 });
        out.patch = [p.get('tint')?.slot, rp('tint').on];
        out.taken = err(() => p.add({ name: 'vignette', node: c => c }));
        tint.enabled = false; out.tintOff = [p.get('tint').enabled, rp('tint').on, rp('tint').writer];
        tint.remove(); tint.remove(); out.gone = !p.get('tint');
        tint.enabled = true;   // a stale handle reaches nothing
        const again = p.add({ name: 'tint', node: c => c, slot: 'ldr' });
        out.fresh = [again.enabled, rp('tint').writer]; again.remove(); h.remove();
        out.restored = p.list().map(x => x.name).join() === names.join();
        p.render(0.016);
        return out;
      });
      const j = JSON.stringify(r);
      check('describe().render.post shows the effect, its point and its params', r.add.join() === 'default,0.5,post.vignette.enabled', j);
      check('set() changes the params; unknown names and a non-boolean enabled throw', r.set.join() === '0.9,0.9,true' && r.badParam.includes('unknown: nothing') && r.enabledKey.includes('handle.enabled') && r.badEnabled.includes('true or false'), j);
      check('a fuse effect sits in its slot; a taken name throws', r.patch.join() === 'ldr,true' && r.taken.includes('already added'), j);
      check('enabled = false shows in describe with writer game; remove() takes it out, twice is fine', r.tintOff.join() === 'false,false,game' && r.gone, j);
      check('a stale handle changes nothing: a new effect of that name starts on, nobody writing it', r.fresh.join() === 'true,default' && r.restored, j);
    },
  },
];
