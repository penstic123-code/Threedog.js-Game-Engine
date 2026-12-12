// Smallest program that starts a worker the way the engine lanes do (new Worker(new URL('./x.js', import.meta.url))).
// The worker lives outside this folder (the game folder ships whole, so only the tracer can bring it along).
// examples/pack-worker-check.mjs packs this and looks for the worker script and its own import in the package.
import { Worker } from 'node:worker_threads';

const w = new Worker(new URL('../pack-worker-lib/worker.js', import.meta.url));
w.on('exit', () => process.exit(0));
