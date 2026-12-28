#!/usr/bin/env node
// Headless render of a shared scene on D3D12 (NVRHI), written as PNG.
// Usage: node bin/shot.mjs <scene> <out.png> [--bench (managed, >=60 frames)] [--style realistic|paint|toon] [--warp] [--no-loading-ui (headless examples)] [--rt] [--no-rt-shadow] [--sun-move] [--skip-warp] [--upscale off|fsr3|dlss|dlss-rr] [--quality auto|low|medium|high|ultra (managed scenes: bedroom) | quality|balanced|performance (upscale scene)] [--frames N] [--skip-unsupported] [--rt-quality (explicit opt-in to heavy per-pixel RT)] [--no-rt-quality (raster)] [--physical-sky (static managed scene)] [--auto-gi (managed raster interior, waits for baked probes)] [--lights N (manylights)] [--moving M (manylights: M lights move every frame)] [--restir auto|on|off|reference] [--regir auto|on|off] [--restir-spatial biased|unbiased] [--frame-stats] [--grain (managed scenes: frame-to-frame mean squared difference)] [--size WxH (output size instead of the scene's, e.g. 3840x2160)] [--query "a=1&b=2" (a browser example: shot.mjs <example dir or main.js> <out.png> runs it through bin/run.mjs with this address query)] [--reference <spp> (path-traced reference image instead of the realtime pipeline; also writes <out>.pfm, linear float)]
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { writePng } from '../src/png.js';
import { lookNumbers, assertNotBlank } from '../../tools/picture/look.mjs';
const { updateRaytracingScene } = await import('../src/raytracing.js');

const EXAMPLE_FRAMES = 40;   // an example's loading screen fades and its streamed content settles in the first frames
const argv = process.argv.slice(2);
const flagValue = flag => {
  const idx = argv.indexOf(flag);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] : null;
};
const valueFlags = new Set(['--style', '--size', '--upscale', '--quality', '--frames', '--lights', '--restir', '--restir-spatial', '--regir', '--moving', '--reference', '--exposure', '--query']);
const positional = [];
for (let i = 0; i < argv.length; i++) {
  if (valueFlags.has(argv[i])) { i++; continue; }
  if (!argv[i].startsWith('--')) positional.push(argv[i]);
}
const [name, out] = positional;

// A browser example (its main.js or folder) instead of a scene name: bin/run.mjs runs it on the native host and writes the same picture (--query is the page's address query,
// --size WxH, --quality, --no-rt-quality as for a scene; --frames defaults to the example's settling run). The example's own camera and time come from its query, as in the browser.
// --physical-sky replaces the fixed sky and sunlight on a static scene only.
const style = flagValue('--style'), bench = argv.includes('--bench');
if ((style && existsSync(resolve(name))) || ((style || bench) && argv.includes('--reference'))) throw Error('Style and benchmark need a realtime managed scene');
if (style && !['realistic','paint','toon'].includes(style)) throw Error('Use --style realistic|paint|toon');
const physicalSky = argv.includes('--physical-sky');
const autoGI = argv.includes('--auto-gi');
const warp = argv.includes('--warp');
const rtQuality = argv.includes('--rt-quality');
const noRtQuality = argv.includes('--no-rt-quality');   // turns off Quality ray tracing (--rt is separate: legacy ray scene)
if (rtQuality && noRtQuality) throw Error('shot: cannot combine --rt-quality and --no-rt-quality');
if (autoGI && (rtQuality || !noRtQuality || existsSync(resolve(name)) || argv.includes('--reference')))
  throw Error('--auto-gi requires a managed raster scene with --no-rt-quality');
if (physicalSky && (argv.includes('--sun-move') || existsSync(resolve(name))))
  throw Error('--physical-sky requires a still scene. For live skies use the sky() module.');
if (existsSync(resolve(name))) {
  const [w, h] = flagValue('--size')?.split('x') ?? [];
  process.argv = [...process.argv.slice(0, 2), name, '--headless', '--shot', out, '--frames', String(parseInt(flagValue('--frames') || '0', 10) || EXAMPLE_FRAMES),
    ...(w ? ['--width', w, '--height', h] : []), ...(flagValue('--quality') ? ['--quality', flagValue('--quality')] : []), ...(noRtQuality ? ['--no-rt'] : rtQuality ? ['--rt-quality'] : []), ...(warp ? ['--warp'] : []),
    ...(flagValue('--query') != null ? ['--query', flagValue('--query')] : []), ...(bench ? ['--bench'] : []), ...(argv.includes('--no-upscale') ? ['--no-upscale'] : []), ...(argv.includes('--no-loading-ui') ? ['--no-loading-ui'] : []), ...(argv.includes('--allow-blank') ? ['--allow-blank'] : [])];
  await import('./run.mjs');
}
const qualityArg = flagValue('--quality');
const rt = argv.includes('--rt');
const noRtShadow = argv.includes('--no-rt-shadow');
const sunMove = argv.includes('--sun-move');
const skipWarp = argv.includes('--skip-warp');
const skipUnsupported = argv.includes('--skip-unsupported');
let upscaleMode = flagValue('--upscale');
const upscaleQuality = qualityArg || 'quality';
let frames = parseInt(flagValue('--frames') || '0', 10);
const referenceSpp = parseInt(flagValue('--reference') || '0', 10);   // > 0: path-traced reference (src/pathtrace.js)
const exposureArg = parseFloat(flagValue('--exposure') || '0');   // a fixed exposure multiplier: on a managed scene it replaces auto exposure (Quality exposure.fixed); on the reference it is the realtime picture's, so both go through the same exposure and curve (bin/lookcheck.mjs)

const { build, SIZE: sceneSize } = await import(pathToFileURL(resolve(import.meta.dirname, '../scene', `${name}.js`)));
const built = build({ sunMove, lights: parseInt(flagValue('--lights') || '0', 10) || undefined, moving: parseInt(flagValue('--moving') || '0', 10) || undefined });
const { scene, camera, step, beforeRender, createPipeline, readVisibleCount, totalInstances, managed = false } = built;
let daylight;
if (physicalSky) {
  if (!managed) throw Error('--physical-sky requires a managed scene');
  daylight = (await import('../tools/staticDaylight.mjs')).staticDaylight(scene);
  console.log('physical sky: ' + daylight.buildMs.toFixed(1) + ' ms offline CPU build');
}

const sizeArg = flagValue('--size')?.split('x').map(Number);
const SIZE = sizeArg ? { width: sizeArg[0], height: sizeArg[1] } : sceneSize;   // 相机宽高比仍是场景的
// A managed scene's shadow map and upscaler belong to Quality (it sets the first on and picks the second); a flag that cannot take effect is an error, not a silent no-op
const useQuality = managed && !referenceSpp;
if ((style || bench) && !useQuality) throw Error('Style and benchmark need a managed scene');
if (bench && frames < 60) throw Error('--bench needs --frames 60 or more');
if (autoGI && !useQuality) throw Error('--auto-gi requires a managed scene');
// --no-rt-quality --upscale off compares raster on different vendors without DLSS or FSR.
const rasterUpscaler = useQuality && noRtQuality ? upscaleMode : null;
if (useQuality && (noRtShadow || (upscaleMode && !rasterUpscaler))) throw new Error(`shot: ${noRtShadow ? '--no-rt-shadow' : '--upscale'} does not apply to a managed scene (Quality owns it; use --quality / --no-rt-quality)`);

// Managed scenes are plain three content: createEngine builds the renderer and the Quality tier (--quality, default auto) that draws them, like every other headless run.
// Other scenes (raw pipelines, ray tracing flags, the path-traced reference) drive a bare NativeRenderer.
let engine = null, renderer, quality = null;
if (useQuality) {
  const { createEngine } = await import('../src/engine.js');
  try {
    engine = createEngine({ headless: true, lights: false, warp, ...SIZE, quality: { preset: qualityArg || 'auto', ...(noRtQuality ? { rt: false } : rtQuality ? { rt: true } : {}), upscaler: rasterUpscaler || 'auto', restir: flagValue('--restir') || 'auto', restirSpatial: flagValue('--restir-spatial') || 'biased', regir: flagValue('--regir') || 'auto', ...(exposureArg > 0 && { exposure: { ev100: exposureToEv100(exposureArg) } }) } });
    if (autoGI) engine.gfx.gi.set({ auto: true });
    await engine.start();
  } catch (e) {
    if (!skipWarp || !/not available/.test(e.message)) throw e;
    console.log(`skip: ${e.message}`);
    process.exit(0);
  }
  renderer = engine.renderer;
  quality = engine.quality;
  if (rtQuality && skipUnsupported && quality.caps.path !== 'rays') {
    console.log(`skip: --rt-quality unsupported on ${quality.caps.adapter} (${quality.caps.why})`);
    await engine.dispose();
    process.exit(0);
  }
  engine.scene = scene;
  engine.camera = camera;
  built.configureShadows?.(engine);
  if (!frames) frames = quality.upscaleMode ? 8 : 1;
} else {
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  renderer = await new NativeRenderer({ ...SIZE, warp, reversedDepthBuffer: true }).init();   // the shipped depth direction (src/engine.js), so the measure is the game's road
  renderer.shadowMap.enabled = !noRtShadow;
  if (rt && skipWarp && !renderer.info.raytracing.supported) {
    console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`);
    await renderer.dispose();
    process.exit(0);
  }
  if (upscaleMode === 'off') upscaleMode = null;
  if (upscaleMode && skipUnsupported) {
    const key = upscaleMode === 'dlss-rr' ? 'dlssRR' : upscaleMode;
    const caps = renderer.backend.probeUpscale({ [key]: true });
    if (caps[key] !== true) {
      console.log(`skip: ${upscaleMode} unsupported on ${renderer.backend.adapter} (${caps.reason})`);
      await renderer.dispose();
      process.exit(0);
    }
  }
  if (rt) renderer.raytracing = { shadows: !noRtShadow, reflections: true, sunAngularSize: built.sunAngularSize || 0 };
}
let rgba, renderMs, steadyMs, cpuUsed, cpuMs = 0, visible = null, referenceInfo = null;
if (referenceSpp) {
  // Reference: no Quality, no raster pass. The path tracer reads the scene through the same acceleration structure as the realtime rays.
  renderer.raytracing = { shadows: true, reflections: false, sunAngularSize: scene.userData.sunAngularSize ?? built.sunAngularSize ?? 0 };
  if (beforeRender) await beforeRender(renderer);
  const { createPathTracer } = await import('../src/pathtrace.js');
  const tracer = createPathTracer(renderer, scene, camera, SIZE);
  const tRef = performance.now();
  const linear = await tracer.render(referenceSpp);
  renderMs = performance.now() - tRef;
  if (exposureArg > 0) renderer.toneMappingExposure *= exposureArg;
  rgba = tracer.present(linear);
  tracer.dispose();
  // raw float dump next to the PNG: PFM (3 x float32, bottom row first, little endian), readable by common image tools
  const pfm = Buffer.alloc(SIZE.width * SIZE.height * 12);
  for (let y = 0; y < SIZE.height; y++) for (let x = 0; x < SIZE.width; x++) {
    const si = ((SIZE.height - 1 - y) * SIZE.width + x) * 4, di = (y * SIZE.width + x) * 12;
    for (let c = 0; c < 3; c++) pfm.writeFloatLE(linear[si + c], di + c * 4);
  }
  const pfmPath = out.replace(/\.png$/i, '') + '.pfm';
  mkdirSync(dirname(resolve(out)), { recursive: true });
  writeFileSync(pfmPath, Buffer.concat([Buffer.from(`PF
${SIZE.width} ${SIZE.height}
-1
`), pfm]));
  // mean linear radiance of the middle 21x21 pixels (white furnace check) and of the whole image
  let cc = [0, 0, 0], all = [0, 0, 0];
  const cx = SIZE.width >> 1, cy = SIZE.height >> 1;
  for (let y = 0; y < SIZE.height; y++) for (let x = 0; x < SIZE.width; x++) for (let c = 0; c < 3; c++) {
    const v = linear[(y * SIZE.width + x) * 4 + c];
    all[c] += v;
    if (Math.abs(x - cx) <= 10 && Math.abs(y - cy) <= 10) cc[c] += v;
  }
  referenceInfo = { spp: referenceSpp, pfm: pfmPath, center: cc.map(v => v / 441), mean: all.map(v => v / (SIZE.width * SIZE.height)) };
  steadyMs = renderMs / referenceSpp;
} else {
  if (!frames) frames = upscaleMode ? 16 : 1;
  if (beforeRender) await beforeRender(renderer);
  if (!quality && exposureArg > 0) renderer.toneMappingExposure *= exposureArg;
  if (style) await (await import('../tools/daylightAudit.mjs')).styleScene(scene, style);
  if (quality) await quality.prepare(scene, camera);   // before the clock starts: effects that read the scene's content are built here
  if (autoGI) {
    // Static interior comparison: do not count asynchronous placement as
    // steady rendering or silently label an empty pool as indirect light.
    const begin = performance.now();
    let stable = 0, pool;
    for (let i = 0; i < 4000 && stable < 12; i++) {
      await engine._step(1 / 60, { describe: false });
      pool = engine.describe().render.gi.pool;
      stable = pool?.auto?.baked > 0 && pool.auto.baked === pool.auto.bricks && pool.cover.ready && !pool.unsettled && !pool.cover.queued ? stable + 1 : 0;
      if (i % 100 === 0) {
        console.log('GI preparation', i, pool?.auto?.baked, pool?.unsettled, pool?.cover?.lands);
        await new Promise(r => setImmediate(r));
      }
    }
    if (stable < 12) throw Error('No stable automatic interior GI bake: ' + JSON.stringify(pool?.auto));
    console.log('GI preparation ms', Math.round(performance.now() - begin));
  }

  const meter = bench ? (await import('../src/frameMeter.js')).meter(engine, 30, physicalSky ? 'Hillaire 2020 (static)' : null) : null;
  const t0 = performance.now();
  const warmFrames = Math.min(8, frames - 1); // shader compile / first-use costs stay out of the steady-state figure
  let tWarm = t0;
  let cpuWarm = process.cpuUsage();   // CPU 时间（所有线程）：等 GPU 不占 CPU，所以它量的是每帧真正的 CPU 活
  if (quality) {
    // runFrames calls the update once per fixed step, one step per drawn frame, before that frame is drawn
    let f = 0;
    const { runFrames } = await import('../src/scripted.js');
    await runFrames(engine, frames, { meter, update: () => {
      if (f === warmFrames) { tWarm = performance.now(); cpuWarm = process.cpuUsage(); scene.userData.lightPool?.takeCpuMs(); }   // steady frames only
      step?.(f, frames, renderer);
      f++;
    } });
    meter?.save(out + '.bench.json');
  } else {
    let pipeline;
    try {
      if (createPipeline || upscaleMode) {
        const { RenderPipeline } = await import('three/webgpu');
        const { pass } = await import('three/tsl');
        pipeline = new RenderPipeline(renderer);
        const scenePass = pass(scene, camera);
        pipeline.outputNode = scenePass;
        if (createPipeline) createPipeline(pipeline, scenePass, renderer);
        if (upscaleMode) {
          // The caller owns the scene pass's MRT, the upscaler's inputs.
          const { upscale, upscaleMRT } = await import('../src/upscale/UpscaleNode.js');
          scenePass.setMRT(upscaleMRT(upscaleMode));
          pipeline.outputNode = upscale(scenePass, { mode: upscaleMode, quality: upscaleQuality });
        }
      }
      for (let f = 0; f < frames; f++) {
        if (f === warmFrames) { tWarm = performance.now(); cpuWarm = process.cpuUsage(); }
        renderer.beginFrame();
        if (step) step(f, frames, renderer);
        updateRaytracingScene(renderer, scene, { camera });   // no engine here: this loop owns the ray-traced scene
        if (pipeline) pipeline.render();
        else renderer.render(scene, camera);
      }
    } finally {
      pipeline?.dispose();
    }
  }
  renderMs = performance.now() - t0;

  rgba = renderer.readPixels(); // waits for the GPU, so tWarm..now covers real frame cost
  steadyMs = (performance.now() - tWarm) / Math.max(1, frames - warmFrames);
  cpuUsed = process.cpuUsage(cpuWarm);
  cpuMs = (cpuUsed.user + cpuUsed.system) / 1000 / Math.max(1, frames - warmFrames);
  // --grain: temporal noise of a static camera = mean squared difference (8-bit units) between the last frame and one more frame drawn after it, in one run
  // (two separate runs differ by more than that: GPU timing feeds auto exposure and upscaler history)
  if (quality && argv.includes('--grain')) {
    renderer.beginFrame();
    quality.render(scene, camera);
    const next = renderer.readPixels();
    let sq = 0, n = 0;
    for (let p = 0; p < rgba.length; p += 4) for (let c = 0; c < 3; c++) { const d = next[p + c] - rgba[p + c]; sq += d * d; n++; }
    console.log(`grain: ${(sq / n).toFixed(3)} (mean squared difference, frame ${frames} vs ${frames + 1}, 8-bit units)`);
  }
  visible = readVisibleCount ? await readVisibleCount(renderer) : null;
}
const exposure = quality ? await quality.readExposure() : null;   // the auto exposure the last frame used (printed: lookcheck hands it to the reference)

writePng(out, rgba, SIZE.width, SIZE.height);

// 空白画面（纯黑/纯色/没画出来）是错误，不只是警告；故意画纯色帧时传 --allow-blank
try { assertNotBlank(lookNumbers(rgba, { channels: 4 }), out, { allowBlank: argv.includes('--allow-blank') }); }
catch (e) { console.error(e.message); await (engine ?? renderer).dispose(); process.exit(1); }
// --frame-stats：打印 describe().frame（GPU 时间戳晚约 2 帧读到，readPixels 已把所有帧等完）
if (process.argv.includes('--frame-stats')) {
  const f0 = renderer.frame.describe();
  console.log('frame:', JSON.stringify(f0, null, 1));
  const rs = (f0.passes || f0.nodes || []).filter(n => n.name?.startsWith('restir.'));
  if (rs.length) console.log(`restir passes (GPU ms): ${rs.map(n => `${n.name.slice(7)} ${n.gpuMs}`).join(', ')}; frame total ${f0.gpuMs ?? 'n/a'} ms`);
  if (quality) console.log(`regir: ${JSON.stringify(quality.describe().regir)}`);
}
// 临时贴图别名（渲染图 G3）：每张临时贴图各自要多少、别名堆实际多大、省了多少
const mem = renderer.frame.describe().memory;
if (autoGI) console.log('automatic GI:', JSON.stringify(engine.describe().render.gi.pool?.auto));
if (mem?.aliasMode) console.log(`memory: transientMB ${mem.transientMB} / peakMB ${mem.peakMB} / savedMB ${mem.savedMB} (${mem.transients} transient textures, mode ${mem.aliasMode}, rebuilds ${mem.aliasRebuilds}, violations ${mem.aliasViolations})`);
const tags = [];
if (quality) {
  const q = quality.describe();
  tags.push(`quality=${q.levels.shadows}/${q.levers.upscalePreset}`, `upscale=${q.levers.upscaleMode}`,
    `gi=${q.levers.gi}`, `localLights=${q.levers.localLights}`);
}
if (exposure != null) tags.push(`exposure=${exposure.toPrecision(5)}`);
else if (exposureArg > 0) tags.push(`exposure=${exposureArg} (given)`);
if (quality) tags.push('rt=' + (quality.caps.path === 'rays' ? 'on' : 'off'));
else if (rt && !referenceInfo) tags.push(noRtShadow ? 'rt=reflect' : 'rt=shadow+reflect');
if (sunMove) tags.push('sun-move');
if (!useQuality && upscaleMode) tags.push(`${upscaleMode}/${upscaleQuality}`);
if (referenceInfo) tags.push(`reference ${referenceInfo.spp} spp`, `${(renderMs / 1000).toFixed(1)} s`, `${steadyMs.toFixed(1)}ms/spp`);
else tags.push(`${frames}f`, `${(renderMs / frames).toFixed(1)}ms/f`, `steady ${steadyMs.toFixed(1)}ms/f`, `cpu ${cpuMs.toFixed(2)}ms/f`);
console.log(`wrote ${out} on ${renderer.backend.adapter} (${tags.join(', ')})`);
if (referenceInfo) console.log(`reference: linear radiance middle 21x21 ${referenceInfo.center.map(v => v.toFixed(4)).join(' ')}, image mean ${referenceInfo.mean.map(v => v.toFixed(4)).join(' ')}, float dump ${referenceInfo.pfm}`);
if (visible !== null) console.log(`gpuCull: visible=${visible}/${totalInstances}`);
if (quality) console.log(`quality: ${quality.caps.why}
cascades: ${engine?.gfx.shadows.csm ? `${engine.gfx.shadows.csm.cascades} maps, reach ${engine.gfx.shadows.csm.maxFar} m` : 'none'}`);
if (quality?.lighting) {
  const d = quality.lighting.describe(), tbl = (await import('../src/raytracing.js')).getLightTable(renderer.backend);
  console.log(`lights: analytic ${d.analytic} / clustered ${d.clustered} / other ${d.other} / buffer ${tbl ? `${tbl.count} (${tbl.dirCount} directional)` : 'n/a (no rays at this tier)'}`);
}
const lp = scene.userData.lightPool;
if (lp && process.argv.includes('--frame-stats')) console.log(`lightPool: ${JSON.stringify(quality?.describe().lightPool || lp.describe())}
light CPU per frame: ${lp.takeCpuMs().toFixed(3)} ms (JS around pool update + sync + upload, steady frames)`);
daylight?.map.dispose();
await (engine ?? renderer).dispose();   // the engine also disposes its Quality
