// Bundle size budget: the blank new-game template (templates/game), built for production on each route, must stay under a loose gzip ceiling for its JS.
// Why: every game starts from this build, so an engine import that drags a big dependency into core (or a module that stops tree-shaking) shows here
// first, long before a game notices a slow first load. The ceiling is the size measured when it was set plus ~25%; raise it only for a growth you meant.
// The engine and its picture code import three/webgpu only: the classic WebGLRenderer (three.module.js) must not be in the first load. The second check below counts
// the three.module.js code in the first-load chunks (only re-exports are allowed), so a stray `from 'three'` that brings it back fails here, not in a player's download.
// On failure the detail lists the largest source modules of the build (rendered bytes, before gzip), so what grew is visible without another tool.
import { mkdirSync, rmSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { metadata } from 'threedog/metadata';
import { ROOT, rel, viteOptions } from '../paths.mjs';
import { copyTemplates } from '../lib/scaffold.mjs';

/** gzip KB of all JS in dist/assets, lazy chunks included (navmesh wasm, draco decoder). WebGL: 899 KB measured 2026-11-02, + 25%. WebGPU: 1164 KB measured 2026-11-04, + 25% */
const CEILING_KB = { webgpu: 1159 };   // the classic WebGL route (ceiling 1125) was removed with WebGLRenderer; WebGPU games fall back to WebGL2 inside the same bundle
/** gzip KB of the first load (the entry chunk and what it imports statically: what every player downloads before the first frame). Measured 2026-11-05: WebGL 475, WebGPU 689, + ~10%.
 *  2026-11-16 the starter picture wires ao() and bloom() (GTAOPass, UnrealBloomPass on WebGL): WebGL 522 -> 537 on purpose, so its ceiling moves by that growth
 *  2026-11-19 the 11-18 engine rounds (post.add key check, saves.list() summaries, audio.addNode and per-bus relink, shot points) add ~1 KB gzip to engine/core, all of it used by every game: WebGPU first load 760 -> 761 measured, ceiling 765 (not lazy-loadable: they are core API)
 *  2026-11-28 3.0's features in every bundle (Animator's ik / rootMotion / maskLayer, engine.gfx.probes.addReflection, the starter's sunbeams; errorCodes was only split): first load
 *  WebGL 567, WebGPU 789 measured on purpose; whether each feature stays is decided by the 3.0 audit
 *  2026-12-03 3.1.0: engine.page fullscreen (page.js, the settings switch and its stored row), createEngine({ alpha }), hud ttl / fade are core API every game loads:
 *  WebGL first load 571 measured on purpose, ceiling 573 (WebGPU stays under its own)
 *  2026-12-05 F10 one backend: the engine imports three/webgpu only, so the classic WebGLRenderer (three.module.js) leaves the first load. The test now builds in production mode
 *  (the runner's THREEDOG_TEST made the vite preset inject a THREE namespace that kept all of three.module.js: 754 before and 749 after on that basis).
 *  Measured: total 927 KB, first load 604 KB; ceilings = measured + 25% (total) and + 5% (first load)
 *  2026-12-12 first load 646.5 -> 658 KB over ~470 commits, all of it code every game runs (first-load module lists compared on the same node_modules; sizes below are each group's source gzipped alone, so they add up to more than the bundle grew): engine.gfx.gi
 *  grew the most (~8.6 KB gzip: the cover layer's open-air openness and probe classification, light signatures; gi.js was split into giBake / giLayout /
 *  giBricks / giInfo / giFrame, all imported by the Gi every engine builds), shadows ~1.3 (fitted cascade bounds, slope bias, the Vogel blur filter), saves
 *  ~1.2 (slots, the writer), probes ~0.9, inspect ~0.8, the rest of the engine ~5; RoomEnvironment left with the old default ambient.
 *  The one dev-only newcomer, core/inspect/staticWatch.js (~0.6 KB), runs per frame under the runtime DEV switch (services.js says why it is not
 *  import.meta.env), and lazy-loading it would not bring the load near 650; so the ceiling moved to the next round number: 660
 *  Now: first load ~658 KB, ceiling 660. It holds the engine core and the render wheels (GI, shadows, probes, post) with describe / describeText, the budget and the scenario
 *  state; it does not hold the lazy chunks: the inspect readers (scene, seen, materials, perf, gi, hdr) and engine.dev.catalog with the picture menu (core/inspect/inspectTools.js), and the lightmap mount
 *  2026-12-22 4.0.0: 3.3 L2 core/render primitives (renderProfile, audio.addDsp, Animator springBone/morphTarget/multi-bone IK/maskLayer, stylized TSL helpers, probe visibility/shadow filter updates) grew first load from 658 -> 671 KB gzip while 4.0.0 stripped all 6 L3 contracts from the root entry (0 L3 modules in first load); ceiling moved 660 -> 675. */
const FIRST_KB = { webgpu: 675 };
/** rendered bytes of three/build/three.module.js allowed in the first load: the re-exports three/webgpu keeps, no renderer code */
const THREE_MODULE_MAX_BYTES = 1024;

export const name = 'bundle size: the blank game template builds on each route and its JS stays under that route\'s gzip ceiling';

export async function run({ check }) {
  for (const route of /** @type {const} */ (['webgpu'])) await measure(check, route);
}

/** @param {any} check @param {'webgpu'} route */
async function measure(check, route) {
  // inside the repo's .threedog so `threedog` and `@threedog/tools/vite` resolve through the root node_modules, as in a real game workspace
  const dir = join(ROOT, '.threedog', 'bundle-size');
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  try {
    copyTemplates(dir, { name: 'sizecheck' });
    const { build } = await import('vite');
    // a production build: the test runner sets THREEDOG_TEST, which makes the vite preset inject the probe's `import * as THREE from 'three'` (a namespace on the page keeps all of three.module.js)
    const testMode = process.env.THREEDOG_TEST;
    delete process.env.THREEDOG_TEST;
    let res;
    try { res = await build(await viteOptions(dir, { logLevel: 'error' })); } finally { if (testMode != null) process.env.THREEDOG_TEST = testMode; }
    const outputs = [res].flat().flatMap(r => r.output ?? []);
    const assets = join(dir, 'dist', 'assets'), js = readdirSync(assets).filter(f => f.endsWith('.js'));
    const sizes = js.map(f => ({ f, kb: gzipSync(readFileSync(join(assets, f))).length / 1024 })).sort((a, b) => b.kb - a.kb);
    const total = Math.round(sizes.reduce((s, x) => s + x.kb, 0));
    // first load = the entry chunk plus what it imports statically (lazy chunks load only when a game uses navmesh, draco ...)
    const chunks = new Map(outputs.filter(o => o.type === 'chunk').map(o => [o.fileName, o])), first = new Set();
    const walk = f => { if (first.has(f) || !chunks.has(f)) return; first.add(f); chunks.get(f).imports.forEach(walk); };
    for (const o of chunks.values()) if (o.isEntry) walk(o.fileName);
    const firstKb = Math.round(sizes.filter(x => first.has('assets/' + x.f)).reduce((s, x) => s + x.kb, 0));
    // the source modules with the most rendered code, grouped to a package or engine folder (three/examples/jsm, threedog/core, ...)
    const by = new Map();
    for (const o of outputs) for (const [id, m] of Object.entries(o.modules ?? {})) {
      const p = id.replace(/\\/g, '/'), k = p.match(/node_modules\/((?:@[^/]+\/)?[^/]+(?:\/[^/]+)?)/)?.[1] ?? p.match(/packages\/(.+?\/[^/]+)\//)?.[1] ?? p.split('/').slice(-2).join('/');
      by.set(k, (by.get(k) ?? 0) + m.renderedLength);
    }
    const top = [...by].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, b]) => `${k} ${Math.round(b / 1024)} KB`).join(', ');
    check(`${route} template JS: ${total} KB gzip in ${js.length} file(s), first load ${firstKb} KB (ceilings ${CEILING_KB[route]} KB total, ${FIRST_KB[route]} KB first load)`, total <= CEILING_KB[route] && firstKb <= FIRST_KB[route],
      `largest chunks: ${sizes.slice(0, 4).map(x => `${x.f} ${Math.round(x.kb)} KB`).join(', ')}; largest sources (rendered, before gzip): ${top}. ` +
      `Look at what an import added (git diff of index.js / core imports); raise CEILING_KB / FIRST_KB in ${rel(join(import.meta.dirname, 'bundle-size.mjs'))} only for a growth you meant`);
    const isThreeModule = id => id.replaceAll('\\', '/').endsWith('three/build/three.module.js');
    const threeModule = [...first].reduce((n, f) => n + Object.entries(chunks.get(f).modules ?? {}).filter(([id]) => isThreeModule(id)).reduce((m, [, x]) => m + x.renderedLength, 0), 0);
    check(`${route} first load carries no classic WebGLRenderer: three.module.js code ${threeModule} B (limit ${THREE_MODULE_MAX_BYTES} B)`, threeModule <= THREE_MODULE_MAX_BYTES,
      "something imports 'three' (not 'three/webgpu') in the first load and the bundler cannot drop it: look for `from 'three'` in the engine, @threedog/post-effects, the template picture, or a dynamic THREE[name]");
    // the hints a system declares are for the tools: they stay in the source and never reach a player
    const leaked = Object.values(metadata.hints).filter(h => js.some(f => readFileSync(join(assets, f), 'utf8').includes(h.seen))).map(h => h.kind);
    check(`${route} template JS carries no hint text`, !leaked.length, leaked.join(', '));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
