// engine.dev.inspect.perf(): one frame's cost in numbers, each against a budget, with the next call when it is over. Read on call (nothing runs per frame:
// the counters it reads are three.js's renderer.info and what the loop already measures: cpuMs, cpuPhases, budget.cost.compiles, startup.compileMs).
// Budgets: the game's engine.dev.budget limits where it set one, else a metric's own limit, else REFERENCE (a mid-range desktop browser at 60 fps). The reference is a starting point
// for reading the numbers, not a rule the engine enforces; engine.dev.budget.enable({...}) sets real ones (and then warns while playing).
// Plain three.js equivalent: renderer.info.render (calls, triangles), renderer.debug.onNodeBuilderCreated (a count of builds), renderer.info.memory; performance.now() around render.
import { usedMaterials } from './InspectScene.js';
import { inspectMaterials } from './InspectMaterials.js';
import { programCosts } from './shaderCost.js';
import { mb, shadowMapBytes } from './textureBytes.js';
import { r1 } from '../base/math.js';
import { describeCompiles } from './describeRender.js';
import { drawStamps, frameId, stats, memory, gpuMemoryMB, countedTextureBytes, GPU_MEMORY } from '../../render/backend.js';

// On demand. Source triangles are geometry estimates, not per-object GPU time.
// A draw stamp may come from any pass. Browser renderers generally have none.
export function sceneWork(e, top) {
  const limit = Math.max(0, Math.min(100, Math.floor(top) || 0));
  const recent = e._prof?.jobs?.rows ?? [];
  const jobs = e._prof ? recent.slice().sort((a, b) => b.ms - a.ms).slice(0, limit)
    .map(j => ({ ...j, ms: Math.round(j.ms * 1000) / 1000 })) : null;
  const objects = [], stamps = drawStamps(e.renderer), frame = frameId(e.renderer);
  if (limit) e.scene.traverseVisible(o => {
    if (!o.isMesh || o.isBatchedMesh || !o.layers.test(e.camera.layers)) return;
    const g = o.geometry, dr = g?.drawRange;
    if (!dr || !usedMaterials(o).some(m => m.visible)) return;
    const n = g.index?.count ?? g.attributes.position?.count ?? 0;
    const start = Math.max(0, dr.start), end = Math.min(n, dr.start + dr.count);
    let faces = 0;
    if (Array.isArray(o.material)) {
      for (const group of g.groups) if (o.material[group.materialIndex]?.visible) {
        const size = Math.min(end, group.start + group.count) - Math.max(start, group.start);
        faces += Math.max(0, Math.floor(size / 3));
      }
    } else faces = Math.floor((end - start) / 3);
    const instances = o.isInstancedMesh ? o.count : 1, triangles = faces * instances;
    if (!(triangles > 0) || (objects.length >= limit && triangles <= objects.at(-1).triangles)) return;
    const drawn = stamps && frame != null ? stamps.get(o) === frame : null;
    objects.push({ name: o.name || o.parent?.name || o.type, uuid: o.uuid, instances, triangles, drawn });
    objects.sort((a, b) => b.triangles - a.triangles);
    if (objects.length > limit) objects.pop();
  });
  return { jobs, objects };
}

/** Reference budgets (desktop, 60 fps) used when the game set none in engine.dev.budget */
const REFERENCE = { drawCalls: 300, triangles: 1_000_000, programs: 60, textureMB: 256, cpuMs: 8, compileMs: 50 };
const NEXT = {
  drawCalls: '`threedog perf --frame` (which objects draw most), merge repeats (engine.gfx.batching: your own static repeats with userData.batch = true; InstancedMesh, BatchedMesh)',
  triangles: 'LOD / hlod for far objects (THREE.LOD), lower-poly models; hlod cells or big batches behind walls: engine.gfx.occlusion.enabled = true; `threedog perf --frame` lists the largest draws',
  programs: 'engine.dev.inspect.materials(): share materials instead of cloning per mesh; each distinct material setup and light setup is one program',
  gpuMemoryMB: 'engine.dev.inspect.materials() lists the largest textures; streamed content is freed when it unloads (engine.remove), so a climb while walking is a build whose dispose keeps its own geometry or render targets',
  textureMB: 'engine.dev.inspect.materials() lists the largest textures: smaller sizes, KTX2 compressed textures (KTX2Loader)',
  cpuMs: 'engine.dev.profile() (median ms per module; on in dev builds, profile(true) in production), engine.dev.inspect.perf().cpuPhases (fixed / frame / render)',
  compileMs: 'content the engine streams is compiled before it is shown; content the game adds after start: await engine.gfx.prepare(obj) first (it compiles for the post chain scene pass the frame draws through, which renderer.compileAsync does not), keep the light count fixed (lightPool)',
  lights: 'many lights: light pool, engine.use(lightPool({ point: 8 })) then engine.gfx.lightPool.add(torch, { intensity: 4, distance: 8 })',
  shadowLights: 'set castShadow = false on the lights that can go without; a point light draws six shadow maps',
  shadowMaps: 'set castShadow = false on the lights that can go without; a point light draws six shadow maps',
  shadowMapSize: 'size it with engine.gfx.shadows.setMapSize(light, n) from engine.gfx.shadows.mapSizeForLevel() in the picture code, again when engine.gfx.quality.watchRunning("gfx.shadows", fn) fires',
};

// the 1% low beside the median: the median and the fps hide a hitch every few seconds (a heavy callback, a GC pause), which the player sees as a stutter.
// Under half the fps it is named as long frames, with where to look
const lowLine = (low1, fps) => low1 == null ? '' : `, 1% low ${low1} fps${fps && low1 < fps / 2 ? ' (long frames: the median hides them; engine.dev.profile() p95 per module, or a game callback doing a whole job in one frame: engine.jobs spreads it)' : ''}`;
// "first frame 1840 ms = script 210 + construct 40 + ..." (engine.dev.startup.phases; startup.js); empty before the first frame
function firstFrameLine(s) {
  if (s?.firstFrameMs == null) return '';
  return `first frame: ${s.firstFrameMs} ms from page open = ${Object.entries(s.phases).map(([k, v]) => `${k} ${v}`).join(' + ')}`;
}

/** The compute passes' GPU time, or why there is none @param {any} r @param {Record<string, number> | null} compute */
function computeLine(r, compute) {
  if (!r.backend) return '';
  if (!compute) return 'compute GPU ms: not timed (GPU timestamps unavailable)';
  const k = Object.keys(compute);
  return k.length ? `compute GPU ms (mean per frame): ${k.map(n => `${n} ${compute[n]}`).join(', ')}` : '';
}

/** @param {any} e the engine @param {{ top?: number }} [opts] top: how many costliest programs to list (3: the text stays within a short answer) */
export function inspectPerf(e, { top = 3 } = {}) {
  const r = e.renderer, s = stats(r), lim = e.dev.budget?.limits ?? {};
  const mats = inspectMaterials(e, { limit: 0 });
  // three's own byte count where it keeps one (WebGPU); else the estimate of what the materials, background, environment and shadow maps hold (render targets of the post chain not in it)
  const texBytes = countedTextureBytes(r) ?? mats.textureBytes + shadowMapBytes(e.scene);
  const compiles = e.dev.budget?.cost?.compiles ?? [];
  const worst = compiles.reduce((m, c) => Math.max(m, c.ms), 0), built = describeCompiles(e)?.line;
  const programs = programCosts(r, e.scene);   // the scene's node programs, the costliest listed
  const fm = e.dev.halted ? null : e.dev.budget?._frameMs() ?? null;
  const compute = e._gpu?.supported ? { ...e.dev.computeMs } : null;   // GPU ms per compute pass (core/scene/adaptive.js WebGpuTimer)
  const values = {
    drawCalls: s.drawCalls, triangles: s.triangles, programs: s.programs,   // node builds counted since the engine began (render/backend.js programCount); null only if the renderer was never watched: not budgeted
    // only the real-time loop times itself: halted, JS ms and fps have no value (as in describe), and a 0 would read as a good result
    // the median of the last frames (budget._frameMs), the same reading as describe().perf and the perf notice; cpuPhases below is the last frame.
    // Running but no frame timed yet: 0, as in 1.1 (the measured flag below already says nothing is judged)
    textureMB: r1(texBytes / 1048576), gpuMemoryMB: gpuMemoryMB(r), cpuMs: e.dev.halted ? null : fm?.ms ?? 0, compileMs: worst,
  };
  const gpu = e.dev.budget?.values() ?? {};
  for (const k of ['lights', 'shadowLights', 'shadowMaps', 'shadowMapSize']) values[k] = gpu[k];
  // these four have no reference: without a limit they stay out, a number with nothing to read it against
  // no draw counted = no frame to judge (headless before the first frame, or a page that has not drawn yet). A 0 here is not a good result, so the frame's
  // own metrics leave the budget list instead of showing a tick; what is true without a frame (textures, lights) stays
  const measured = s.drawCalls > 0, frameOnly = new Set(['drawCalls', 'triangles', 'cpuMs', 'compileMs']);
  const budgets = Object.keys(values).filter(k => values[k] != null && (measured || !frameOnly.has(k)) && (e.dev.budget?.limitOf(k) ?? REFERENCE[k]) != null).map(k => {
    const limit = e.dev.budget?.limitOf(k) ?? REFERENCE[k], own = lim[k] != null;
    const ok = values[k] <= limit;
    return { name: k, value: values[k], budget: limit, from: own ? 'engine.dev.budget' : 'reference', ok, ...(ok ? {} : { next: NEXT[k] }) };
  });
  const p = e._cpuPhases ?? {};
  const fmtN = v => v >= 1e6 ? r1(v / 1e6) + 'M' : v >= 1e4 ? Math.round(v / 1000) + 'k' : String(v);
  const hint = e.gfx.batching?.stats.hint;
  // which module costs: medians of engine.dev.profile() (on in dev builds), the three dearest; modules under the timer's 0.1 ms step read 0 and are left out
  const prof = e.dev.profile?.(), dear = prof ? Object.entries(prof).filter(([, p]) => p.ms > 0 || p.p95 > 0).sort((a, b) => b[1].ms - a[1].ms) : [];
  // lights: point and spot only, what costs on every lit pixel (core/scene/gameLights.js); a sun or a hemisphere light is not in this count
  const unit = { textureMB: ' MB', cpuMs: ' ms', compileMs: ' ms (worst stall)', lights: ' point + spot' };
  const work = sceneWork(e, top);
  const text = [
    measured ? `frame: ${values.drawCalls} draw calls (incl. shadow + post passes), ${fmtN(values.triangles)} triangles, ${values.programs == null ? 'programs not counted' : values.programs + ' programs'}, ~${mb(texBytes)} textures `
      + `(${mats.textures}), ${e.dev.halted ? 'JS ms and fps not measured (the loop is halted: only real-time running times them; draw counts are of the last frame drawn)' : `JS ${values.cpuMs ?? '-'} ms (median of ${fm?.n ?? 0} frames; last frame fixed ${r1(p.fixed ?? 0)} / frame ${r1(p.frame ?? 0)} / render ${r1(p.render ?? 0)}), fps ${Math.round(e.dev.fps ?? 0)}${lowLine(gpu.low1, e.dev.fps)}`}`
      : `nothing measured yet: no draw has been counted, so draw calls, triangles, JS ms and compile stalls have no value. Draw a frame first (engine.dev.step(1 / 60), or threedog step 1 / snap --play), then ask again. ~${mb(texBytes)} textures (${mats.textures})`,
    firstFrameLine(e.dev.startup),
    work.jobs?.length ? 'job steps (ms, last 64): ' + work.jobs.map(j => j.label + ' ' + j.ms).join(', ') : '',
    work.objects.length ? 'source mesh triangles (estimate): ' + work.objects.map(o => o.name + ' ' + o.triangles).join(', ') : '',
    values.gpuMemoryMB == null ? '' : `GPU memory ~${values.gpuMemoryMB} MB (${GPU_MEMORY})`,
    computeLine(r, compute),
    dear.length ? `modules (ms per frame median / p95, engine.dev.profile()): ${dear.slice(0, 3).map(([k, p]) => `${k} ${p.ms} / ${p.p95}`).join(', ')}${dear.length > 3 ? ` (+${dear.length - 3} more)` : ''}` : '',
    // a compile the loading screen did not cover: programs that grew after ready, or more than one light set of the scene before it (describe().perf.compiles has every row)
    `compile: startup ${e.dev.startup?.compileMs ?? '?'} ms${built ? `, ${built}` : ''}; ${compiles.length} stall frame${compiles.length === 1 ? '' : 's'} during play${compiles.length ? ` (worst ${worst} ms, last at ${compiles.at(-1).at} s, +${compiles.at(-1).programs} programs)` : ''}`,
    ...budgets.map(b => `${b.ok ? '✓' : '✗'} ${b.name} ${b.name === 'triangles' ? fmtN(b.value) : b.value}${unit[b.name] ?? ''} / ${b.name === 'triangles' ? fmtN(b.budget) : b.budget} (${b.from})${b.ok ? '' : ' -> ' + b.next}`),
    // dev: many identical game meshes drawn one by one (batching leaves game objects alone unless they opt in; core/stream/Batching.js)
    hint ? `batching: ${hint}` : '',
    programs.length ? `costliest programs (fragment lines + 25 x samplers): ${programs.slice(0, top).map(c => `${c.name} ${c.score} (${c.fragmentLines} lines, ${c.samplers} samplers)`).join(', ')}; see them: engine.dev.viewMode('shaderCost')` : '',
  ].filter(Boolean).join('\n');
  return { ...values, ...work, compute, cpuPhases: { ...p }, modules: prof ?? null, fps: e.dev.halted ? null : r1(e.dev.fps ?? 0), startupCompileMs: e.dev.startup?.compileMs ?? null, compiles: compiles.slice(),
    textureCount: mats.textures, memory: memory(r), programCosts: programs.slice(0, top), budgets, measured, ok: measured && budgets.every(b => b.ok), text };
}
