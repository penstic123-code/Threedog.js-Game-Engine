// Shared by the import tests and the asset demo. Keep this independent of the developer-only Basis encoder.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { writePng } from '../../src/png.js';

/** A noise png (w x h) at `path` */
export function noisePng(path, seed = 1, w = 128, h = 128) {
  const px = Buffer.alloc(w * h * 4);
  for (let i = 0; i < w * h; i++) { const v = Math.imul(i ^ seed, 2654435761) >>> 24; px[i * 4] = v; px[i * 4 + 1] = (v * 3 + seed) & 255; px[i * 4 + 2] = 255 - v; px[i * 4 + 3] = 255; }
  writePng(path, px, w, h);
}

/** Box of size sx x sy x sz (in file units) centered on the origin: 24 vertices, 6 quads */
export function box(sx, sy, sz) {
  const P = [], UV = [], Q = [];
  for (const [axis, sign] of [[0, 1], [0, -1], [1, 1], [1, -1], [2, 1], [2, -1]]) {
    const u = (axis + 1) % 3, v = (axis + 2) % 3, half = [sx / 2, sy / 2, sz / 2], base = P.length / 3;
    for (const [a, b] of sign > 0 ? [[-1, -1], [1, -1], [1, 1], [-1, 1]] : [[-1, -1], [-1, 1], [1, 1], [1, -1]]) { const p = [0, 0, 0]; p[axis] = sign * half[axis]; p[u] = a * half[u]; p[v] = b * half[v]; P.push(...p); UV.push((a + 1) / 2, (b + 1) / 2); }
    Q.push([base, base + 1, base + 2, base + 3]);
  }
  return { P, UV, Q };
}

/** OBJ (+ MTL + png): a box in meters, Y up */
export function makeObj(file, { size = [0.4, 1.8, 0.3], texture = 'obj-tex.png', seed = 2, paint = noisePng } = {}) {
  const dir = resolve(file, '..'); mkdirSync(dir, { recursive: true });
  const { P, UV, Q } = box(...size);
  let s = texture ? `mtllib box.mtl\n` : '';
  for (let i = 0; i < P.length; i += 3) s += `v ${P[i]} ${P[i + 1]} ${P[i + 2]}\n`;
  for (let i = 0; i < UV.length; i += 2) s += `vt ${UV[i]} ${UV[i + 1]}\n`;
  s += 'o box\n' + (texture ? 'usemtl boxmat\n' : '');
  for (const q of Q) s += 'f ' + q.map(v => `${v + 1}/${v + 1}`).join(' ') + '\n';
  writeFileSync(file, s);
  if (texture) { paint(resolve(dir, texture), seed); writeFileSync(resolve(dir, 'box.mtl'), `newmtl boxmat\nKd 0.8 0.8 0.8\nmap_Kd ${texture}\n`); }
}

// A 256 px texture starts at the 128 px mip. A simple pattern keeps the
// raw-versus-BC7 comparison about the model, with details lost at half size.
export function makeDemoBox(file) {
  makeObj(file, { size: [1, 1, 1], paint(path) {
    const px = Buffer.alloc(256 * 256 * 4);
    for (let y = 0; y < 256; y++) for (let x = 0; x < 256; x++) {
      const i = (y * 256 + x) * 4;
      px[i] = x; px[i + 1] = y; px[i + 2] = ((x ^ y) & 32) ? 216 : 52; px[i + 3] = 255;
    }
    writePng(path, px, 256, 256);
  } });
  return file;
}
