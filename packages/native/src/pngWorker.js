// Use the offline encoder and the same blank-picture rule off the render thread.
// The worker imports no renderer, addon or application code.
import { parentPort } from 'node:worker_threads';
import { saveFrame } from './png.js';

parentPort.on('message', ({ path, width, height, rgba, allowBlank }) => {
  try {
    saveFrame(path, rgba, width, height, allowBlank);
    parentPort.postMessage(null);
  } catch (err) {
    parentPort.postMessage({ code: err.code, message: err.message });
  }
});
