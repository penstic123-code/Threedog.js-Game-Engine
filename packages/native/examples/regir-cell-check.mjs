#!/usr/bin/env node
// ReGIR 网格不丢光（CPU，不开显卡）：凡是像素那一侧照得到的灯（_rtLightIn > 0），读格时抖动后落进的那个格子给它的目标函数也大于 0。
// 这是网格样本混进 RIS 后仍然无偏的前提（设计 docs/plans/done/2026-12-05-r4-regir-design.md 3.1）：格子的目标函数在灯照得到的地方为 0，
// 那盏灯就永远抽不到，画面会少光。
// 做法：用 JS 逐行镜像三段 HLSL，每步按 float32 舍入（Math.fround），随机 10^6 组灯（点光和聚光，含 cutoff = 0、各种 decay）、格子大小、
// 网格原点、格内外的点 P 和 ±半格的抖动（三分之一带 cutoff 的灯放在贴着 cutoff 的里侧），直到查满 10^6 组照得到的：
//   lightIn      rtNodes.js _rtLightIn（像素一侧的衰减，含聚光锥和 cutoff 窗）
//   presample    regir.js tsl_rgPresample 里存进图块的 1 / R² 和 decay / 2
//   cellFalloff  regir.js _rgCellFalloff（灯到外扩半格 + 1e-4 m 的格子盒的距离、窗、衰减）
//   gridCell     rtNodes.js _rtGridCandidate 里抖动后取格、regir.js tsl_rgBuild 里那个格子的盒
// 改了这几段 HLSL 要同步改这里。|y − P| 贴着 R（相差不到 1e-5·R）的样本跳过：两侧各自的舍入可能一边刚好为 0、一边为正（HLSL 那边的 1e-4 m 余量就是防这个的）。
// 另跑一遍「格子盒不外扩半格」的错版本，它必须失败：查的是这个检查本身查得出丢光。
const f = Math.fround;
const N = 1_000_000;
const DIMS = [32, 8, 32];   // rtNodes.js REGIR_DIMS

// 可复现的随机数（mulberry32）
let st = 0x9e3779b9;
const rnd = () => { st = (st + 0x6d2b79f5) | 0; let t = Math.imul(st ^ (st >>> 15), 1 | st); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const range = (a, b) => a + (b - a) * rnd();

// rtNodes.js _rtLightIn：返回衰减（> 0 = 照得到）
function lightIn(l, P) {
  const d = [f(l.y[0] - P[0]), f(l.y[1] - P[1]), f(l.y[2] - P[2])];
  const len = f(Math.sqrt(f(f(f(d[0] * d[0]) + f(d[1] * d[1])) + f(d[2] * d[2]))));
  const dist = Math.max(len, f(1e-3));                                                   // dist = max( length( d ), 1e-3 )
  const toL = d.map(v => f(v / dist));
  let atten = f(1 / Math.max(f(Math.pow(dist, l.decay)), f(0.01)));                      // 1 / max( pow( dist, decay ), 0.01 )
  if (l.spot) {                                                                          // smoothstep( cosOuter, max( cosInner, cosOuter + 1e-4 ), dot( -toL, spotDir ) )
    const c = f(-(toL[0] * l.dir[0] + toL[1] * l.dir[1] + toL[2] * l.dir[2]));
    const e0 = l.cosOuter, e1 = Math.max(l.cosInner, f(l.cosOuter + 1e-4));
    const t = Math.min(1, Math.max(0, f((c - e0) / (e1 - e0))));
    atten = f(atten * f(t * t * (3 - 2 * t)));
  }
  if (l.R > 0) atten = f(atten * f(Math.pow(Math.min(1, Math.max(0, f(1 - f(Math.pow(f(dist / l.R), 4))))), 2)));   // pow( saturate( 1 - pow( dist / R, 4 ) ), 2 )
  return { atten, dist: len };
}

// regir.js tsl_rgPresample：图块里存的 1 / R²（0 = 没有 cutoff）和 decay / 2
const presample = l => ({ invR2: l.R > 0 ? f(1 / f(l.R * l.R)) : 0, halfDecay: f(0.5 * l.decay) });

// regir.js _rgCellFalloff
function cellFalloff(y, invR2, halfDecay, bmin, bmax, rmin2) {
  const e = [0, 1, 2].map(k => Math.max(Math.max(f(bmin[k] - y[k]), f(y[k] - bmax[k])), 0));   // max( max( bmin - y, y - bmax ), 0 )
  const d2 = f(f(f(e[0] * e[0]) + f(e[1] * e[1])) + f(e[2] * e[2]));                          // dot( e, e )
  const q = f(d2 * invR2);
  if (q >= 1) return 0;
  const t = f(1 - f(q * q));
  return f(f(t * t) / f(Math.pow(Math.max(d2, rmin2), halfDecay)));
}

// rtNodes.js _rtGridCandidate 的取格 + regir.js tsl_rgBuild 的格子盒（grow = 外扩量，正确的是半格；错版本传 0）。格外返回 null（那时候选退回 alias 表）
function gridCell(P, j, origin, cell, grow) {
  const h = f(0.5 * cell);
  const g = [0, 1, 2].map(k => Math.floor(f(f(f(P[k] + f(j[k] * h)) - origin[k]) / cell)));   // floor( ( P + j * ( 0.5 * cell ) - origin ) / cell )
  if (g.some((v, k) => v < 0 || v >= DIMS[k])) return null;
  const gw = grow === null ? f(h + f(1e-4)) : grow;
  const bmin = g.map((c, k) => f(f(origin[k] + f(c * cell)) - gw));                           // origin + c * cell - ( h + 1e-4 )
  const bmax = g.map((c, k) => f(f(origin[k] + f((c + 1) * cell)) + gw));                     // origin + ( c + 1 ) * cell + ( h + 1e-4 )
  return { bmin, bmax, rmin2: f(h * h) };
}

function randomLight(near, cell) {
  const spot = rnd() < 0.3;
  const R = rnd() < 0.2 ? 0 : f(rnd() < 0.5 ? range(0.05, cell) : range(cell, 60));
  const decays = [0, 1, 2, 2, 2, f(range(0, 3))];
  let dir = [range(-1, 1), range(-1, 1), range(-1, 1)];
  const dl = Math.hypot(...dir) || 1;
  dir = dir.map(v => f(v / dl));
  const outer = range(0.05, 1.5);
  // a third of the lights with a cutoff sit just inside it (the window's edge, where a too-narrow cell target would drop them first)
  let y;
  if (R > 0 && rnd() < 0.35) {
    let u = [range(-1, 1), range(-1, 1), range(-1, 1)];
    const ul = Math.hypot(...u) || 1;
    const r = R * (1 - 1e-3 * rnd());
    y = near.map((v, k) => f(v + u[k] / ul * r));
  } else y = near.map(v => f(v + range(-1, 1) * (R > 0 ? R * 1.2 : 20)));
  return {
    y, R, decay: decays[Math.floor(rnd() * decays.length)],
    spot, dir, cosOuter: f(Math.cos(outer)), cosInner: f(Math.cos(outer * range(0, 1))),
  };
}

function run(grow) {
  let lit = 0, missed = 0, skipped = 0, outside = 0, example = null;
  // until N lit samples were checked (most random draws do not reach P or land outside the grid)
  for (let n = 0; lit < N && n < 20 * N; n++) {
    const cell = f(range(0.5, 8));
    const cam = [range(-500, 500), range(-50, 50), range(-500, 500)];
    const origin = [0, 1, 2].map(k => f(Math.floor(cam[k] / cell) * cell - DIMS[k] / 2 * cell));   // regir.js regirOrigin
    const P = [0, 1, 2].map(k => f(origin[k] + range(-0.5, DIMS[k] + 0.5) * cell));
    const l = randomLight(P, cell);
    const { atten, dist } = lightIn(l, P);
    if (!(atten > 0)) continue;
    if (l.R > 0 && Math.abs(dist - l.R) < 1e-5 * l.R) { skipped++; continue; }
    const j = [range(-1, 1), range(-1, 1), range(-1, 1)];
    const c = gridCell(P, j, origin, cell, grow);
    if (!c) { outside++; continue; }
    lit++;
    const s = presample(l);
    if (!(cellFalloff(l.y, s.invR2, s.halfDecay, c.bmin, c.bmax, c.rmin2) > 0)) {
      missed++;
      example ||= { cell, P, y: l.y, R: l.R, decay: l.decay, dist, bmin: c.bmin, bmax: c.bmax };
    }
  }
  return { lit, missed, skipped, outside, example };
}

let failed = false;
const ok = run(null);
if (ok.missed || ok.lit < N) { failed = true; console.log(`FAIL ${ok.missed} of ${ok.lit} lights that reach P get target 0 in the grid cell${ok.example ? `: ${JSON.stringify(ok.example)}` : ''}`); }
else console.log(`ok   ${ok.lit} lit (light, cell, jittered point) samples: every light with _rtLightIn > 0 has a cell target > 0 (${ok.skipped} skipped within 1e-5 R of the cutoff, ${ok.outside} jittered outside the grid)`);
const bad = run(0);
if (!bad.missed) { failed = true; console.log('FAIL the check does not catch a cell box without the half-cell margin'); }
else console.log(`ok   without the half-cell margin the check fails as it should (${bad.missed} of ${bad.lit} missed)`);
process.exit(failed ? 1 : 0);
