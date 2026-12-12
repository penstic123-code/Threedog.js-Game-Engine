#!/usr/bin/env node
// Region means of the Cycles frames (room_cycles.py) against the path tracer's table (gi-room-check.mjs --column pt, <lighting>-pt.json).
// Regions come from the tracer's own AOV files (same pixels, same cameras), through the same regionsOf as gi-room-check, so the two columns are cut identically.
//   node tools/ptcheck/compare.mjs <cyclesDir> <gi-room out dir that holds sky-pt.json and sky-{high,low,up}.aov.bin>
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
const [cdir, rdir] = process.argv.slice(2).map(p => resolve(p));
const [W, H] = [480, 272];
const f32 = f => { const b = readFileSync(f); return new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4); };
const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
// copy of gi-room-check regionsOf (room not rotated for the sky lighting, so world = room coordinates)
function regionsOf(cam, p, n, up) {
  const out = [];
  const floor = n[1] > 0.9 && Math.abs(p[1]) < 0.02 && Math.abs(p[0]) < 2 && p[2] > 0 && p[2] < 6;
  if (cam === 'high') {
    if (floor && p[0] > 0.8 && p[0] < 1.7) out.push(`floor z${Math.floor(p[2])}-${Math.floor(p[2]) + 1}`);
    if (floor && p[0] > 1.85 && p[2] > 5.85) out.push('floor corner (0.15 m)');
    if (floor && p[0] > 0.8 && p[0] < 1.4 && p[2] > 5 && p[2] < 5.6) out.push('floor near corner');
    if (n[2] < -0.9 && p[2] > 5.95 && p[1] > 0.5 && p[1] < 2) out.push('back wall');
    if (n[0] < -0.9 && p[0] > 1.95 && p[1] > 0.5 && p[1] < 2) out.push(`side wall z${Math.floor(p[2] / 2) * 2}-${Math.floor(p[2] / 2) * 2 + 2}`);
  }
  if (cam === 'low') {
    if (floor && Math.abs(p[0]) < 0.45 && p[2] > 2.75 && p[2] < 3.25 && up < 1) out.push('floor under table');
    if (floor && p[0] > 0.8 && p[0] < 1.3 && p[2] > 2.75 && p[2] < 3.25) out.push('floor beside table');
  }
  if (cam === 'up') {
    if (n[1] < -0.9 && p[1] > 2.45) out.push(`ceiling z${Math.floor(p[2] / 2) * 2}-${Math.floor(p[2] / 2) * 2 + 2}`);
    if (n[2] > 0.9 && p[2] < 0.05 && p[2] > -0.05 && (p[1] < 0.8 || p[1] > 2.2)) out.push('window wall (inside)');
  }
  return out;
}
const reg = {};
for (const cam of ['high', 'low', 'up']) {
  const img = f32(resolve(cdir, cam + '.bin')), aov = f32(resolve(rdir, `sky-${cam}.aov.bin`));
  for (let i = 0; i < W * H; i++) {
    if (aov[i * 12 + 3] < 0.5 || aov[i * 12 + 7] > 0) continue;
    for (const r of regionsOf(cam, [aov[i * 12], aov[i * 12 + 1], aov[i * 12 + 2]], [aov[i * 12 + 4], aov[i * 12 + 5], aov[i * 12 + 6]], aov[i * 12 + 8])) {
      const e = reg[r] ??= { n: 0, L: 0 }; e.n++; e.L += lum(img, i * 4);
    }
  }
}
for (const e of Object.values(reg)) e.L /= e.n;
const pt = JSON.parse(readFileSync(resolve(rdir, 'sky-pt.json'), 'utf8')).regions;
console.log('region'.padEnd(24) + 'px'.padEnd(7) + 'ours'.padEnd(10) + 'cycles'.padEnd(10) + 'ours/cycles');
for (const r of Object.keys(pt).sort()) if (reg[r]) console.log(r.padEnd(24) + String(pt[r].n).padEnd(7) + pt[r].L.toFixed(5).padEnd(10) + reg[r].L.toFixed(5).padEnd(10) + (pt[r].L / reg[r].L).toFixed(3));
const rat = (t, a, b) => t[a].L / t[b].L;
console.log('structural ratios (ours / cycles):');
for (const [a, b] of [['floor z0-1', 'floor z5-6'], ['floor under table', 'floor beside table'], ['floor corner (0.15 m)', 'floor near corner'], ['ceiling z0-2', 'ceiling z4-6'], ['ceiling z2-4', 'floor z2-3']])
  console.log(`  ${a} / ${b}: ${rat(pt, a, b).toFixed(3)} / ${rat(reg, a, b).toFixed(3)}`);
