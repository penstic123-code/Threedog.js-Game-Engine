// Clean start: every example page and every shots.json view opens once and must show no console error (the runner's own check), no soft error and no coded
// engine warning. A wiring failure that the engine only warns about and skips (a material patch that cannot compose, a shape check that switches itself off)
// leaves the page running and the picture wrong; this is the one place that turns it red.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

// Warnings a page raises on purpose, by code. Anything not listed fails the item. Each reason was checked against the page's code.
// sky-no-sun: the page's own picture/lights.js adds its own DirectionalLight (styletest and index use the world picture's), and sky() only supplies the signals
const OWN_SUN = ['/action.html', '/contact-shadows.html', '/day-night-grade.html', '/index.html', '/interior-light.html', '/night-lights.html', '/perf-island.html',
  '/plain-picture.html', '/procanim.html', '/styletest.html', '/webgpu-tsl.html', '/wet-road.html'];
const ALLOW = {
  // interior-light, probes-check: (1) the baked grid is the room's air; Mesh 41 is the outdoor ground plane at y -0.01, lit by the hemisphere and the sun and
  // never meant to be probe-lit. (2) the hemisphere light and the environment stay on by design: the room area scales both down to AMBIENT.inside (0.1) there
  // (picture/index.js: areas.scale(hemi), area.ambient), so the probes' bounce is the room's fill and the residual ambient is a chosen 10 %, not a second full copy
  '/interior-light.html': ['probes-check'],
};

const pages = [...new Set([
  ...readdirSync(root).filter(f => f.endsWith('.html')).map(f => '/' + f),
  ...JSON.parse(readFileSync(root + 'shots.json', 'utf8')).map(s => s.page),
])];

export const specs = pages.map(url => ({
  name: `Clean start: ${url} opens with no soft error and no coded warning`,
  url,
  async run({ check, ev, frames }) {
    await frames(30);   // past the first frames: streaming, first draws and the deferred compiles have run
    const d = await ev(() => { const d = engine.describe(); return { soft: d.softErrors ?? [], warn: (d.warnings?.list ?? []).filter(w => w.code) }; });
    const allowed = [...(ALLOW[url] ?? []), ...(OWN_SUN.includes(url) ? ['sky-no-sun'] : [])];
    const warn = d.warn.filter(w => !allowed.includes(w.code));
    check('no soft error', d.soft.length === 0, d.soft.slice(0, 3).map(e => `${e.where}: ${e.message}`).join(' | '));
    check('no coded engine warning', warn.length === 0, warn.slice(0, 3).map(w => `[${w.code}] ${w.text.slice(0, 200)}`).join(' | '));
  },
}));

specs.push({
  name: 'Signal watch: a write before the sky pass is reported as lost, a write in onRender (drawn as written) is not',
  url: '/plain-picture.html',
  async run({ check, ev, frames }) {
    await ev(() => { engine.onFrame(() => engine.gfx.uniforms.uSkyTop.value.setRGB(1, 0, 0)); engine.onRender(() => engine.gfx.uniforms.uSkyHorizon.value.setRGB(0, 0, 1)); });
    await frames(10);
    const codes = await ev(() => (engine.describe().warnings?.list ?? []).filter(w => w.code === 'signal-overwritten').map(w => w.text));
    check('uSkyTop written in onFrame warns', codes.some(t => t.includes('uSkyTop')), codes.join(' | '));
    check('uSkyHorizon written in onRender does not', !codes.some(t => t.includes('uSkyHorizon')), codes.join(' | '));
  },
});
