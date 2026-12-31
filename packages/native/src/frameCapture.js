// Bounded, single-flight photos. A photo always borrows an actual main view;
// it never advances the game's clocks, draws a second picture or waits for WebView.
import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { native } from './addon.js';
import { codedError } from '../../engine/core/base/errorHints.js';

async function pixels(frame, withUI) {
  const { color, width, height } = frame;
  const ticket = native.readTextureAsync(color, width, height, { compositeUI: withUI });
  try {
    const start = performance.now();
    do {
      // Let present submit the texture copy. A halted/headless host may have no
      // following frame: in that case poll submits the outstanding commands once.
      await delay(3);
      const data = native.readTexturePoll(ticket, true);
      if (data) return data;
    } while (performance.now() - start < 10000);
    throw codedError('native-capture-timeout', 'No GPU completion for a captured frame in 10 seconds');
  } catch (err) {
    try { native.cancelTextureReadback(ticket); } catch { /* device already gone */ }
    throw err;
  }
}

export function frameCapture(engine) {
  let worker, queued, writing, encoding = false;
  function encode(data) {
    const w = worker ??= new Worker(new URL('./pngWorker.js', import.meta.url), { execArgv: [] });
    w.ref();
    return new Promise((resolve, reject) => {
      const done = err => {
        w.off('message', message); w.off('error', failed); w.off('exit', exit);
        w.unref();
        if (err) reject(err); else resolve();
      };
      const failed = err => { worker = null; done(err); };
      const exit = code => failed(Error('PNG worker exited during capture (' + code + ')'));
      const message = err => done(err && Object.assign(Error(err.message), { code: err.code }));
      w.once('message', message).once('error', failed).once('exit', exit);
      try { w.postMessage(data, [data.rgba.buffer]); } catch (err) { done(err); }
    });
  }
  async function save(q, frame, number) {
    if (!frame) throw codedError('native-before-first-render', 'Cannot capture without a rendered surface');
    const { width, height } = frame;
    const rgba = await pixels(frame, q.withUI);
    encoding = true;
    try { await encode({ rgba, width, height, path: q.path, allowBlank: q.allowBlank }); }
    finally { encoding = false; }
    return { frame: number, path: q.path, width, height };
  }
  return {
    get workerCount() { return Number(!!worker); },
    get encoding() { return encoding; },
    async request(file, { withUI = true, allowBlank = false } = {}) {
      if (engine._closing || engine.phase === 'disposed') throw codedError('native-readback-disposed', 'Cannot request a frame while closing');
      if (!engine.ready) throw codedError('native-before-first-render', 'Call capturePng from an active game, after engine.start()');
      if (queued || writing) throw codedError('native-capture-busy', 'A photo is already pending. Wait for capturePng to finish');
      const path = resolve(file);
      const request = Promise.withResolvers();
      queued = { path, withUI, allowBlank, scene: engine.scene, ...request };
      return request.promise;
    },
    drawn(frame, number) {
      if (!queued) return;
      const q = queued;
      queued = null;
      if (q.scene !== engine.scene) {
        q.reject(codedError('native-readback-disposed', 'Scene changed before the requested frame was drawn'));
        return;
      }
      writing = save(q, frame, number).finally(() => { writing = null; });
      writing.then(q.resolve, q.reject);
    },
    async close() {
      queued?.reject(codedError('native-readback-disposed', 'Engine closed before the requested frame was drawn'));
      queued = null;
      // A submitted photo owns its pixels through exit, including the last headless frame.
      await writing?.catch(() => {});
      await worker?.terminate();
      worker = null;
    },
  };
}
