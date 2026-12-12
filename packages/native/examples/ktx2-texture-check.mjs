#!/usr/bin/env node
// A KTX2 texture (showcase-inn's scans) must load on the native host and be sampled by the picture, not left as the flat stand-in colour.
// 1. KTX2Loader transcodes in a Blob worker through the host's file reads: the texture comes back BC7 with its mips.
// 2. The example drawn natively shows the scan: the left stone wall has strong local contrast, where the stand-in is one flat colour.
import '../src/register.js';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeImage } from '../../tools/lib/image.mjs';

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

// nativeHost reaches core (and through it three) statically: loaded after register.js has run, so it gets the hooked three/src copy
const { installWorkerShim } = await import('../src/nativeHost.js');
installWorkerShim();
const { KTX2Loader } = await import('three/addons/loaders/KTX2Loader.js');
const loader = new KTX2Loader();
loader.workerConfig = { astcSupported: false, astcHDRSupported: false, etc1Supported: false, etc2Supported: false, dxtSupported: true, bptcSupported: true, pvrtcSupported: false };
const inn = new URL('../../engine/examples/showcase-inn/', import.meta.url);
const tex = await Promise.race([loader.loadAsync(new URL('textures/stone_diff.ktx2', inn).href), new Promise((_, no) => setTimeout(() => no(new Error('no answer in 20 s')), 20000))]).catch(e => e);
check(tex?.isCompressedTexture && tex.mipmaps.length > 1, `stone_diff.ktx2 transcodes in the worker (${tex?.message ?? `format ${tex.format}, ${tex.mipmaps.length} mips`})`);
loader.dispose();

const out = join(mkdtempSync(join(tmpdir(), 'ktx2-')), 'inn.png');
const shot = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/shot.mjs', import.meta.url)), fileURLToPath(inn), out, '--query', 'cam=lobby_sunpatch', '--size', '800x450', '--quality', 'high', '--no-rt-quality'], { encoding: 'utf8' });
check(shot.status === 0, 'showcase-inn draws natively');
check(!/did not load/.test(shot.stdout + shot.stderr), 'no texture reported as failed to load');
const { width, height, data } = await decodeImage(new Uint8Array(readFileSync(out)));
// luminance spread over the left wall: the flat stand-in stays below ~4, the stone scan is far above
let n = 0, sum = 0, sum2 = 0;
for (let y = Math.round(height * 0.15); y < height * 0.75; y++) for (let x = 0; x < width * 0.12; x++) {
  const i = (y * width + x) * 4, l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
  n++; sum += l; sum2 += l * l;
}
const sd = Math.sqrt(sum2 / n - (sum / n) ** 2);
check(sd > 12, `the left wall shows the stone scan (luminance stddev ${sd.toFixed(1)})`);
process.exit(failed ? 1 : 0);
