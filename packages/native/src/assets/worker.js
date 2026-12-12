// Background bake worker (worker_threads): runs bakeAsset off the main thread, one request at a time (assets.js queues). The bake is CPU-heavy (BC7 encode),
// so it must never run on the thread that renders.
import { parentPort } from 'node:worker_threads';
import { bakeAsset } from './bake.mjs';

parentPort.on('message', async ({ id, file, outDir, root, force }) => {
  try {
    const r = await bakeAsset(file, { outDir, root, force });
    parentPort.postMessage({ id, ok: true, hit: r.hit, dir: r.dir, hash: r.hash, key: r.key, report: r.report, ms: r.ms });
  } catch (e) { parentPort.postMessage({ id, ok: false, error: e.message, code: e.code }); }
});
