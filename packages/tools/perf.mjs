// Performance comparison: npm run perf (run this before writing results into docs/testing/perf.md)
// Build (including test pages) → open the packages/engine/tests/perf/ pages in a headless browser and measure:
//   1. plain three.js vs the Web engine (no modules) on the same scene: 2000 cubes + 1 directional light with shadows, CPU milliseconds per frame and draw calls
//   2. per-module time per frame with openWorld fully on
//   3. shadow updateEvery 1 vs 3, cascades at the level's count vs count 1: shadow update count, shadow draw calls, milliseconds per frame
//   4. first frame (engine.dev.startup.firstFrameMs and its phases) for the examples, a WebGPU page and the blank game template
//   5. automatic batching (engine.gfx.batching): 3000 repeated props over 4 models, batching off vs on
//   6. streaming into a new area: ms per stage of applying background results (transit, build, collider, upload, stream)
//   7. the two real pages (world example, city test page) on WebGL and WebGPU: frame time, draw calls, programs, memory
// A game: threedog perf -w my-game [--seconds N]: its page in play, standing still: 2 s warm-up, 3 runs of N s (default 4), avg FPS, 1% low, spike frames, JS heap start -> end, run spread, then the numbers of section 7 (frame ms, JS ms, draw calls, memory);
//   the sections above measure the engine's own test pages, so --only, --shading and --renderer do not apply to a game.
// Run one section only: npm run perf -- --only=props (sections: baseline, world, startup, props, stream, pages)
// Terrain shading for the stream section: npm run perf -- --only=stream --shading=texture
// Renderer: the hardware GPU when headless can reach it, else SwiftShader (--gpu / --software force one); the first line says which. Under SwiftShader
// GPU work counts as CPU time, so only look at relative differences. Pages section route: --renderer=webgl|webgpu|both (default both).
// Resolution: --size WxH (default 1280x720, as in shot / capture), e.g. npm run perf -- --size 1920x1080. A game: threedog perf -w my-game --size 1920x1080.
// Impostor cards (docs/plans/done/2026-11-09-impostors.md): --impostor adds a row of the world example with its trees as baked cards (?impostor), WebGPU route only.
// Frame count: npm run perf -- 120.
// Two more kinds of measurement, each its own script that bin/threedog.mjs starts for `perf --frame` / `perf --stress` with the rest of the arguments (the options are in the header of that script):
//   threedog perf --frame [page] [--top N] [--time HH:MM] [--pos x,z] [--out dir]   one frame: draw calls, shadow draws, render passes, the largest draws by name (capture.mjs)
//   threedog perf --stress [-w game] [--only a,b] [--frames 30] [--json]             load ramps, one axis at a time, until the frame crosses 33 ms (stress.mjs)
process.env.THREEDOG_TEST = '1';
import { mkdirSync, mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { withBrowser, buildAndPreview, newGamePage, withTimeout } from './browser.mjs';
import { waitEngine } from './wait-engine.mjs';
import { ENGINE, GAMES, MODE, ROOT, cli, rel } from './paths.mjs';
import { intOption } from './lib/cli-args.mjs';
import { viewSize } from './lib/shot-name.mjs';
import { copyTemplates } from './lib/scaffold.mjs';

// Without -w (and outside a game folder) it measures the engine package (test pages in tests/perf/ and the two examples)
// --only one section (`--only world` and `--only=world` both work; perf and stress used to read opposite spellings); a frame count as `--frames 120`
// or a bare number. A wrong section or shading fails before the build instead of measuring nothing and exiting 0
const SECTIONS = ['baseline', 'world', 'startup', 'props', 'stream', 'pages'], ROUTES = ['webgl', 'webgpu', 'both'], SHADINGS = ['smooth', 'flat', 'texture'];
const { dir, named, opt, rest } = cli(process.argv.slice(2), { nativeTopic: 'profiler.status', workspace: 'scope', positional: true, flags: ['gpu', 'software', 'impostor'], values: ['only', 'shading', 'frames', 'renderer', 'size', 'seconds'] });
const GAME = MODE === 'game' ? dir ?? ROOT : named && dir !== ENGINE ? dir : null;   // a game in its own repo has no engine pages to fall back on
const fail = m => { console.error('✗ ' + m); process.exit(1); };
if (opt.seconds && !(+opt.seconds > 0)) fail('perf --seconds: a positive number');
if (GAME && (opt.frames || rest.length)) fail('perf -w <game> measures for a duration, not a frame count: use --seconds N');
if (GAME && (opt.only || opt.shading || opt.renderer)) fail('perf -w <game> measures the game\'s own page: --only, --shading and --renderer choose among the engine\'s test pages');
const ONLY = opt.only === 'native' ? 'baseline' : opt.only;
if (opt.only === 'native') console.warn('perf --only=native is the legacy browser benchmark. Use --only=baseline for plain three.js vs the Web engine. This command does not run 3Dog Native.');
if (ONLY && !SECTIONS.includes(ONLY)) fail(`perf --only: unknown section "${ONLY}". Sections: ${SECTIONS.join(', ')}`);
if (opt.shading && !SHADINGS.includes(opt.shading)) fail(`perf --shading: "${opt.shading}" is not one of ${SHADINGS.join(', ')}`);
if (opt.renderer && !ROUTES.includes(opt.renderer)) fail(`perf --renderer: "${opt.renderer}" is not one of ${ROUTES.join(', ')}`);
if (rest.length > 1 || (rest[0] && opt.frames)) fail(`perf takes one frame count, got ${[...rest, opt.frames].filter(Boolean).join(' ')}`);
const want = k => !GAME && (!ONLY || ONLY === k);
const SHADING = opt.shading;   // world / stream pages: terrain shading 'smooth' | 'flat' | 'texture' (default: the page's)
let W, H; try { [W, H] = viewSize(opt.size ?? '1280x720'); } catch (e) { fail(e.message); }   // --size WxH as in shot / capture; perf kept its own 1280x720 default
let FRAMES = 60;
try { FRAMES = intOption({ frames: opt.frames ?? rest[0] }, 'frames') ?? FRAMES; } catch (e) { fail(e.message); }
let failed = 0, startFail = null;
// withBrowser closes the server and any browser a failed section left open
await withBrowser(async ({ base, launch }) => {
  // A fresh browser for every page (leftover work in the software-rendering GPU process from the previous page would slow the next one)
  let said = false;
  async function open(url, host = base, webgl = false) {
    const browser = await launch();
    if (!said) { said = true; console.log(`Renderer: ${browser.render.kind}${browser.render.renderer ? ` (${browser.render.renderer})` : ''}`); }
    const page = await newGamePage(browser, { webgl, viewport: { width: W, height: H } });
    page.close = () => browser.close();
    page.on('pageerror', e => console.log('  page error', String(e)));
    try {
      await page.goto(host + url, { waitUntil: 'domcontentloaded', timeout: 120000 });
      await waitEngine(page, { field: 'ready', timeout: 120000 });   // the shared wait: a page that threw fails at once with the engine's fix
    } catch (e) { failed++; await browser.close(); throw e; }   // the callers go on with the next page: this browser must not stay behind
    return page;
  }
  // Run each item 3 times and take the median (the first run often includes one-time costs such as shader compilation)
  async function median(page, fn, arg) {
    const rs = [];
    for (let i = 0; i < 3; i++) rs.push(await page.evaluate(fn, arg));
    rs.sort((a, b) => a.cpuMs - b.cpuMs);
    return rs[1];
  }
  const row = (...c) => console.log('| ' + c.join(' | ') + ' |');

  if (want('baseline')) {
  console.log(`\n## 1. Browser comparison: plain three.js vs the Web engine (${FRAMES} frames, 2000 cubes + directional light shadow)\n`);
  row('', 'CPU ms/frame', 'render ms/frame', 'draw calls', 'triangles', 'shadow draw calls');
  row('---', '---', '---', '---', '---', '---');
  for (const mode of ['baseline', 'engine', 'baseline', 'engine']) {   // two alternating rounds, to see whether order matters
    const page = await open(`/tests/perf/index.html?mode=${mode}`);
    const r = await median(page, n => window.bench.run(n), FRAMES);
    row(mode === 'baseline' ? 'plain three.js (WebGL)' : 'Web engine (no modules)', r.cpuMs, r.renderMs, r.drawCalls, r.triangles, r.shadowCalls);
    await page.close();
  }

  }
  if (want('world')) {
  console.log(`\n## 2. openWorld fully on, per-module time per frame (${FRAMES} frames, player moving forward at 6 m/s)\n`);
  const world = await open('/tests/perf/index.html?mode=world');
  const w = await median(world, n => window.bench.run(n, { move: 6 }), FRAMES);
  console.log(`whole frame ${w.cpuMs} ms, of which render ${w.renderMs} ms; draw calls ${w.drawCalls}, triangles ${w.triangles}\n`);
  row('module', 'ms/frame');
  row('---', '---');
  for (const [k, v] of Object.entries(w.modules).sort((a, b) => b[1] - a[1])) row(k, v);

  console.log(`\n## 3. shadow parameter comparison (openWorld, ${FRAMES} frames, player moving forward at 6 m/s)\n`);
  row('updateEvery', 'maps', 'shadow updates', 'shadow draw calls per update', 'CPU ms/frame', 'render ms/frame');
  row('---', '---', '---', '---', '---', '---');
  for (const [updateEvery, maps] of [[1, 'level'], [3, 'level'], [1, 1], [3, 1]]) {   // the engine sun's cascades at the level's count, or one map that follows the camera
    const r = await median(world, async ([n, o]) => {
      const { lights, shadows } = window.engine.gfx;
      const budget = shadows.add({ kind: 'budget', light: lights.sun, every: o.updateEvery });
      const cascades = shadows.add({ kind: 'cascades', light: lights.sun, ...(o.maps === 1 ? { count: 1 } : {}) });
      const result = await window.bench.run(n, { move: 6 });
      budget.remove(); cascades.remove();
      return result;
    }, [FRAMES, { updateEvery, maps }]);
    row(updateEvery, maps, `${r.shadowRenders}/${FRAMES}`, r.shadowCalls, r.cpuMs, r.renderMs);
  }
  await world.close();

  }
  if (want('startup')) {
  console.log('\n## 4. first frame: page open to the first frame drawn after the loading screen (engine.dev.startup.firstFrameMs), cold browser, median of 3\n');
  console.log('phases add up to it: script (page open until createEngine) / construct / setup (game code until start()) / init (saves, renderer, module init) /');
  console.log('preload / world (nearby builds) / compile (shaders + hidden warm-up frame) / draw (ready until the first frame was submitted)\n');
  const PHASES = ['script', 'construct', 'setup', 'init', 'preload', 'world', 'compile', 'draw'];
  row('page', 'first frame ms', ...PHASES, 'programs', 'slowest module');
  row('---', '---', ...PHASES.map(() => '---'), '---', '---');
  async function firstFrame(name, url, host = base, webgl = false) {
    const runs = [];
    for (let i = 0; i < 3; i++) {
      let page;
      try { page = await open(url, host, webgl); } catch (e) { row(name, 'failed: ' + String(e.message ?? e).split('\n')[0].slice(0, 120)); return; }
      runs.push(await page.evaluate(async () => {
        const engine = window.engine;
        for (const t0 = performance.now(); engine.dev.startup?.firstFrameMs == null;) {
          if (performance.now() - t0 > 30000) throw new Error('no first frame 30 s after ready');
          await new Promise(r => setTimeout(r, 20));
        }
        const s = engine.dev.startup, p = engine.dev.inspect.perf();
        return { ...s, programs: p.programs ?? engine.renderer._pipelines?.programs?.fragment?.size ?? null, backend: engine.describe().renderer?.backend };
      }).catch(e => ({ error: String(e.message ?? e).split('\n')[0] })));
      await page.close();
    }
    const ok = runs.filter(r => !r.error).sort((a, b) => a.firstFrameMs - b.firstFrameMs);
    if (!ok.length) { failed++; row(name, 'failed: ' + runs[0].error); return; }
    const s = ok[ok.length >> 1];
    const slow = Object.entries(s.modules).map(([k, v]) => [k, (v.init ?? 0) + (v.ready ?? 0)]).sort((a, b) => b[1] - a[1])[0];
    row(`${name} (${s.backend})`, `${s.firstFrameMs} (${ok.map(r => r.firstFrameMs).join(' / ')})`, ...PHASES.map(k => s.phases[k]), s.programs, slow ? `${slow[0]} ${slow[1]}` : '—');
  }
  for (const [name, url, webgl] of [['open world WebGL2', '/', true], ['open world WebGPU', '/?renderer=webgpu'], ['town', '/tests/city/index.html'], ['perf island', '/perf-island.html'], ['WebGPU TSL', '/webgpu-tsl.html']])
    await firstFrame(name, url, base, webgl);
  // The blank game template: scaffolded into a throwaway games/ folder (so it resolves this repo's packages like a real game), built, removed.
  // games/ itself is removed too when this run made it and it is empty again (the repo has no games/; an empty one used to be left behind)
  const madeGames = mkdirSync(GAMES, { recursive: true });
  const blank = mkdtempSync(join(GAMES, 'perf-blank-'));
  try {
    copyTemplates(blank, { name: 'perf-blank-template' });
    const srv = await buildAndPreview(blank);
    try { await firstFrame('blank template', '/', srv.base); } finally { await srv.close(); }
  } finally {
    rmSync(blank, { recursive: true, force: true });
    if (madeGames) {
      try { rmdirSync(GAMES); } catch (err) { if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(err.code)) throw err; }
    }
  }

  }
  if (want('props')) {
    console.log(`\n## 5. automatic batching (${FRAMES} frames, 3000 repeated props over 4 models placed through world.define(kind, { present }), directional shadow)\n`);
    row('', 'CPU ms/frame', 'render ms/frame', 'draw calls (incl. shadow)', 'shadow draw calls', 'batches', 'instances');
    row('---', '---', '---', '---', '---', '---', '---');
    for (const batch of ['0', '1', '0', '1']) {
      const page = await open(`/tests/perf/index.html?mode=props&n=3000&batch=${batch}`);
      const r = await median(page, n => window.bench.run(n), FRAMES);
      const st = await page.evaluate(() => window.engine.gfx.batching.stats);
      row(batch === '0' ? 'batching off' : 'batching on', r.cpuMs, r.renderMs, r.drawCalls, r.shadowCalls, st.batches, st.instances);
      await page.close();
    }
  }
  if (want('stream')) {
    console.log('\n## 6. streaming into a new area: cost of applying background results, per stage (openWorld, player moved 700 m, 12 s of the real-time loop)\n');
    console.log('transit = worker round trip minus worker compute (async wait, approximate); build = three.js objects; collider = physics colliders;');
    console.log('upload = extra render time of frames that first draw new objects (GPU upload + shader compile, approximate); stream = sync part of stream build()\n');
    row('stage', 'results', 'total ms', 'worst one ms', 'KB');
    row('---', '---', '---', '---', '---');
    const page = await open('/tests/perf/index.html?mode=world' + (SHADING ? '&shading=' + SHADING : ''));
    const r = await page.evaluate(d => window.bench.streamIn(d), 700);
    for (const [k, v] of Object.entries(r.cost)) row(k, v.n, v.totalMs, v.maxMs, Math.round(v.bytes / 1024));
    console.log(`\n${r.frames} frames in ${r.seconds} s, ${r.chunks} chunks loaded; frame CPU avg ${r.cpuAvg} ms, worst ${r.cpuMax} ms ` +
      `(worst frame by phase: ${Object.entries(r.worstPhases).map(([k, v]) => k + ' ' + v).join(', ')})`);
    await page.close();
  }

  /** In the page: n frames of the running loop, the numbers of section 7 and of a game */
  async function sampleFrames(arg) {
    const engine = window.engine;
    const n = typeof arg === 'number' ? arg : Infinity, ms = arg?.ms ?? 0;   // a frame count, or { ms }: a fixed duration (a game: frame counts of 1 s made 130-185 fps swing)
    await new Promise(res => setTimeout(res, arg?.warmMs ?? 500));   // let start-up streaming settle a little before sampling
    const heap0 = performance.memory?.usedJSHeapSize;
    const timing = engine.dev.profile() !== null; engine.dev.profile(true);   // module medians and p95 over the sampled frames only (a built page times nothing by default)
    try {
      const gaps = [];
      await new Promise((resolve, reject) => {
        const start = performance.now();
        let last, timer, frame;
        const stalled = () => { cancelAnimationFrame(frame); reject(new Error('no animation frame for 30 s')); };
        const tick = () => {
          clearTimeout(timer);
          const now = performance.now();
          if (last !== undefined) gaps.push(now - last);
          last = now;
          if (gaps.length && (gaps.length + 1 >= n || (ms && now - start >= ms))) return resolve();
          schedule();
        };
        function schedule() {
          timer = setTimeout(stalled, 30000);
          frame = requestAnimationFrame(tick);
        }
        schedule();
      });
      const g = gaps.sort((x, y) => x - y), md = g[g.length >> 1], r1 = v => Math.round(v * 10) / 10;
      if (!(g.at(-1) > 0)) throw new Error('no measurable frame interval');
      const fps = { avg: 1000 * g.length / g.reduce((a, b) => a + b, 0), low1: 1000 / g[Math.floor(g.length * 0.99)],   // 1% low: the fps of the slowest 1% of frames
        spikes: g.filter(x => x > Math.max(2 * md, 25)).length, frames: g.length, heap0: heap0 && r1(heap0 / 1048576) };
      const p = engine.dev.inspect.perf(), rd = engine.renderer;
      // the five modules with the worst p95: a spike (p95 far over the median) hitches play even when the median looks cheap
      const modules = Object.entries(engine.dev.profile()).sort((a, b) => b[1].p95 - a[1].p95).slice(0, 5).map(([k, m]) => `${k} ${m.ms}/${m.p95}`).join(', ');
      // WebGPU keeps no program list in renderer.info: count the distinct fragment programs three's pipeline cache holds instead
      const programs = p.programs ?? rd._pipelines?.programs?.fragment?.size ?? null;
      return { fps, cpuMs: p.cpuMs, frameMs: r1(md), backend: engine.describe().renderer?.backend ?? '?', reason: engine.describe().renderer?.reason, drawCalls: p.drawCalls, triangles: p.triangles,
        programs, geometries: p.memory.geometries, textures: p.memory.textures, textureMB: p.textureMB, heapMB: performance.memory ? r1(performance.memory.usedJSHeapSize / 1048576) : null, modules };
    } finally {
      if (!timing) engine.dev.profile(false);
    }
  }

  if (GAME) {
    // the real loop, past the title: a built page reads no ?play, so the same call the title's Start ends in. Headless mode would stop the loop being measured
    let page;
    try { page = await open('/'); await page.evaluate(() => window.engine.dev.state.apply({ play: 1 })); }
    catch (e) { startFail = `the game's page did not start: ${String(e.message ?? e).split('\n')[0]}`; return; }   // fail() after withBrowser has closed everything
    // fixed warm-up (2 s) then 3 runs of a fixed duration: the median run is the result, the spread says how far to trust a difference
    const SECS = opt.seconds ? +opt.seconds : 4, rs = [];
    for (let i = 0; i < 3; i++) rs.push(await page.evaluate(sampleFrames, { ms: SECS * 1000, warmMs: i ? 200 : 2000 }));
    await page.close();
    rs.sort((a, b) => a.fps.avg - b.fps.avg);
    const r = rs[1], f = r.fps, lo = rs[0].fps.avg, hi = rs[2].fps.avg, spread = Math.round(100 * (hi - lo) / f.avg);
    console.log(`\n## ${rel(GAME)}, in play, standing still (${SECS} s x 3 runs after a 2 s warm-up, median run)\n`);
    const rate = v => v < 1 ? +v.toPrecision(2) : Math.round(v);
    console.log(`FPS ${rate(f.avg)} avg, 1% low ${rate(f.low1)}, ${f.spikes} spike frames (>2x median and >25 ms) in ${f.frames} frames; JS heap ${f.heap0 ?? '?'} -> ${r.heapMB ?? '?'} MB`);
    const range = rate(lo) + '-' + rate(hi);
    console.log(spread > 10 ? `Runs differ by ${spread}% (${range} fps): noisy machine, trust only a change bigger than that.` : `Runs agree within ${spread}% (${range} fps): a change bigger than that is real.`);
    console.log('frame = requestAnimationFrame interval (capped by vsync on a GPU); JS = main-thread ms of update + render submit\n');
    row('backend', 'frame ms', 'JS ms', 'draw calls', 'triangles', 'programs', 'geometries', 'textures', 'texture MB', 'JS heap MB');
    row('---', '---', '---', '---', '---', '---', '---', '---', '---', '---');
    row(r.backend, r.frameMs, r.cpuMs, r.drawCalls, r.triangles, r.programs, r.geometries, r.textures, r.textureMB, r.heapMB);
    console.log(`\nmodules, ms median/p95 (worst p95 first): ${r.modules || 'none timed'}`);
  }

  if (want('pages')) {
    // Why measure the real pages and not only tests/perf: the WebGPU route's cost shows on full games (sky, post chain, terrain, many materials),
    // and these two pages are the ones the WebGL vs WebGPU advice in recipe 22 is about. ?renderer=webgpu switches the page itself (its main.js).
    console.log(`\n## 7. real pages, WebGL vs WebGPU (${FRAMES * 2} frames standing still after ready, median of 3 runs)\n`);
    console.log('frame = requestAnimationFrame interval (capped by vsync on a GPU); JS = main-thread ms of update + render submit\n');
    row('page', 'route', 'backend', 'frame ms', 'JS ms', 'draw calls', 'triangles', 'programs', 'geometries', 'textures', 'texture MB', 'JS heap MB');
    row('---', '---', '---', '---', '---', '---', '---', '---', '---', '---', '---', '---');
    const routes = !opt.renderer || opt.renderer === 'both' ? ['webgl', 'webgpu'] : [opt.renderer], spikes = [];
    const pages = [['world example', '/'], ...(opt.impostor ? [['world, impostor cards', '/', 'impostor']] : []), ['city test page', '/tests/city/index.html']];
    for (const [name, url, extra] of pages) {
      for (const route of routes) {
        if (extra && route !== 'webgpu') continue;   // cards are WebGPU only: the WebGL row would measure the same meshes
        let page;
        const query = [route === 'webgpu' && 'renderer=webgpu', extra].filter(Boolean).join('&');
        try { page = await open(url + (query ? '?' + query : ''), base, route === 'webgl'); } catch (e) { row(name, route, 'failed: ' + String(e.message ?? e).split('\n')[0].slice(0, 120)); continue; }
        // Standing still means the camera too: the world example flies an intro camera for 5 s after ready (the built page reads no ?cutscene=skip),
        // and draw calls follow the view, so a route whose samples fell inside the flight showed ~60 more than one whose samples came after it
        const still = await withTimeout(page.evaluate(async () => {
          const m = window.engine.camera.matrixWorld, last = m.clone(), t0 = performance.now();
          for (let same = 0; same < 30 && performance.now() - t0 < 20000;) {
            await new Promise(r => requestAnimationFrame(r));
            same = m.equals(last) ? same + 1 : 0; last.copy(m);
          }
          return performance.now() - t0 < 20000;
        }), 30000, 'camera settle');
        if (!still) console.log(`  (${name} ${route}: the camera was still moving after 20 s; measured anyway)`);
        const r = await median(page, sampleFrames, FRAMES * 2);
        if (route === 'webgl' && r.backend !== 'webgl2') throw new Error(`${name}: requested WebGL2, got ${r.backend}`);
        if (route === 'webgpu' && r.backend !== 'webgpu') console.log(`  (${name}: no WebGPU adapter, ran on the WebGL2 backend: ${String(r.reason).split('\n')[0]})`);
        row(name, route, r.backend, r.frameMs, r.cpuMs, r.drawCalls, r.triangles, r.programs, r.geometries, r.textures, r.textureMB, r.heapMB);
        spikes.push(`${name} ${route}: ${r.modules || 'none timed'}`);
        await page.close();
      }
    }
    console.log('\nmodules, ms median/p95 (worst p95 first):\n' + spikes.map(l => '  ' + l).join('\n'));
  }

}, { exitOnFail: true, prefer: 'gpu', server: () => buildAndPreview(GAME ?? ENGINE) });
if (startFail) fail(startFail);
process.exit(failed ? 1 : 0);
