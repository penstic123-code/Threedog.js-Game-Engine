// The one PNG encoder (tools/lib/pngBuild.mjs) writes the same bytes native's own encoder used to: the hash below was taken from that old encoder.
// Pure node, no GPU: node examples/png-bytes-check.mjs
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { writePng } from '../src/png.js';

const w = 13, h = 7, rgba = Buffer.alloc(w * h * 4);
for (let i = 0; i < rgba.length; i++) rgba[i] = (i * 37 + (i >> 3) * 11) & 255;
const out = resolve(import.meta.dirname, '../out/png-bytes-check.png');
writePng(out, rgba, w, h);
const got = createHash('sha256').update(readFileSync(out)).digest('hex');
rmSync(out, { force: true });
const want = '6d60f2d2ea31a7a87ca8c4750c11cec7d69f3ece8f61916d9fed26f7985d8a5d';
if (got !== want) { console.error(`FAIL png bytes differ: ${got}`); process.exit(1); }
console.log('OK: writePng bytes equal the previous native encoder');
