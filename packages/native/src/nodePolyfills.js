// Browser globals three's loaders expect in Node. One owner: register.js (engine and bins) and the scoreboard DOM shim both call this, the shim then
// overrides only what it really mocks (createImageBitmap with load tracking).
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { decodeImage } from '../../tools/lib/image.mjs';

export function installNodePolyfills() {
  if (typeof globalThis.self === 'undefined') globalThis.self = globalThis;
  // FileLoader reports download progress with this DOM event (a .gltf's .bin and images load through it)
  globalThis.ProgressEvent ??= class ProgressEvent extends Event { constructor(type, init = {}) { super(type); Object.assign(this, init); } };
  // three's CompileScheduler.yield() falls back to requestAnimationFrame during compileAsync().
  globalThis.requestAnimationFrame ??= fn => setImmediate(() => fn(performance.now()));
  globalThis.cancelAnimationFrame ??= id => clearImmediate(id);
  // Node's fetch refuses file: URLs; three's FileLoader (KTX2Loader's transcoder files, a .gltf's side files) reads them with it
  const nodeFetch = globalThis.fetch;
  if (!nodeFetch.isFileAware) {
    globalThis.fetch = Object.assign((url, init) => {
      const raw = url instanceof URL ? url.href : typeof url === 'string' ? url : url?.url;
      if (!/^file:/i.test(raw)) return nodeFetch(url, init);
      return readFile(fileURLToPath(raw)).then(b => new Response(b, { status: 200 }), err => { if (err?.code === 'ENOENT') return new Response(null, { status: 404 }); throw err; });
    }, { isFileAware: true });
  }
  if (typeof globalThis.createImageBitmap === 'undefined') {
    globalThis.createImageBitmap = async function createImageBitmap(src) {
      if (src?.data && src?.width && src?.height) return { width: src.width, height: src.height, data: src.data, close() {} };
      const u8 = src instanceof Blob
        ? new Uint8Array(await src.arrayBuffer())
        : ArrayBuffer.isView(src) ? new Uint8Array(src.buffer, src.byteOffset, src.byteLength) : new Uint8Array(src);
      const { width, height, data } = await decodeImage(u8);
      return { width, height, data, close() {} };
    };
  }
}
