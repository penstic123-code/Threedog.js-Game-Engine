// [guard] The engine's own content on the WebGPU route (docs/plans/done/2026-11-03-review-0.4.md section 2.D). Terrain, vegetation, water, sky,
// particles and bloom all on, drawn by a WebGL engine and a renderer: 'webgpu' engine (headless: WebGPURenderer's WebGL2 backend), compared
// per pixel; each patch effect must also move on WebGPU (wind sways, the season tint recolors). Plus fallback: 'webgl' with post, sky (hook, fog, cascades), particles, weather.
// Why a guard: the engine's materials once drew on WebGPU without any of their patches and nothing said so.
export const specs = [
  {
    // 不许绕开: every engine copy of a material goes through cloneMaterial (render/patches.js); a bare clone() + copyPatches dropped the game's own lighting
    name: "[guard] vegetation model copy keeps the game's material: own setupLightingModel, colorNode, own fields; onModel runs on a named model",
    url: '/tests/engine-webgpu/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.vegetationGameMaterial());
      check('vegetation draws its own copies (wind is per species)', r.copied, JSON.stringify(r));
      check("the copy keeps the game's colorNode", r.colorNode, JSON.stringify(r));
      check("the copy lights with the game's own setupLightingModel, not three's toon light", r.lighting, JSON.stringify(r));
      check('a field the class never declares (look) is carried', r.look, JSON.stringify(r));
      check('the engine adds only its effects on top (wind among them)', r.patches.includes('wind'), r.patches);
      check('a copy of a copy carries the game part once (no wrapper nests, patches once)', r.twice, JSON.stringify(r));
      check("a model named in define went through the game's onModel before it was copied", r.named, JSON.stringify(r));
      check('an attribute on only some meshes is dropped with a vegetation-ignored notice in describe().warnings (none for the matching models)', r.notice, JSON.stringify(r));
      const { readFileSync, readdirSync } = await import('node:fs');
      const files = [];
      const walk = d => { for (const f of readdirSync(new URL(`../../${d}`, import.meta.url), { withFileTypes: true })) f.isDirectory() ? walk(`${d}/${f.name}`) : f.name.endsWith('.js') && files.push(`${d}/${f.name}`); };
      walk('modules'); walk('core'); walk('render');
      // any second route counts, not only copyPatches(x, x.clone()): a copyPatches call outside patches.js, or a bare material.clone() (comments stripped)
      const code = f => readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      const bare = files.filter(f => f !== 'render/patches.js' && /\bcopyPatches\b|\bmaterial\.clone\(\)/.test(code(f)));
      check('no engine file copies a material past cloneMaterial (copyPatches outside render/patches.js, material.clone()): cloneMaterial carries what three drops', !bare.length, JSON.stringify(bare));
    },
  },
  {
    name: '[guard] engine content on WebGPURenderer: terrain / vegetation / water / sky / particles / post draw, effects move, textureBeforeStart, programSharing',
    url: '/tests/engine-webgpu/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.engineWebGPU());
      console.log('  engine webgpu numbers:', JSON.stringify(r));
      check('the engine runs WebGPURenderer (webgpu or its webgl2 backend)', ['webgpu', 'webgl2'].includes(r.backend), r.backend);
      check('engine materials with patches are in the scene (terrain, vegetation, water)', r.materials.length >= 3 && r.materials.some(m => m.patches.includes('wind')), JSON.stringify(r.materials));
      check('the swaying material carries its tsl position chain (positionNode for the shadow pass)', r.materials.filter(m => m.patches.includes('wind')).every(m => m.position), JSON.stringify(r.materials));
      check('near-only plants draw with their distance fade (nearFade patch)',
        r.materials.some(m => m.patches.includes('nearFade') && m.position) && !r.errors.length, JSON.stringify(r.materials));
      check('the scene draws (non-blank picture)', r.mean > 15 && !r.errors.length, JSON.stringify(r));
      check('wind sways the trees (> 0.3% of pixels)', r.sway > 0.3, JSON.stringify({ sway: r.sway }));
      check('the season tint recolors terrain and trees (> 5% of pixels)', r.tint > 5, String(r.tint));
      const ts = await ev(() => window.textureShading());
      console.log('  texture shading numbers:', JSON.stringify(ts));
      check("terrain shading: 'texture': the color map patch draws",
        ts.patched && !ts.errors.length && ts.mean > 15, JSON.stringify(ts));
      const tb = await ev(() => window.textureBeforeStart());
      console.log('  texture before start numbers:', JSON.stringify(tb));
      check('assets.texture() before start() loads, and the texture draws', !tb.error && tb.red > 0.9, JSON.stringify(tb));
      const ps = await ev(() => window.programSharing());
      console.log('  program sharing numbers:', JSON.stringify(ps));
      check(`${ps.materials} materials of one setup (lighting + detail) share their patch objects: one node key, at most 2 node builds`,
        ps.nodeKeys === 1 && ps.builds <= 2 && ps.colors === ps.materials, JSON.stringify(ps));
    },
  },
];
