#!/usr/bin/env node
// The inn gate (browser): the light readouts M1-M13 of the design (docs/plans/2026-12-08-showcase-inn-design.md 4.3) at each browser preset, next to what physics says (expect.mjs).
// It only reports a table: nothing here decides a pass, and nothing is tuned to make a row come out right. A row that cannot be measured with what exists says why.
//
//   node examples/showcase-inn/inn-gate.mjs [--presets low,medium,high] [--out <dir>] [--size 960x540] [--no-build]
//
// How: each view is shot with `threedog shot --hdr` (linear radiance before tone mapping, one fixed lens: exposure cancels in every ratio) at ?preset=<preset>. The regions of the picture come
// from rays into the inn's own geometry, built again here in Node by the same builders the page uses (three-mesh-bvh): tools/lib/lightRegions.mjs (the definition the native lighting gate also
// uses) cuts window / interior / floor / under / open / sunFloor and every mesh's userData.region names the rest (plaster_sun, rug, facade_d30...).
// The preset is chosen in one place (presetQuery); the page reads ?preset= (params.js) and applies that settings preset.
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { MeshBVH } from 'three-mesh-bvh';
import { Builder } from './build.js';
import { buildInn } from './inn.js';
import { buildFurniture } from './furniture.js';
import { buildOutside } from './outside.js';
import { buildLampBodies } from './lamps.js';
import { VIEWS, TIMES, FAR } from './views.js';
import { expected, fogTransmittance, lightAt, skyOnSurface } from './expect.mjs';
import { readHdr } from '../../../tools/lib/hdrFile.mjs';
import { checkRegionSize, GRID, MIN_CELLS, cellsFromRays, classifyRegions } from '../../../tools/lib/lightRegions.mjs';

const args = process.argv.slice(2), opt = (k, d) => { const i = args.indexOf(k); return i < 0 ? d : args[i + 1]; };
const PRESETS = opt('--presets', 'low,medium,high').split(','), [W, H] = opt('--size', '960x540').split('x').map(Number);
checkRegionSize(W, H);
const HERE = import.meta.dirname, ENGINE = resolve(HERE, '../..'), CLI = resolve(ENGINE, '../tools/bin/threedog.mjs');
const OUT = resolve(opt('--out', resolve(ENGINE, '.threedog/inn-gate')));
mkdirSync(OUT, { recursive: true });

/** The one place the preset is chosen: the example page's own query key (params.js), the settings preset it applies */
const presetQuery = preset => `preset=${preset}`;

// ---- the inn's geometry in Node: the page's builders on stub materials (only the shapes and region names matter), a BVH per mesh
const stub = new Proxy({}, { get: (t, name) => (t[name] ??= new THREE.MeshBasicMaterial({ name: String(name) })) });
const root = new THREE.Group(), builder = new Builder(stub, root);
buildInn(builder); buildFurniture(builder); buildOutside(builder); buildLampBodies(builder); builder.finish();
const solids = [], glass = [], ray = new THREE.Ray();
root.updateMatrixWorld(true);
root.traverse(o => {
  const m = /** @type {THREE.Mesh} */ (o); if (!m.isMesh) return;
  const entry = { bvh: new MeshBVH(m.geometry), region: m.userData.region ?? '', box: m.geometry.boundingBox ?? (m.geometry.computeBoundingBox(), m.geometry.boundingBox) };
  (m.material.name === 'glass' || m.material.name === 'water' ? glass : solids).push(entry);
});
const nearest = (list, o, d) => {
  ray.origin.set(...o); ray.direction.set(...d);
  let best = null;
  for (const e of list) {
    const h = e.bvh.raycastFirst(ray, THREE.DoubleSide);
    if (h && (!best || h.distance < best.t)) { const n = h.face.normal.clone(); if (n.dot(ray.direction) > 0) n.negate(); best = { t: h.distance, point: [h.point.x, h.point.y, h.point.z], normal: [n.x, n.y, n.z], label: e.region }; }
  }
  return best;
};
const cast = (o, d) => nearest(solids, o, d);
const castGlass = (o, d) => nearest(glass, o, d)?.t ?? Infinity;
const panes = glass.filter(e => e.region === 'window').map(e => [e.box.min.x, e.box.min.y, e.box.min.z, e.box.max.x, e.box.max.y, e.box.max.z]);

/** The sun's direction toward it at a clock time: the sky's own orbit (modules/sky/frame.js: (cos(angle) sway, sin(angle), tilt), angle = (time - 0.25) 2 pi) */
function sunDir(clock) {
  const [h, m] = clock.split(':').map(Number), ang = ((h + m / 60) / 24 - 0.25) * 2 * Math.PI, v = [Math.cos(ang) * 0.8, Math.sin(ang), 0.45], l = Math.hypot(...v);
  return v.map(x => x / l);
}

// ---- shooting and reading
/** One view at one preset as linear radiance; null with the reason when the shot failed */
function shoot(view, preset, time, build) {
  const name = `${view}_${preset}${time ? '_' + time : ''}`, png = resolve(OUT, name + '.png');
  const page = `/showcase-inn.html?cam=${view}&${presetQuery(preset)}${time ? '&time=' + time : ''}`;
  const r = spawnSync(process.execPath, [CLI, 'shot', page, '--hdr', '--no-picture', '--size', `${W}x${H}`, '--out', png, ...(build ? [] : ['--no-build'])], { cwd: ENGINE, encoding: 'utf8', timeout: 600e3 });
  if (r.status !== 0) return { error: (r.stdout + r.stderr).split('\n').filter(l => /✗|Error|error/.test(l)).slice(0, 2).join(' | ') || `exit ${r.status}` };
  return { name, hdr: readHdr(png.replace(/\.png$/, '.hdr.f32')) };
}
const lumOf = c => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
/** Mean linear rgb of each GRID x GRID cell of the frame */
function cellColours(img) {
  const gw = W / GRID, gh = H / GRID, out = new Float32Array(gw * gh * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = (y * W + x) * 4, o = ((y / GRID | 0) * gw + (x / GRID | 0)) * 3; for (let c = 0; c < 3; c++) out[o + c] += img.data[i + c] / (GRID * GRID); }
  return out;
}
/** The view's geometry cells (from the page's own camera) and the regions cut from them */
function viewCells(view, time) {
  const v = VIEWS[view], dir = sunDir(TIMES[time ?? v.time].clock);
  const cells = cellsFromRays({ cast, castGlass, sunDir: dir }, { pos: v.position, target: v.lookAt, fov: v.fov }, W, H);
  return { cells, R: classifyRegions(cells, panes), sun: dir };
}
/** A wall piece is read from this many cells (4 x 4 px each): fewer than a shared region needs, since a facade's shaded cheek is small in a street view */
const LABEL_CELLS = 30;
const labelMean = (col, cells, name) => {
  const i = cells.labels.indexOf(name); if (i < 0) return null;
  let n = 0; const s = [0, 0, 0];
  for (let k = 0; k < cells.N; k++) if (cells.label[k] === i && !cells.glass[k]) { n++; for (let c = 0; c < 3; c++) s[c] += col[k * 3 + c]; }
  return n >= LABEL_CELLS ? { n, rgb: s.map(v => v / n) } : null;
};
/** Mean colour of a mask's cells; null under `min` cells (MIN_CELLS for the shared regions, LABEL_CELLS for the smaller wall pieces, like labelMean) */
const maskMean = (col, mask, N, min = MIN_CELLS) => { let n = 0; const s = [0, 0, 0]; for (let k = 0; k < N; k++) if (mask[k]) { n++; for (let c = 0; c < 3; c++) s[c] += col[k * 3 + c]; } return n >= min ? { n, rgb: s.map(v => v / n) } : null; };
const fmt = v => v === null || v === undefined || Number.isNaN(v) ? 'n/a' : typeof v === 'number' ? (Math.abs(v) >= 100 ? v.toFixed(0) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3)) : String(v);
/** The inn's outside plaster walls: one material, so its albedo cancels in a lit / shaded ratio. plaster_interior is lit by the lamps, not the sky. */
const PLASTER_OUT = ['plaster_sun', 'plaster_shade', 'plaster_south'];
/**
 * The outside plaster cells split by the light that reaches them, from the geometry of each cell (never from the region names, which only say which wall a mesh is: the north cheek of
 * the bay is "plaster_shade" yet its west end faces the low sun): lit = the shadow ray reaches the sun and the wall faces it (cos > 0.2), shade = the sun ray is blocked or the wall faces
 * away. Vertical walls only, no glass in front, and no cell with a neighbour of the other class: a 4 px cell on a shadow edge averages both sides (a neighbour that is another
 * surface is kept: the shadow of the bay is a strip three cells wide between the bay and the sunlit wall, and asking for four same-class neighbours left none of it).
 */
function plasterBySun(cells, sun) {
  const gw = W / GRID, gh = H / GRID, ids = PLASTER_OUT.map(n => cells.labels.indexOf(n)).filter(i => i >= 0), cls = new Int8Array(cells.N);   // 0 none, 1 lit, 2 shade
  for (let k = 0; k < cells.N; k++) {
    if (!ids.includes(cells.label[k]) || cells.glass[k] || Math.abs(cells.ny[k]) > 0.3) continue;
    const cos = cells.nx[k] * sun[0] + cells.ny[k] * sun[1] + cells.nz[k] * sun[2];
    cls[k] = cells.sun[k] && cos > 0.2 ? 1 : !cells.sun[k] || cos <= 0 ? 2 : 0;
  }
  const lit = new Uint8Array(cells.N), shade = new Uint8Array(cells.N);
  for (let gy = 1; gy < gh - 1; gy++) for (let gx = 1; gx < gw - 1; gx++) {
    const k = gy * gw + gx, c = cls[k], o = 3 - c;
    if (c && cls[k - 1] !== o && cls[k + 1] !== o && cls[k - gw] !== o && cls[k + gw] !== o) (c === 1 ? lit : shade)[k] = 1;
  }
  return { lit, shade };
}
/** Mean cos to the sun and mean sky irradiance (RGB, expect.mjs skyOnSurface with the BVH as the visibility) over up to 40 cells of a mask */
function maskLight(cells, mask, sun, L) {
  const ks = []; for (let k = 0; k < cells.N; k++) if (mask[k]) ks.push(k);
  const pick = ks.filter((_, j) => j % Math.ceil(ks.length / 40) === 0), sky = [0, 0, 0]; let cosT = 0;
  for (const k of pick) {
    const nrm = [cells.nx[k], cells.ny[k], cells.nz[k]], o = [cells.px[k] + nrm[0] * 1e-3, cells.py[k] + nrm[1] * 1e-3, cells.pz[k] + nrm[2] * 1e-3];
    cosT += Math.max(0, nrm[0] * sun[0] + nrm[1] * sun[1] + nrm[2] * sun[2]);
    const e = skyOnSurface(L, nrm, sun, d => !cast(o, d)); for (let c = 0; c < 3; c++) sky[c] += e[c] / pick.length;
  }
  return { cosTheta: cosT / pick.length, sky };
}
const oklab = c => {
  const l = Math.cbrt(0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]), m = Math.cbrt(0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]), s = Math.cbrt(0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]);
  return { L: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s };
};

// ---- the readouts: each returns { measured, expected, note } for one preset; measured is a ratio, an order or a number
function readouts(preset, first) {
  const rows = {}, shots = {};
  const get = (view, time) => { const k = view + (time ?? ''); return shots[k] ??= shoot(view, preset, time, first.v && (first.v = false, true)); };
  const solve = (id, fn) => { try { rows[id] = fn(); } catch (e) { rows[id] = { note: `error: ${e.message}` }; } };
  // M1, M2: sunlit over shaded outside plaster (one material: its albedo cancels in the ratio of the two, so M2 compares lit r/b over shaded r/b) at golden hour (the sun must be up for a lit side; at the view's own blue hour it is below the horizon)
  solve('M1/M2', () => {
    const s = get('street_dusk', 'golden'); if (s.error) return { note: s.error };
    const { cells, sun } = viewCells('street_dusk', 'golden'), col = cellColours(s.hdr), { lit: litM, shade: shadeM } = plasterBySun(cells, sun);
    const lit = maskMean(col, litM, cells.N, LABEL_CELLS), shade = maskMean(col, shadeM, cells.N, LABEL_CELLS);
    if (!lit || !shade) return { note: `outside plaster from street_dusk: ${lit ? lit.n : 'under ' + LABEL_CELLS} sunlit cells, ${shade ? shade.n : 'under ' + LABEL_CELLS} shaded cells` };
    const L = lightAt(TIMES.golden.elevationDeg), gl = maskLight(cells, litM, sun, L), gs = maskLight(cells, shadeM, sun, L);
    const e = expected('golden', { cosTheta: gl.cosTheta, skyLit: gl.sky, skyShade: gs.sky });
    return { M1: { measured: lumOf(lit.rgb) / lumOf(shade.rgb), expected: e.M1.value }, M2: { measured: { litOverShadeRB: (lit.rgb[0] / lit.rgb[2]) / (shade.rgb[0] / shade.rgb[2]), cosTheta: gl.cosTheta, nLit: lit.n, nShade: shade.n }, expected: { litOverShadeRB: e.M2.value.litRB / e.M2.value.shadeRB, lampRB: e.M2.value.lampRB } } };
  });
  // M4: open shaded floor from the window inwards (near third over far third), M6 contact, M11 interior over window: the shared regions of the lobby view
  solve('M4/M6/M11', () => {
    const s = get('lobby_sunpatch'); if (s.error) return { note: s.error };
    const { cells, R } = viewCells('lobby_sunpatch'), col = cellColours(s.hdr), m = R.m, lum = mask => { const x = maskMean(col, mask, cells.N); return x ? lumOf(x.rgb) : null; };
    const idx = []; for (let k = 0; k < cells.N; k++) if (m.open[k] && Number.isFinite(R.paneDist[k])) idx.push(k);
    let nearFar = null; if (idx.length >= 90) { idx.sort((a, b) => R.paneDist[a] - R.paneDist[b]); const t = idx.length / 3 | 0, sel = set => { const mk = new Uint8Array(cells.N); for (const k of set) mk[k] = 1; return lum(mk); }; nearFar = sel(idx.slice(0, t)) / sel(idx.slice(-t)); }
    const under = lum(m.under), open = lum(m.open), interior = lum(m.interior), window = lum(m.window);
    return { M4: { measured: nearFar, expected: '> 1 (order), ratio vs path tracer: native N2' }, M6: { measured: under && open ? under / open : null, expected: 'vs path tracer: native N2' }, M11: { measured: interior && window ? interior / window : null, expected: '< 1 (order), ratio vs path tracer: native N2' } };
  });
  // M5: the ceiling over the rug is redder than the plain ceiling (OKLab a of the mean colour)
  solve('M5', () => {
    for (const view of ['lobby_sunpatch', 'hearth']) {
      const s = get(view); if (s.error) return { note: s.error };
      const { cells } = viewCells(view), col = cellColours(s.hdr), a = labelMean(col, cells, 'ceiling_over_rug'), b = labelMean(col, cells, 'ceiling');
      if (a && b) return { measured: { aOverRug: oklab(a.rgb).a, aPlain: oklab(b.rgb).a, view }, expected: 'over-rug a > plain a (order); ratio vs path tracer: native N2' };
    }
    return { note: 'ceiling_over_rug and ceiling are not both in view of lobby_sunpatch or hearth' };
  });
  // M7: four layers of one material: observed luminance against the Koschmieder prediction (L0 and Linf fitted to the four, then the residual of the fit is the number)
  solve('M7', () => {
    const s = get('far_layers'); if (s.error) return { note: s.error };
    const { cells } = viewCells('far_layers'), col = cellColours(s.hdr), v = VIEWS.far_layers, pts = [];
    for (const l of FAR.layers) {
      const x = labelMean(col, cells, l.name); if (!x) continue;
      const i = cells.labels.indexOf(l.name); let h = 0, n = 0, d = 0; for (let k = 0; k < cells.N; k++) if (cells.label[k] === i) { h += cells.py[k]; d += Math.hypot(cells.px[k] - v.position[0], cells.py[k] - v.position[1], cells.pz[k] - v.position[2]); n++; }
      pts.push({ name: l.name, L: lumOf(x.rgb), T: fogTransmittance(d / n, v.position[1], h / n), d: d / n });
    }
    if (pts.length < 3) return { note: `${pts.length} of 4 facade layers in view` };
    // L = L0 T + Linf (1 - T) is linear in (L0, Linf): least squares on the layers
    let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0; for (const p of pts) { const x = p.T, y = 1 - p.T; a11 += x * x; a12 += x * y; a22 += y * y; b1 += x * p.L; b2 += y * p.L; }
    const det = a11 * a22 - a12 * a12, L0 = (b1 * a22 - b2 * a12) / det, Linf = (a11 * b2 - a12 * b1) / det;
    const resid = Math.sqrt(pts.reduce((s, p) => s + ((L0 * p.T + Linf * (1 - p.T) - p.L) / p.L) ** 2, 0) / pts.length);
    return { measured: { fitRelResidual: resid, L0, Linf, layers: pts.map(p => `${p.name}:T=${p.T.toFixed(3)} L=${p.L.toPrecision(3)}`).join(' ') }, expected: 'residual of the Koschmieder fit <= 5% (T from fog() density and fall-off)' };
  });
  return { rows, hdrs: Object.fromEntries(Object.entries(shots).map(([k, v]) => [k, v.name ?? v.error])), shots };
}

const results = {};
const first = { v: !args.includes('--no-build') };
for (const preset of PRESETS) { console.error(`preset ${preset}`); const r = readouts(preset, first); results[preset] = r.rows; }
writeFileSync(resolve(OUT, 'results.json'), JSON.stringify(results, null, 1));

// ---- the table: one row per readout, one column per preset. Not measured here: M3 M8 M9 M10 M12 (see NOT_MEASURED), M13 is the preset spread of the rows above
const NOT_MEASURED = {
  M3: 'needs the table-top points under the lamp (the lamp-only direct light with GI off: lighting-analytic --case lamp, native); the formula is expect.mjs inverseSquare',
  M8: 'needs the air pixels of the beam picked and the sky-only air beside it; volumetrics at medium and high only. Formula: expect.mjs shaftRadiance',
  M9: 'needs the sky radiance in the reflected direction of each glass cell read from the same frame; expected value: expect.mjs fresnel',
  M10: 'needs the scene with only the half-open room lamp lit; no mechanism in the page to switch the other lamps off for a readout yet',
  M12: 'needs the clock running (?time=loop) and the frame timer; separate measurement (S4 describe + gi-lag-check)',
};
const cell = (t, group, key) => { const r = results[t]?.[group]; if (!r) return 'n/a'; if (r.note) return `n/a (${r.note})`; const x = key ? r[key] : r; const m = x?.measured; return typeof m === 'object' && m !== null ? Object.entries(m).map(([k, v]) => `${k} ${typeof v === 'number' ? fmt(v) : v}`).join('; ') : fmt(m); };
const line = cols => '| ' + cols.join(' | ') + ' |';
const out = [];
out.push(`inn gate (browser) at ${W}x${H}; presets ${PRESETS.join(', ')}; ${new Date().toISOString().slice(0, 10)}. Report only: no row is judged here.`);
out.push(line(['readout', ...PRESETS.map(t => `measured ${t}`), 'expected']), line(['---', ...PRESETS.map(() => '---'), '---']));
const expectedOf = (group, key) => { for (const t of PRESETS) { const r = results[t]?.[group]; const x = key ? r?.[key] : r; if (x?.expected !== undefined) return typeof x.expected === 'object' ? JSON.stringify(x.expected, (k, v) => typeof v === 'number' ? +v.toPrecision(3) : v) : typeof x.expected === 'number' ? fmt(x.expected) : x.expected; } return 'n/a'; };
for (const [id, group, key] of [['M1 lit/shade plaster (golden)', 'M1/M2', 'M1'], ['M2 warm/cool r/b', 'M1/M2', 'M2'], ['M4 floor near/far from window', 'M4/M6/M11', 'M4'], ['M5 ceiling over rug redder', 'M5', null], ['M6 under/open floor', 'M4/M6/M11', 'M6'], ['M7 far layers', 'M7', null], ['M11 interior/window', 'M4/M6/M11', 'M11']])
  out.push(line([id, ...PRESETS.map(t => cell(t, group, key)), expectedOf(group, key)]));
for (const [id, why] of Object.entries(NOT_MEASURED)) out.push(line([id, ...PRESETS.map(() => 'not measured'), why]));
// M13: the same backend's presets against each other for the ratios that are numbers (M1, M4, M11); the design asks <= 15%
const spread = (group, key) => { const v = PRESETS.map(t => results[t]?.[group]?.[key]?.measured).filter(x => typeof x === 'number'); return v.length >= 2 ? (Math.max(...v) - Math.min(...v)) / Math.min(...v) : null; };
out.push(line(['M13 preset spread (max-min)/min', ...PRESETS.map(() => ''), `M1 ${fmt(spread('M1/M2', 'M1'))}, M4 ${fmt(spread('M4/M6/M11', 'M4'))}, M11 ${fmt(spread('M4/M6/M11', 'M11'))} (design: <= 0.15)`]));
console.log(out.join('\n'));
