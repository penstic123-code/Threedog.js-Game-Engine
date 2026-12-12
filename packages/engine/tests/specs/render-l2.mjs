// Render layer 2 fixes (docs/plans/done/2026-11-09-render-l2.md, GPT review l2-render). Page: tests/render-l2, one WebGPU engine. like
// shadow-cache: the picture checks once went silent only on the WebGPU route, so the page must land on the real WebGPU backend or fail.
import { readFileSync, readdirSync } from 'node:fs';

const ROOT = new URL('../../', import.meta.url);
const code = f => readFileSync(new URL(f, ROOT), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
const filesIn = d => readdirSync(new URL(d, ROOT), { withFileTypes: true }).flatMap(f => (f.isDirectory() ? filesIn(`${d}/${f.name}`) : f.name.endsWith('.js') ? [`${d}/${f.name}`] : []));

export const specs = [
  {
    name: '[guard] render layer 2 on WebGPU: picture checks speak after a frame',
    url: '/tests/render-l2/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const c = await ev(() => window.checksOnWebGPU());
      check('the page runs on WebGPURenderer, real WebGPU backend', c.webgpu && c.backend === 'webgpu', JSON.stringify(c));
      check("after a drawn frame the picture checks run on WebGPU: the metal ball with no environment is named ('metal-no-env')", c.after.includes('metal-no-env'), JSON.stringify(c));
      // 不许绕开: "has the renderer drawn" is spelled differently per renderer (info.render.frame on WebGL, none on WebGPU); only render/backend.js reads it
      const bare = [...filesIn('core'), ...filesIn('render')].filter(f => f !== 'render/backend.js' && /\binfo\??\.(render\??\.)?frame\b/.test(code(f)));
      check('no core or render file reads renderer.info.(render.)frame itself: drawnAFrame (render/backend.js) is the one reader', !bare.length, JSON.stringify(bare));

      const t = await ev(() => window.levelFollow());
      check('cascades follow a gfx.shadows level change while running: 3 maps on high, 2 on low (the cap), 3 again when the level goes; a removed handle follows nothing',
        t.high === 3 && t.low === 2 && t.sameKept && t.back === 3 && t.afterRemove === null, JSON.stringify(t));
      // 不许绕开: a precision level is followed one way, the point's watch; a define-time onChange would be a second, hidden follower
      const levelLine = code('render/shadows.js').split('\n').find(l => l.includes("define('gfx.shadows'")) ?? '';
      check("the gfx.shadows point has no onChange; the cascades follow it with mod.get('gfx.shadows').watch( and a post effect follows its own point with level?.watch(",
        !!levelLine && !levelLine.includes('onChange') && code('render/PostFX.js').includes('level?.watch(') && code('render/shadows.js').includes("mod.get('gfx.shadows').watch("), levelLine.trim());

      const p = await ev(() => window.chainRebuilds());
      const J = JSON.stringify(p, (k, v) => k === 'pipe' && v && typeof v === 'object' ? 'PIPE' : v);   // empty.pipe is the pipeline object itself when the chain is not freed: not serializable
      check('post.antialias written with the value it has rebuilds no node and keeps the scene pass', p.sameAA.heavy === p.first.heavy && p.sameAA.pass, J);
      check('[guard] toggling a final effect rebuilds only from its place: the heavy hdr effect before it keeps its nodes', p.toggled.heavy === p.first.heavy && p.toggled.cheap === 2, J);
      check('a new scene buffer (MRT) still rebuilds the whole chain, and so does taking it away', p.mrt.heavy === p.toggled.heavy + 1 && p.mrtGone.heavy === p.mrt.heavy + 1, J);
      check('[guard] with no effect on, the WebGPU pipeline and its scene pass targets are freed; turning one on builds them again',
        p.empty.pipe === null && p.empty.freed && p.back.pipe && p.back.heavy === p.mrtGone.heavy + 1, J);
      check('[guard] post.take(false) after the game owned the chain rebuilds every stage (no kept node the game may have edited)', p.handBack.heavy === p.back.heavy + 1, J);

      const ct = await ev(() => window.cascadesThrow());
      check('[guard] cascades whose first build throws leave no level listener: a later level change builds nothing and throws nothing', /build fails/.test(ct.threw) && !ct.after && ct.csm === false, JSON.stringify(ct));
    },
  },
];
