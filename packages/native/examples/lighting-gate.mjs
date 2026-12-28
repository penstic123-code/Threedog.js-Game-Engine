#!/usr/bin/env node
// Lighting comparison gate: does each quality tier get the *structure* of the light right on real scenes, judged against our own path tracer?
//
// THE OWNER'S RULE (read before touching this file): reference images are never copied, and nobody tunes constants until a check passes.
// This gate finds missing or wrong mechanisms (no sky light inside, no sun patch, no contact shadow, light that does not fall off from the window...).
// It never measures "closeness to a picture": absolute brightness and colour are REPORTED, not gated. A failing check names a mechanism to build
// or repair in the renderer; widening a factor or nudging a renderer constant to make a row green is exactly what this tool exists to stop.
//
// Why it exists: one number (mean luminance) let lighting bugs through, because a flat grey frame can match it. Here the picture is cut into regions
// named by the scene itself, and the regions are compared with each other (ratios, orderings), which a flat frame cannot fake.
//
// Run (packages/native; one native process at a time, the gate starts them one after the other):
//   node examples/lighting-gate.mjs --out <dir> [--only <camera>] [--tier low|medium|high|low-noRT] [--spp N] [--tiles N] [--size WxH] [--frames N] [--no-cache] [--no-render] [--no-analytic] [--skip-glass] [--ref-bounces N]
//   stdout: the path table (which GI path each column really ran), one table (camera x metric, columns reference | low | medium | high | low-noRT), the failed checks, the analytic table, the HDR / irradiance / glass tables; <dir>/results.json; <dir>/<camera>.png = reference | low | medium | high | low-noRT | regions.
//   low-noRT = the low tier with ray tracing off (Quality rt: false), three's plain lighting (environment, sun shadow, GTAO) a GPU without ray tracing gets; low / medium / high are the ray path, one algorithm (per-pixel GI) at three precisions.
//   Analytic table (no reference picture, a formula each: white furnace, sun on an open plane, sky irradiance and its ratio to the sun; examples/lighting-analytic.mjs, one process per case x column): measured / expected, pass within ANALYTIC_TOL.
//   room also gets the frame as linear HDR (tools/lib/hdrFile.mjs, <dir>/hdr/), the indirect irradiance alone (E, albedo 1), and the glass test (the see-through meshes removed; glass materials in <dir>/glass.json).
//   Exit code 1 if any structural check fails. Every lighting task attaches this table to its report. It is slow (minutes): a merge gate for lighting work, not part of npm test.
//
// How regions are named: packages/tools/lib/lightRegions.mjs defines them (window, interior, ceiling, floor,
//   floorIn, sunFloor, under, open) and is shared with the browser inn gate; here the geometry per cell comes from the reference run (pathtrace.js aov: hit position, normal, sun shadow ray, distance
//   straight up, plus the see-through panes room-view --aov raycasts). The regions come from the reference run and are used for every tier: the same cells are measured in every picture.
//
// Metrics (reference value next to each tier): mean luminance of every region; interior / window; ceiling / floor; 
//   contact shadow = under / open floor at the same window distance (openAtUnder); falloff = open-floor luminance near the windows vs far from them (distance to the nearest big pane, near third / far third, and per metre);
//   sun patch = share of covered floor in direct sun (geometry) and its brightness over the shaded open floor;
//   hue / chroma / lightness (OKLCH of the region's mean colour) for sky, shadowed surfaces and interior.
// Gated: ordering must match the reference (interior < window, under < open, ceiling vs floor side, near > far, sunlit floor > shaded floor), each ratio within RATIO_TOL of the
// reference, and the ceiling no blotchier than the reference's (BLOTCH_TOL). Not gated: absolute luminance, colour (reported). A region too small in the reference (MIN_CELLS) is skipped, not failed.
// Exposure: every column and the reference are drawn at one fixed exposure (EV100, exposure 1, as gi-room-check) and every metric is read from the linear frame before the tone
// curve (--hdr for every camera). Why: under auto exposure the reference, settled for 4 frames, came out ~2.4x brighter than the tiers, and ratios read after the tone curve
// are squashed differently per column, so neither absolute nor tone-mapped numbers could be compared across columns. The pngs (side by side) are for the eye only: they are drawn from the linear frames at one display exposure per camera (displayImage).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { optionReader } from '../src/cliOpt.js';
import { writePng } from '../src/png.js';
import { decodeImage } from '../../tools/lib/image.mjs';
import { readHdr, assertSoundReference } from '../../tools/lib/hdrFile.mjs';
import { checkRegionSize, GRID, COVERED, UNDER, OPEN, PANE_AREA, MIN_CELLS, FLOOR_SHARE, classifyRegions, cellsFromAov } from '../../tools/lib/lightRegions.mjs';

import { exposureToEv100 } from '../../engine/render/units.js';

const EV100 = exposureToEv100(1);   // one fixed exposure for the reference and every tier: the linear frame is radiance (see the header)
const CAMERAS = [
  { id: 'room', scene: 'room', cam: 'room' },
  { id: 'feet', scene: 'room', cam: 'feet' },
  { id: 'window', scene: 'room', cam: 'window' },
  { id: 'raised', scene: 'raised', cam: 'feet' },
];
const TIERS = ['low', 'medium', 'high', 'low-noRT'];
const HDR_CAM = 'room';
// Analytic checks pass within this of the formula (the path tracer is the standard: its own error is noise, 10 %; the real-time tiers are approximations: 25 %). Reported, never tuned.
const ANALYTIC_TOL = { pt: 0.10, rt: 0.25 };
const ANALYTIC_CASES = ['furnace1', 'furnace05', 'sun', 'sky'];

// ---- gate constants (each with its reason; none is fitted to a scene). The region constants (GRID, COVERED, UNDER, OPEN, PANE_AREA, MIN_CELLS, FLOOR_SHARE) are in tools/lib/lightRegions.mjs
// Why 15 %: the structural ratios are what a player reads as "the light is right" (how much darker inside, how the floor falls off from the window, the contact shadow);
// the reference's own noise is ~2 % per region, so 15 % is the approximation the tiers are allowed, not noise; a looser factor lets a room that is wrong several times over pass.
const RATIO_TOL = 0.15;
// The ceiling's blotchiness (blotch(): rms of each cell against its neighbourhood) may exceed the reference's by this share: the reference's own Monte Carlo noise is in its
// number, so a tier with smooth light passes, and a grid that leaves patches (the low-noRT diamonds) fails.
const BLOTCH_TOL = 0.15;
const SUN_MIN_SHARE = 0.01;   // the reference "has a sun patch" when this share of its covered floor is in direct sun (geometry), and then it must be brighter than the shade

const args = process.argv.slice(2), opt = optionReader(args);
const explicitRunId = opt('--run-id');
const offline = args.includes('--no-render');
if (offline && args.includes('--no-cache')) throw Error('lighting-gate: --no-render requires cached references');
const freshId = explicitRunId ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

// Validate per-camera artifacts (.png, .hdr.f32, .path.json) and requested-vs-actual path contracts without silently dropping columns.
function validateAndCollectPaths(camsList, tierList, outDir, { expectedRunId, modelNameFn, camNameFn }) {
  const paths = {}, scenePaths = {}, failures = [], downgrades = [], validTiers = [];
  const tierHasBadSample = new Set();
  for (const t of tierList) {
    for (const c of camsList) {
      const model = modelNameFn(c.scene), cam = camNameFn(c), base = resolve(outDir, 'raw', t, `${model}-${cam}`);
      const png = base + '.png', hdr = base + '.hdr.f32', pf = base + '.path.json';
      let missing = false;
      for (const [label, file] of [['.png', png], ['.hdr.f32', hdr], ['.path.json', pf]]) {
        if (!existsSync(file)) { failures.push(`${c.id} ${t}: missing ${label} (${file})`); missing = true; }
      }
      if (missing) { tierHasBadSample.add(t); continue; }
      let pathObj;
      try { pathObj = JSON.parse(readFileSync(pf, 'utf8')); }
      catch (e) { failures.push(`${c.id} ${t}: corrupt .path.json (${e.message})`); tierHasBadSample.add(t); continue; }
      if (!pathObj || typeof pathObj !== 'object' || Array.isArray(pathObj)) {
        failures.push(`${c.id} ${t}: invalid .path.json root`); tierHasBadSample.add(t); continue;
      }
      if (pathObj.cameraId !== undefined && pathObj.cameraId !== cam) {
        failures.push(`${c.id} ${t}: cameraId mismatch (expected ${cam}, got ${pathObj.cameraId})`); tierHasBadSample.add(t); continue;
      }
      if (expectedRunId !== null && pathObj.runId !== expectedRunId) {
        failures.push(`${c.id} ${t}: runId mismatch or missing (expected ${expectedRunId}, got ${pathObj.runId ?? 'none'})`); tierHasBadSample.add(t); continue;
      }
      if (typeof pathObj.path !== 'string' || !pathObj.path.length) {
        failures.push(`${c.id} ${t}: missing path field in .path.json`); tierHasBadSample.add(t); continue;
      }
      if (t.endsWith('-noRT') && pathObj.path === 'rays') {
        failures.push(`${c.id} ${t}: requested raster (noRT) but ran rays`); tierHasBadSample.add(t); continue;
      }
      if (!t.endsWith('-noRT') && pathObj.path !== 'rays') {
        if (pathObj.requested?.rt === false) {
          failures.push(`${c.id} ${t}: RT tier did not request RT`); tierHasBadSample.add(t); continue;
        }
        downgrades.push({ cameraId: c.id, tier: t, actual: pathObj.path, rayHardware: !!pathObj.rayHardware });
      }
      (paths[c.id] ??= {})[t] = pathObj;
      ((scenePaths[c.scene] ??= {})[c.id] ??= {})[t] = pathObj;
    }
    if (!tierHasBadSample.has(t)) validTiers.push(t);
  }
  return { paths, scenePaths, failures, downgrades, validTiers };
}

const checkFixture = opt('--check-paths-fixture');
if (checkFixture) {
  const fx = JSON.parse(readFileSync(resolve(checkFixture), 'utf8'));
  const res = validateAndCollectPaths(fx.cams, fx.tiers, resolve(fx.outDir), {
    expectedRunId: fx.expectedRunId ?? null,
    modelNameFn: scene => fx.models?.[scene] ?? scene,
    camNameFn: c => (typeof c.cam === 'string' && c.cam !== 'auto' ? c.cam : c.id),
  });
  console.log(JSON.stringify(res, null, 2));
  process.exit(res.failures.length ? 1 : 0);
}

const [W, H] = (opt('--size') ?? '960x540').split('x').map(Number);
// 1024 spp: the same camera at 256 and 1024 spp gave region means within 1.5 % (smallest region, under furniture); the mean of a region is what is measured, so per-pixel noise averages out
const SPP = Number(opt('--spp') ?? 1024);
const REF_BOUNCES = opt('--ref-bounces') ?? null;   // the reference cut at N indirect bounces (1 = the ray tiers' own traced bounce, without the radiance cache); default: the path tracer's full depth
const TILES = Number(opt('--tiles') ?? 8);   // dispatches per reference sample: keep reference work bounded per dispatch
const FRAMES = Number(opt('--frames') ?? 400);   // the viewer's default settle: probes / temporal passes converge in frames, never in wall time (the auto exposure adapts on the picture's clock too), so the result does not depend on frame rate
const HERE = import.meta.dirname, NATIVE = resolve(HERE, '..');
const OUT = resolve(opt('--out') ?? resolve(NATIVE, 'out/lighting-gate'));
const CACHE = resolve(NATIVE, 'out/lighting-gate-cache');
const previousFile = resolve(OUT, 'results.json');
const previous = offline && existsSync(previousFile) ? JSON.parse(readFileSync(previousFile, 'utf8')) : null;
const RUN_ID = offline ? explicitRunId ?? previous?.runId : freshId;
const only = opt('--only');
let tiers = opt('--tier') ? [opt('--tier')] : TIERS;   // narrowed below to the columns that rendered
const renderFailures = [];   // a column whose process died: reported, the other columns carry on
const MAIN = resolve(HERE, 'room-view/main.js'), ANALYTIC = resolve(HERE, 'lighting-analytic.mjs');
checkRegionSize(W, H);
if (only && !CAMERAS.some(c => c.id === only)) throw new Error(`lighting-gate: no camera "${only}" (has ${CAMERAS.map(c => c.id).join(', ')})`);
if (!tiers.every(t => TIERS.includes(t))) throw new Error(`lighting-gate: --tier ${tiers} (has ${TIERS.join(', ')})`);
const cams = CAMERAS.filter(c => !only || c.id === only);
mkdirSync(OUT, { recursive: true }); mkdirSync(CACHE, { recursive: true });

// ---- running the viewer (one native process at a time: spawnSync)
function viewer(scene, extra, outDir) {
  mkdirSync(outDir, { recursive: true });
  const r = spawnSync(process.execPath, [MAIN, '--model', scene, '--headless', '--out', outDir, '--size', `${W}x${H}`, ...extra],
    { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3 * 3600e3 });
  if (r.status !== 0) {
    const lines = [r.stdout, r.stderr].flatMap(text => (text || '').split('\n')).filter(line => line.trim());
    const reason = r.error?.message ?? lines.find(line => /Error:/.test(line)) ?? '';
    throw new Error(`lighting-gate: viewer failed (${scene} ${extra.join(' ')}, exit ${r.status ?? r.signal}): ${reason} ${lines.slice(-4).join(' | ')}`);
  }
}
const modelName = scene => scene;
/** The cameras of one scene as viewer arguments: --cams list (or auto:N) and, for inline cameras, a --cams-add file */
function camArgs(scene, list, dir) {
  const inline = Object.fromEntries(list.filter(c => typeof c.cam === 'object').map(c => [c.id, c.cam]));
  const extra = [];
  if (Object.keys(inline).length) { mkdirSync(dir, { recursive: true }); const f = resolve(dir, `cams-add-${scene}.json`); writeFileSync(f, JSON.stringify(inline)); extra.push('--cams-add', f); }
  const names = list.filter(c => c.cam !== 'auto').map(c => typeof c.cam === 'object' ? c.id : c.cam);
  const auto = list.filter(c => c.cam === 'auto').map(c => Number(c.id.replace('auto', '')));
  if (auto.length && names.length) throw new Error('lighting-gate: a scene mixes auto and named cameras');
  return [...extra, '--cams', auto.length ? `auto:${Math.max(...auto)}` : names.join(',')];
}

// ---- the reference cache: keyed by scene, camera, spp, size and the sources that make the reference picture (so a change to the path tracer or the sky renews it)
const sha = s => createHash('sha1').update(s).digest('hex').slice(0, 12);
const SOURCES = ['../src/pathtrace.js', '../src/rtNodes.js', '../src/raytracing.js', '../src/raySceneRules.js', '../src/sky.js', '../src/rtHlsl.js',
  '../../engine/render/fx/cloudShadow.tsl.js', '../../engine/modules/sky/light.js', '../../engine/modules/sky/atmosphere.js',
  '../../engine/modules/sky/shader.js', 'room-view/daylight.js', '../scene/room.js', 'room-view/main.js']
  .map(f => sha(readFileSync(resolve(HERE, f)))).join('');
function refBase(c) {
  const key = sha([c.scene, c.id, JSON.stringify(c.cam), SPP, W, H, EV100, REF_BOUNCES ?? '', SOURCES].join('|'));
  return resolve(CACHE, `${c.scene}__${c.id}__${key}`);
}
function renderReferences() {
  for (const scene of [...new Set(cams.map(c => c.scene))]) {
    const exts = () => ['.png', '.aov.bin', '.aov.json', '.hdr.f32'];
    const missing = cams.filter(c => c.scene === scene && (args.includes('--no-cache') || !exts(c).every(e => existsSync(refBase(c) + e))));
    if (!missing.length) continue;
    if (offline) throw Error('lighting-gate: missing cached reference for ' + missing.map(c => c.id).join(', '));
    const tmp = resolve(CACHE, `tmp-${scene}`);
    console.error(`reference ${scene}: ${missing.map(c => c.id).join(', ')} at ${SPP} spp`);
    viewer(scene, [...camArgs(scene, missing, tmp), '--reference', String(SPP), ...(REF_BOUNCES ? ['--bounces', REF_BOUNCES] : []), '--tiles', String(TILES), '--aov', '--frames', '4', '--ev100', String(EV100), ...hdrArgs(missing)], tmp);
    for (const c of missing) assertSoundReference(resolve(tmp, `${modelName(scene)}-${camNameOf(c)}.hdr.f32`));   // a bad render is never cached
    for (const c of missing) for (const e of exts(c)) copyFileSync(resolve(tmp, `${modelName(scene)}-${camNameOf(c)}${e}`), refBase(c) + e);
  }
}
/** The name the viewer gives the file: the shot name (an inline camera = its id, a named one = the cam name, auto = autoN = the id) */
const hdrArgs = list => ['--hdr', list.map(camNameOf).join(',')];   // every camera: the gate measures the linear frame
const camNameOf = c => typeof c.cam === 'string' && c.cam !== 'auto' ? c.cam : c.id;

function renderTiers() {
  for (const tier of tiers) for (const scene of [...new Set(cams.map(c => c.scene))]) {
    const dir = resolve(OUT, 'raw', tier), list = cams.filter(c => c.scene === scene);
    console.error(`${tier} ${scene}: ${list.map(c => c.id).join(', ')}`);
    try { viewer(scene, [...camArgs(scene, list, dir), '--quality', tier.replace('-noRT', ''), ...(tier.endsWith('-noRT') ? ['--no-rt'] : ['--rt']), '--run-id', RUN_ID, '--frames', String(FRAMES), '--ev100', String(EV100), '--no-timing', ...hdrArgs(list), ...(scene === 'room' && tier === 'low' ? ['--glass-report'] : [])], dir); }
    catch (e) { renderFailures.push(`${tier} ${scene}: ${e.message.slice(0, 300)}`); }
  }
}

// ---- measurement
const LIN = new Float32Array(256); for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }
const lumOf = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
const gw = W / GRID, gh = H / GRID, N = gw * gh;

async function shotPixels(file) {
  const img = await decodeImage(readFileSync(file));
  if (img.width !== W || img.height !== H) throw Error('lighting-gate: PNG size mismatch for ' + file);
  return img.data;
}

/** Linear rgb mean of every GRID x GRID cell of an 8-bit sRGB picture (display-referred, the same for reference and tiers): Float32Array N*3 */
function cellColours(rgba) {
  const out = new Float32Array(N * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4, o = ((y / GRID | 0) * gw + (x / GRID | 0)) * 3;
    out[o] += LIN[rgba[i]]; out[o + 1] += LIN[rgba[i + 1]]; out[o + 2] += LIN[rgba[i + 2]];
  }
  for (let i = 0; i < out.length; i++) out[i] /= GRID * GRID;
  return out;
}

/** Region masks (Uint8Array per name over the cell grid) from the reference run's geometry; the same masks measure every tier. The definition is tools/lib/lightRegions.mjs (shared with the browser inn gate); this reads the AOV buffer. */
function regionsOf(base) {
  const meta = JSON.parse(readFileSync(base + '.aov.json', 'utf8'));
  const bin = readFileSync(base + '.aov.bin');
  // room-view stores three vec4s per pixel and one pane distance per grid cell.
  const floats = W * H * 12 + N;
  if (meta.width !== W || meta.height !== H || meta.glassStride !== GRID || bin.byteLength !== floats * Float32Array.BYTES_PER_ELEMENT)
    throw Error('lighting-gate: AOV size or grid mismatch for ' + base);
  const f = new Float32Array(bin.buffer, bin.byteOffset, floats);
  return classifyRegions(cellsFromAov(meta, f, W, H), meta.panes);
}

function oklch(r, g, b) {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, bb = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(a, bb), h: (Math.atan2(bb, a) * 180 / Math.PI + 360) % 360 };
}

/** Every metric of one picture over the regions. Missing (region too small in the reference) = null. */
function measure(col, R) {
  const { m, count } = R, ok = n => count[n] >= MIN_CELLS;
  const mean = (mask, extra) => { let r = 0, g = 0, b = 0, n = 0; for (let k = 0; k < N; k++) if (mask[k] && (!extra || extra(k))) { r += col[k * 3]; g += col[k * 3 + 1]; b += col[k * 3 + 2]; n++; } return n ? [r / n, g / n, b / n] : null; };
  const lum = (mask, extra) => { const c = mean(mask, extra); return c ? lumOf(...c) : null; };
  const out = { lum: {}, ratio: {}, falloff: {}, sun: {}, colour: {} };
  for (const n of ['window', 'interior', 'ceiling', 'floorIn', 'under', 'open', 'sunFloor']) out.lum[n] = ok(n) ? lum(m[n]) : null;
  const rat = (a, b) => a !== null && b !== null && b > 1e-6 ? a / b : null;
  out.ratio.interior_window = rat(out.lum.interior, out.lum.window);
  out.ratio.ceiling_floor = rat(out.lum.ceiling, out.lum.floorIn);
  // contact shadow: under furniture against open floor at the SAME distance from the window (a table by the glass sits in far more light than the room's middle; plain open floor would hide a missing contact shadow)
  out.lum.openAtUnder = out.lum.open;   // no window to measure from (or too few matches below): plain open floor
  out.ratio.contact = rat(out.lum.under, out.lum.open);
  const ud = []; for (let k = 0; k < N; k++) if (m.under[k] && isFinite(R.paneDist[k])) ud.push(R.paneDist[k]);
  if (ud.length >= MIN_CELLS) {
    ud.sort((x, y) => x - y); const lo = ud[ud.length * 0.1 | 0], hi = ud[ud.length * 0.9 | 0], mk = new Uint8Array(N); let n = 0;
    for (let k = 0; k < N; k++) if (m.open[k] && R.paneDist[k] >= lo && R.paneDist[k] <= hi) { mk[k] = 1; n++; }
    out.lum.openAtUnder = n >= 30 ? lum(mk) : null;
    out.ratio.contact = rat(out.lum.under, out.lum.openAtUnder);
  }
  // falloff: shaded open floor cells ordered by distance to the window; near third against far third
  const idx = []; for (let k = 0; k < N; k++) if (m.open[k] && isFinite(R.paneDist[k])) idx.push(k);
  if (idx.length >= 3 * 30) {
    idx.sort((a, b) => R.paneDist[a] - R.paneDist[b]);
    const t = idx.length / 3 | 0, near = idx.slice(0, t), far = idx.slice(-t), md = s => s.reduce((a, k) => a + R.paneDist[k], 0) / s.length;
    const sel = set => { const mk = new Uint8Array(N); for (const k of set) mk[k] = 1; return lum(mk); };
    const dN = md(near), dF = md(far), ln = sel(near), lf = sel(far);
    if (dF - dN >= 1 && ln !== null && lf !== null && lf > 1e-6) { out.falloff = { nearFar: ln / lf, perMetre: Math.log(lf / ln) / (dF - dN), nearDist: dN, farDist: dF }; out.ratio.near_far = ln / lf; }
  }
  if (ok('floorIn')) {
    out.sun.fraction = count.sunFloor / count.floorIn;   // geometric: the same in every picture
    out.ratio.sun_shade = ok('sunFloor') && ok('open') ? rat(out.lum.sunFloor, out.lum.open) : null;
  }
  out.blotch = { ceiling: ok('ceiling') ? blotch(cellLum(col), m.ceiling) : null };
  for (const [name, mask] of [['sky', m.sky], ['shadowed', m.shadowed], ['interior', m.interior]]) { const c = count[name] >= MIN_CELLS ? mean(mask) : null; out.colour[name] = c ? oklch(...c) : null; }
  return out;
}

// ---- checks: structure only
const ORDER = [   // [name, a, b]: the reference orders a against b; the tier must agree about which is brighter
  ['interior<window', 'interior', 'window'], ['under<open', 'under', 'openAtUnder'], ['ceiling~floor', 'ceiling', 'floorIn'], ['sunFloor>open', 'sunFloor', 'open'],
];
const RATIOS = ['interior_window', 'ceiling_floor', 'contact', 'near_far', 'sun_shade'];
function check(cam, tier, ref, got) {
  const res = [], add = (name, ok, detail) => res.push({ cam, tier, name, ok, detail });
  const fmt = v => v === null || v === undefined ? 'n/a' : v.toPrecision(3);
  for (const [name, a, b] of ORDER) {
    const ra = ref.lum[a], rb = ref.lum[b]; if (ra === null || rb === null) continue;
    const ta = got.lum[a], tb = got.lum[b]; if (ta === null || tb === null) { add(`order ${name}`, false, 'region missing in this tier'); continue; }
    const refSide = Math.log(ra / rb), tierSide = Math.log(ta / tb);
    if (Math.abs(refSide) < Math.log(1.1)) continue;   // the reference itself has them within 10 %: no order to keep
    add(`order ${name}`, Math.sign(refSide) === Math.sign(tierSide), `${a} ${fmt(ta)} vs ${b} ${fmt(tb)} (ref ${fmt(ra)} vs ${fmt(rb)})`);
  }
  if (ref.falloff.nearFar && Math.abs(Math.log(ref.falloff.nearFar)) > Math.log(1.1)) {
    const t = got.falloff.nearFar; add('order near>far', t !== undefined && Math.sign(Math.log(t)) === Math.sign(Math.log(ref.falloff.nearFar)), `near/far ${fmt(t)} (ref ${fmt(ref.falloff.nearFar)})`);
  }
  for (const r of RATIOS) {
    const rv = ref.ratio[r]; if (rv === null || rv === undefined || rv <= 0) continue;
    const tv = got.ratio[r]; if (tv === null || tv === undefined) { add(`ratio ${r}`, false, 'missing in this tier'); continue; }
    add(`ratio ${r}`, Math.abs(tv / rv - 1) <= RATIO_TOL, `${fmt(tv)} vs ref ${fmt(rv)} (x${fmt(tv / rv)})`);
  }
  {
    const rb = ref.blotch?.ceiling, tb = got.blotch?.ceiling;
    if (rb !== null && rb !== undefined) add('blotch ceiling', tb !== null && tb !== undefined && tb <= rb * (1 + BLOTCH_TOL), `${fmt(tb)} vs ref ${fmt(rb)}`);
  }
  // a sun patch where the reference has one: the sunlit floor must be clearly brighter than the shaded floor (the area is geometry, the same in every tier; whether the light is there is what is measured)
  if (ref.sun.fraction >= SUN_MIN_SHARE && ref.ratio.sun_shade > 1.3) add('sun patch bright', (got.ratio.sun_shade ?? 0) > 1.3, `sunlit / shaded floor ${fmt(got.ratio.sun_shade)} (ref ${fmt(ref.ratio.sun_shade)})`);
  return res;
}

// ---- output
const f3 = v => v === null || v === undefined ? '   n/a' : Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(4);
function rows(cam, ref, tierRes) {
  const out = [], pick = (o, path) => path.split('.').reduce((a, k) => a?.[k], o);
  const add = (label, path, fmt = f3) => { const v = [ref, ...tiers.map(t => tierRes[t])].map(r => pick(r, path)); if (v.every(x => x === null || x === undefined)) return; out.push([cam, label, ...v.map(x => fmt(x ?? null))]); };
  for (const n of ['window', 'interior', 'ceiling', 'floorIn', 'under', 'open', 'openAtUnder', 'sunFloor']) add(`lum ${n}`, `lum.${n}`);
  for (const r of RATIOS) add(`ratio ${r}`, `ratio.${r}`);
  add('falloff /m (ln)', 'falloff.perMetre');
  add('blotch ceiling', 'blotch.ceiling');
  add('sun share (geom)', 'sun.fraction', v => v === null ? '   n/a' : (v * 100).toFixed(1) + '%');
  for (const n of ['sky', 'shadowed', 'interior']) for (const [k, u] of [['L', ''], ['C', ''], ['h', 'deg']]) add(`${n} ${k}`, `colour.${n}.${k}`, v => v === null ? '   n/a' : k === 'h' ? v.toFixed(0) + u : v.toFixed(3));
  return out;
}
function printGrid(head, all, left = 2, group = true) {
  const w = head.map((h, i) => Math.max(h.length, ...all.map(r => String(r[i]).length)));
  const line = r => r.map((c, i) => i < left ? String(c).padEnd(w[i]) : String(c).padStart(w[i])).join('  ');
  console.log(line(head)); console.log(w.map(x => '-'.repeat(x)).join('  '));
  let last = ''; for (const r of all) { if (group && last && r[0] !== last) console.log(''); last = r[0]; console.log(line(r)); }
}
const printTable = all => printGrid(['camera', 'metric', 'reference', ...tiers], all);

/** A linear HDR frame as an 8-bit picture at display exposure k: Khronos PBR Neutral tone curve (the renderer's default, NativeRenderer.js) and sRGB. For the side-by-side pngs only;
 *  every metric reads the linear frame. k is one number per camera (0.18 / the reference's interior mean), the same for every column, so the columns stay comparable
 *  while a dim interior and a bright one both land near middle grey instead of black or washed out at the fixed EV100 exposure. */
function displayImage(file, k) {
  const { data } = readHdr(file), px = new Uint8Array(W * H * 4), start = 0.76, desat = 0.15, c = [0, 0, 0];
  for (let i = 0; i < W * H; i++) {
    for (let ch = 0; ch < 3; ch++) c[ch] = data[i * 4 + ch] * k;
    const x = Math.min(...c), off = x < 0.08 ? x - 6.25 * x * x : 0.04;
    for (let ch = 0; ch < 3; ch++) c[ch] -= off;
    const peak = Math.max(...c);
    if (peak >= start) {
      const d = 1 - start, np = 1 - d * d / (peak + d - start), g = 1 - 1 / (desat * (peak - np) + 1);
      for (let ch = 0; ch < 3; ch++) c[ch] = (c[ch] * np / peak) * (1 - g) + np * g;
    }
    for (let ch = 0; ch < 3; ch++) { const v = Math.min(1, Math.max(0, c[ch] + (peak >= start ? 0 : off))); px[i * 4 + ch] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)); }
    px[i * 4 + 3] = 255;
  }
  return px;
}

/** reference | every column | regions, one picture */
function sideBySide(cam, imgs, R) {
  const tiles = [...imgs, regionPicture(R)], out = new Uint8Array(W * tiles.length * H * 4);
  tiles.forEach((t, i) => { for (let y = 0; y < H; y++) out.set(t.subarray(y * W * 4, (y + 1) * W * 4), (y * tiles.length * W + i * W) * 4); });
  writePng(resolve(OUT, `${cam}.png`), Buffer.from(out.buffer), W * tiles.length, H);
}
const PAINT = { window: [90, 150, 255], ceiling: [220, 60, 200], interior: [120, 120, 120], open: [60, 200, 80], under: [230, 60, 40], sunFloor: [250, 220, 40], floor: [30, 90, 40], shadowed: [60, 60, 70] };
function regionPicture(R) {
  const px = new Uint8Array(W * H * 4);
  for (let k = 0; k < N; k++) {
    const c = ['under', 'sunFloor', 'open', 'floorIn', 'ceiling', 'window', 'interior', 'floor'].find(n => R.m[n][k]);
    const col = c === 'floorIn' ? [60, 140, 80] : PAINT[c] ?? [20, 20, 20];
    for (let y = 0; y < GRID; y++) for (let x = 0; x < GRID; x++) { const o = (((k / gw | 0) * GRID + y) * W + (k % gw) * GRID + x) * 4; px[o] = col[0]; px[o + 1] = col[1]; px[o + 2] = col[2]; px[o + 3] = 255; }
  }
  return px;
}

// ---- HDR, irradiance-only and glass (room)
const HDR_DIR = resolve(OUT, 'hdr');
/** Linear rgb mean of every GRID x GRID cell of a float RGBA frame (already linear: the pipeline's frame before the tone curve, exposed) */
function cellColoursFloat(img) {
  if (img.width !== W || img.height !== H) throw Error('lighting-gate: HDR size mismatch');
  const out = new Float32Array(N * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, o = ((y / GRID | 0) * gw + (x / GRID | 0)) * 3; for (let c = 0; c < 3; c++) out[o + c] += img.data[i + c]; }
  for (let i = 0; i < out.length; i++) out[i] /= GRID * GRID;
  return out;
}
const cellLum = col => { const l = new Float32Array(N); for (let k = 0; k < N; k++) l[k] = lumOf(col[k * 3], col[k * 3 + 1], col[k * 3 + 2]); return l; };
const quantile = (arr, q) => { const a = Array.from(arr).sort((x, y) => x - y); return a[Math.min(a.length - 1, Math.floor(q * a.length))]; };
/** Blotchiness of a region: the rms of (cell - mean of the same-region cells within BLOTCH_R cells) / that mean. A smooth gradient scores ~0, patches and a dirty ceiling score high. */
const BLOTCH_R = 3;
function blotch(lum, mask) {
  let s2 = 0, n = 0;
  for (let k = 0; k < N; k++) {
    if (!mask[k]) continue;
    const x = k % gw, y = k / gw | 0; let sum = 0, cnt = 0;
    for (let dy = -BLOTCH_R; dy <= BLOTCH_R; dy++) for (let dx = -BLOTCH_R; dx <= BLOTCH_R; dx++) {
      if (!dx && !dy) continue; const xx = x + dx, yy = y + dy; if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) continue;
      const j = yy * gw + xx; if (mask[j]) { sum += lum[j]; cnt++; }
    }
    if (cnt < 8 || sum <= 0) continue;
    const m = sum / cnt, r = (lum[k] - m) / m; s2 += r * r; n++;
  }
  return n >= 30 ? Math.sqrt(s2 / n) : null;
}
const fmtPct = v => v === null || v === undefined ? '   n/a' : (v * 100).toFixed(1) + '%';
const fmtRatio = v => v === null || v === undefined ? '   n/a' : v.toFixed(3);
/** The room frame three ways: tone-mapped (png: what the player sees), linear before the tone curve (hdr), and the indirect irradiance alone (irr, an albedo-1 surface lit by E) */
async function hdrReport(c, R, ref, tierImgs) {
  const model = modelName(c.scene), cam = camNameOf(c), cols = ['reference', ...tiers], rows = [], irrRows = [];
  const files = col => col === 'reference' ? refBase(c) + '.hdr.f32' : resolve(OUT, 'raw', col, `${model}-${cam}.hdr.f32`);
  const irrFile = col => resolve(OUT, 'raw', col, `${model}-${cam}.irr.f32`);
  if (!existsSync(files('reference'))) return null;
  mkdirSync(HDR_DIR, { recursive: true });
  const meas = {}, tone = {}, lin = {};
  for (const col of cols) {
    const img = readHdr(files(col)); lin[col] = cellColoursFloat(img); meas[col] = measure(lin[col], R);
    const png = col === 'reference' ? tierImgs.reference : tierImgs[col];
    tone[col] = measure(cellColours(png), R);
    copyFileSync(files(col), resolve(HDR_DIR, `${c.id}.${col}.hdr.f32`));
  }
  const spread = (col, cells) => { const l = cellLum(cells), p5 = quantile(l, 0.05), p95 = quantile(l, 0.95); return p5 > 1e-9 ? p95 / p5 : null; };
  const add = (label, f, fmt = f3) => rows.push([c.id, label, ...cols.map(col => fmt(f(col)))]);
  add('interior/window  linear', col => meas[col].ratio.interior_window, fmtRatio);
  add('interior/window  tonemapped', col => tone[col].ratio.interior_window, fmtRatio);
  add('ceiling/floor    linear', col => meas[col].ratio.ceiling_floor, fmtRatio);
  add('ceiling/floor    tonemapped', col => tone[col].ratio.ceiling_floor, fmtRatio);
  add('lum interior     linear', col => meas[col].lum.interior);
  add('lum interior     tonemapped', col => tone[col].lum.interior);
  add('p95/p5 lum       linear', col => spread(col, lin[col]), v => v === null ? '   n/a' : v.toFixed(1));
  add('p95/p5 lum       tonemapped', col => spread(col, cellColours(tierImgs[col] ?? tierImgs.reference)), v => v === null ? '   n/a' : v.toFixed(1));
  add('blotch ceiling   linear', col => blotch(cellLum(lin[col]), R.m.ceiling), fmtPct);
  add('blotch ceiling   tonemapped', col => blotch(cellLum(cellColours(tierImgs[col] ?? tierImgs.reference)), R.m.ceiling), fmtPct);
  // E alone (realtime columns only: the reference has no such view). The picture is written scaled so the interior mean shows as 0.18 (display only; the numbers above are unscaled).
  const irrCols = tiers.filter(t => existsSync(irrFile(t))), irrCells = {}, irrMeas = {};
  for (const t of irrCols) { irrCells[t] = cellColoursFloat(readHdr(irrFile(t))); irrMeas[t] = measure(irrCells[t], R); copyFileSync(irrFile(t), resolve(HDR_DIR, `${c.id}.${t}.irr.f32`)); }
  const addE = (label, f, fmt = f3) => irrRows.push([c.id, label, ...irrCols.map(t => fmt(f(t)))]);
  for (const n of ['interior', 'ceiling', 'floorIn', 'open', 'under']) addE(`E/PI ${n}`, t => irrMeas[t].lum[n]);
  addE('E ceiling/floor', t => irrMeas[t].ratio.ceiling_floor, fmtRatio);
  addE('E blotch ceiling', t => blotch(cellLum(irrCells[t]), R.m.ceiling), fmtPct);
  addE('E blotch open floor', t => blotch(cellLum(irrCells[t]), R.m.open), fmtPct);
  if (irrCols.length) {
    const tiles = irrCols.map(t => { const px = new Uint8Array(W * H * 4), k = 0.18 / (irrMeas[t].lum.interior || 1), img = readHdr(irrFile(t));
      for (let i = 0; i < W * H; i++) { for (let ch = 0; ch < 3; ch++) { const v = Math.min(1, img.data[i * 4 + ch] * k); px[i * 4 + ch] = Math.round(255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * v ** (1 / 2.4) - 0.055)); } px[i * 4 + 3] = 255; } return px; });
    const out = new Uint8Array(W * tiles.length * H * 4);
    tiles.forEach((t, i) => { for (let y = 0; y < H; y++) out.set(t.subarray(y * W * 4, (y + 1) * W * 4), (y * tiles.length * W + i * W) * 4); });
    writePng(resolve(OUT, `${c.id}.E.png`), Buffer.from(out.buffer), W * tiles.length, H);
  }
  return { rows, irrRows, irrCols, tables: { lin: meas, tone, irr: irrMeas } };
}

/** Glass: the see-through materials of the room (room-view --glass-report), and the same frame with them removed, per column, against the frame as it is */
function renderNoGlass(c) {
  const list = [c], common = ['--run-id', RUN_ID, '--no-glass', '--ev100', String(EV100), ...hdrArgs(list)];
  for (const col of tiers) { const dir = resolve(OUT, 'raw-noglass', col); try { viewer(c.scene, [...camArgs(c.scene, list, dir), '--quality', col.replace('-noRT', ''), ...(col.endsWith('-noRT') ? ['--no-rt'] : ['--rt']), '--frames', String(FRAMES), '--no-timing', ...common], dir); } catch (e) { renderFailures.push(`${col} no-glass: ${e.message.slice(0, 200)}`); } }
  const dir = resolve(OUT, 'raw-noglass', 'reference');
  viewer(c.scene, [...camArgs(c.scene, list, dir), '--reference', String(SPP), ...(REF_BOUNCES ? ['--bounces', REF_BOUNCES] : []), '--tiles', String(TILES), '--frames', '4', ...common], dir);
}
function sameShot(meta, c, glass) {
  return meta.runId === RUN_ID && meta.scene === c.scene && meta.cameraId === camNameOf(c) && meta.glass === glass &&
    meta.width === W && meta.height === H && meta.ev100 === EV100;
}
function glassReport(c, R, ref, tierRes) {
  const model = modelName(c.scene), cam = camNameOf(c), g = resolve(OUT, 'raw', 'low', `${model}-glass.json`);
  const rows = [], list = [];
  if (tiers.includes('low') && existsSync(g)) { copyFileSync(g, resolve(OUT, 'glass.json'));
    for (const m of JSON.parse(readFileSync(g, 'utf8')).materials) list.push([m.name, m.type, `transmission ${m.transmission}`, `${m.meshes} mesh, ${m.areaM2} m2`, `rays/probes/rtGI/path tracer: ${m.inRayScene ? 'yes' : 'NO (not in the ray scene)'}`, `raster: ${m.drawnByRaster ? 'drawn' : 'no'}`, `castShadow ${m.castShadow}`]); }
  const noGlass = {};
  for (const col of ['reference', ...tiers]) {
    const base = resolve(OUT, 'raw-noglass', col, `${model}-${cam}`);
    const meta = JSON.parse(readFileSync(base + '.path.json', 'utf8'));
    const match = col === 'reference'
      ? meta.path === 'reference' && meta.spp === SPP && meta.bounces === Number(REF_BOUNCES ?? 64)
      : meta.path === collected.paths[c.id][col].path && meta.frames === FRAMES;
    if (!match || !sameShot(meta, c, false)) throw Error('lighting-gate: mismatched no-glass run or path for ' + col);
    const file = base + '.hdr.f32';
    if (col === 'reference') assertSoundReference(file);
    noGlass[col] = measure(cellColoursFloat(readHdr(file)), R);
  }
  const cols = ['reference', ...tiers].filter(col => noGlass[col]), as = col => col === 'reference' ? ref : tierRes[col];
  const add = (label, f, fmt = f3) => rows.push([c.id, label, ...cols.map(col => fmt(f(col)))]);
  add('interior lum, glass as is', col => as(col).lum.interior);
  add('interior lum, glass removed', col => noGlass[col].lum.interior);
  add('interior change', col => as(col).lum.interior > 0 ? noGlass[col].lum.interior / as(col).lum.interior : null, fmtRatio);
  add('window lum, glass as is', col => as(col).lum.window);
  add('window lum, glass removed', col => noGlass[col].lum.window);
  add('window change', col => as(col).lum.window > 0 ? noGlass[col].lum.window / as(col).lum.window : null, fmtRatio);
  return { list, rows, cols };
}

// ---- analytic checks: a formula each, no reference picture
function runAnalytic() {
  const file = resolve(OUT, 'analytic.json');
  if (args.includes('--no-analytic')) return null;
  if (offline) return previous?.analytic?.filter(row => row.column === 'pt' || tiers.includes(row.column)) ?? null;
  const res = [];
  for (const column of [...tiers, 'pt']) for (const cs of ANALYTIC_CASES) {
    console.error(`analytic ${cs} ${column}`);
    const r = spawnSync(process.execPath, [ANALYTIC, '--case', cs, '--column', column], { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 3600e3 });
    const line = (r.stdout || '').split('\n').find(l => l.startsWith('RESULT '));
    if (r.status !== 0 || !line) { res.push({ case: cs, column, error: ((r.stderr || r.stdout).split('\n').find(l => /Error:/.test(l)) ?? 'failed').slice(0, 200) }); continue; }
    res.push(JSON.parse(line.slice(7)));
  }
  writeFileSync(file, JSON.stringify(res, null, 1));
  return res;
}
function analyticTable(res) {
  const rows = [], fails = [], meanOf = a => (a[0] + a[1] + a[2]) / 3;
  const NAME = { furnace1: 'white furnace a=1', furnace05: 'white furnace a=0.5', sun: 'sun on open plane', sky: 'sky on open plane' };
  for (const r of res) {
    if (r.error) { fails.push(`${NAME[r.case]} ${r.column}`); rows.push([NAME[r.case], r.column, 'ERROR', '', '', '', 'FAIL', r.error]); continue; }
    const m = meanOf(r.measured), ratio = m / r.expected, tol = r.column === 'pt' ? ANALYTIC_TOL.pt : ANALYTIC_TOL.rt, ok = Math.abs(ratio - 1) <= tol;
    if (!ok) fails.push(`${NAME[r.case]} ${r.column}`);
    rows.push([NAME[r.case], r.column, m.toPrecision(4), r.expected.toPrecision(4), ratio.toFixed(3), `+-${tol * 100}%`, ok ? 'pass' : 'FAIL', `${r.formula}; R/G/B measured / expected ${r.measured.slice(0, 3).map((v, i) => (v / r.expectedRgb[i]).toFixed(2)).join('/')}`]);
  }
  // sky / sun irradiance ratios, each column's own sky against the analytic sun (E_sun on a horizontal plane = E_sun * sin(elevation); E = PI * radiance of an albedo-1 plane)
  const any = res.find(r => r.case === 'sun' && !r.error), ratioRows = [];
  if (any) for (const col of new Set(res.map(r => r.column))) {
    const sky = res.find(r => r.case === 'sky' && r.column === col); if (!sky || sky.error) continue;
    const E = Math.PI * meanOf(sky.measured), horiz = any.sunNormal * any.sinElev;
    ratioRows.push(['sky E / sun E (horizontal)', col, (E / horiz).toFixed(3), (Math.PI * sky.expected / horiz).toFixed(3), '', '', '', `E_sky ${E.toFixed(2)} (measured) over E_sun*sin(elev) ${horiz.toFixed(1)}; expected = the atmosphere table's sky irradiance (CPU) over the sun's`]);
  }
  return { rows: [...rows, ...ratioRows], fails };
}

// ---- main
renderReferences();
for (const c of cams) assertSoundReference(refBase(c) + '.hdr.f32');   // cached references too: a file from an older renderer or a cut-off run must not become the standard
const references = Object.fromEntries(cams.map(c => [c.id, basename(refBase(c))]));
if (offline && (!RUN_ID || RUN_ID !== previous?.runId || previous.frames !== FRAMES ||
  previous.size?.[0] !== W || previous.size?.[1] !== H ||
  cams.some(c => previous.references?.[c.id] !== references[c.id]))) throw Error('lighting-gate: incompatible or missing previous run');
if (!offline) renderTiers();   // --no-render: analyse the pictures of the last run again (after a change to the gate itself)
const glassCamera = !args.includes('--skip-glass') && cams.find(x => x.id === HDR_CAM);
if (!offline && glassCamera) renderNoGlass(glassCamera);
const collected = validateAndCollectPaths(cams, tiers, OUT, { expectedRunId: RUN_ID, modelNameFn: modelName, camNameFn: camNameOf });
renderFailures.push(...collected.failures);
tiers = collected.validTiers;
const results = { schemaVersion: 3, references, frames: FRAMES, runId: RUN_ID, size: [W, H], spp: SPP, constants: { GRID, COVERED, UNDER, OPEN, PANE_AREA, MIN_CELLS, FLOOR_SHARE, RATIO_TOL, BLOTCH_TOL, EV100, ANALYTIC_TOL, BLOTCH_R }, cameras: {}, checks: [], paths: collected.paths, scenePaths: collected.scenePaths, downgrades: collected.downgrades, renderFailures };
const table = [], extra = {};
for (const c of cams) {
  const base = refBase(c), R = regionsOf(base);
  const refImg = await shotPixels(base + '.png');
  const tierImgs = {}, tierRes = {};
  const ref = measure(cellColoursFloat(readHdr(base + '.hdr.f32')), R);
  for (const t of tiers) {
    const meta = collected.paths[c.id][t];
    if (!sameShot(meta, c, true) || meta.frames !== FRAMES) throw Error('lighting-gate: mismatched shot for ' + c.id + ' ' + t);
    tierImgs[t] = await shotPixels(resolve(OUT, 'raw', t, `${modelName(c.scene)}-${camNameOf(c)}.png`));
    tierRes[t] = measure(cellColoursFloat(readHdr(resolve(OUT, 'raw', t, `${modelName(c.scene)}-${camNameOf(c)}.hdr.f32`))), R);
    results.checks.push(...check(c.id, t, ref, tierRes[t]));
  }
  results.cameras[c.id] = { scene: c.scene, regionCells: R.count, floorY: R.floorY, panes: R.panes, paths: collected.paths[c.id] ?? {}, reference: ref, tiers: tierRes };
  table.push(...rows(c.id, ref, tierRes));
  const k = 0.18 / (ref.lum.interior || 0.18);   // display exposure of this camera's pngs
  sideBySide(c.id, [displayImage(base + '.hdr.f32', k), ...tiers.map(t => displayImage(resolve(OUT, 'raw', t, `${modelName(c.scene)}-${camNameOf(c)}.hdr.f32`), k))], R);
  if (c.id === HDR_CAM) {
    const imgs = { reference: refImg, ...tierImgs };
    extra.hdr = await hdrReport(c, R, ref, imgs);
    if (glassCamera && (!offline || previous.glass)) extra.glass = glassReport(c, R, ref, tierRes);
  }
}
const analytic = runAnalytic();
if (analytic) results.analytic = analytic;
results.glass = !!extra.glass;
writeFileSync(resolve(OUT, offline ? 'analysis.json' : 'results.json'), JSON.stringify(results, null, 1));

// the path table first: which light each column really got per camera (read from Quality.describe().path, not from the tier table)
console.log('GI path that ran, per camera and column (Quality.describe().path):');
for (const [camId, cols] of Object.entries(results.paths)) {
  console.log(`  ${camId}:`);
  printGrid(['column', 'GI path', 'ray hw', 'SSGI', 'GTAO', 'rtSpecular', 'rtShadow', 'sun shadow'],
    Object.entries(cols).map(([t, p]) => [t, p.gi, p.rayHardware ? 'yes' : 'no', p.ssgi ? 'on' : 'off', p.gtao ? 'on' : 'off', p.rtSpecular ? 'on' : 'off', p.rtShadow ? 'on' : 'off', p.sunShadow]), 2, false);
}
for (const d of collected.downgrades) console.log(`  DOWNGRADE     ${d.cameraId} ${d.tier}: ran ${d.actual} (rayHardware=${d.rayHardware})`);
console.log('  reference: path tracer (src/pathtrace.js), no probes, no screen-space terms');
for (const f of renderFailures) console.log(`  NOT RENDERED  ${f}`);
console.log('');
printTable(table);
const failed = results.checks.filter(r => !r.ok);
console.log(`\n${results.checks.length - failed.length}/${results.checks.length} structural checks pass`);
for (const r of failed) console.log(`FAIL ${r.cam} ${r.tier}: ${r.name}: ${r.detail}`);
if (analytic) {
  const a = analyticTable(analytic);
  console.log('\nAnalytic checks (linear radiance of an open white plane, exposure 1; expected = the formula; informational, not part of the exit code):');
  printGrid(['case', 'column', 'measured', 'expected', 'ratio', 'tolerance', 'result', 'formula'], a.rows, 2);
  console.log(`${a.rows.filter(r => r[6] === 'pass').length} pass, ${a.fails.length} fail${a.fails.length ? ': ' + a.fails.join('; ') : ''}`);
}
if (extra.hdr) {
  console.log(`\n${HDR_CAM}: linear HDR (before the tone curve) against the tone-mapped picture; files in ${HDR_DIR} (read with packages/tools/lib/hdrFile.mjs):`);
  printGrid(['camera', 'metric', 'reference', ...tiers], extra.hdr.rows);
  if (extra.hdr.irrRows.length) { console.log(`\n${HDR_CAM}: indirect irradiance alone (E / PI: an albedo-1 surface lit by the engine's indirect light; the picture ${HDR_CAM}.E.png is scaled to interior 0.18 per column):`); printGrid(['camera', 'metric', ...extra.hdr.irrCols], extra.hdr.irrRows); }
}
if (extra.glass) {
  console.log(`\nSee-through materials in the room (glass.json):`);
  for (const l of extra.glass.list) console.log('  ' + l.join(' | '));
  if (extra.glass.cols.length) { console.log(`${HDR_CAM}: the same frame with the glass removed:`); printGrid(['camera', 'metric', ...extra.glass.cols], extra.glass.rows); }
}
console.log(`\npictures and ${offline ? 'analysis.json' : 'results.json'} in ${OUT}`);
process.exit(failed.length || renderFailures.length ? 1 : 0);
